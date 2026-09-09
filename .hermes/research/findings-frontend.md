# Q6 findings — frontend dispatch behavior (useVideoCardThumb / useVideoScrub)

Angle: frontend dispatch semantics for video-card static thumbs + duration probes.
Repo state read 2026-09-09; all citations verified against working tree.
Companion digests: `2026-09-09-thumb-storm-evidence.md` (receipts), `findings-coalescer-design.md` (backend).

---

## Q1. What exactly fires on card mount — concurrent static thumb + duration probe?

**Yes — two independent jobs for the same message enter the SAME pool under DIFFERENT keys and run concurrently.**

Mount effect: `useVideoCardThumb` `app/src/hooks/useVideoCardThumb.ts:1436-1605`.

Dispatch order inside one effect run (first-time video, no listing duration):
1. `:1464` `setState({status:'generating'})`, `:1465` `ensureDocListener()`.
2. `:1469-1471` `enqueueDurationProbe(folderId, file.id)` — **enqueued FIRST**. It calls `:430` `enqueueGeneration(\`${key}#durp0\`, run)` → job key `"{folder}:{msg}#durp0"`.
3. `:1592` `enqueueGeneration(key, attempt)` — the static generation job, job key `"{folder}:{msg}"`. Its ladder: tier-B `invoke('cmd_get_video_thumb')` (`:1556-1560`, disk-only when `thumb_available === false`) → tier-C `fetchTierC` → `GET /thumb/{folder}/{msg}?token&time&duration&w=320` (URL built `:520-521`, fetch `:554`).

Pool accounting: `pumpQueue` `:283-303` with `THUMB_POOL_MAX_CONCURRENT = 2` (`:38`); `enqueueGeneration` `:307-313` dedupes by **exact job key only** (`inflightGenKeys.has(job.key)` `:308`, queue scan `:309`). `"K"` and `"K#durp0"` are different keys → **both occupy pool slots simultaneously** (`genActive++` `:291`). The duration lane is *deliberately* outside tier-C pacing/budget ("Runs through the unified pool (≤2 concurrent) like everything else, but outside tier-C's pacing/budget gates", `:347-354`; `fetchDuration` `:364-393` has no `tierCGateOpenAt` check — only a 10s timeout `:370-371`).

So on folder open, per card the queue is `[K#durp0, K, K'#durp0, K', …]` (probe enqueued before static, per the order above), and the first two slots are typically **the duration probe and the static /thumb for the SAME message** — i.e. `GET /duration` (backend ffprobe, 2MB header read over `/stream` with `source_id=duration`, server.rs:7691-7695) racing `GET /thumb` (backend ffprobe 5M + ffmpeg frame extract over `/stream` with `source_id=thumbnail`, max_bytes 5MB, server.rs:7783-7787) on one message through the serialized Telegram pipe. That is the storm's input pair, dispatched by design.

Note also the probe is enqueued from three paths: failed/none cards `:1445-1447`, memory-cache-served cards `:1459-1461`, and first-time cards `:1469-1471` (deduped by `durationProbeInflight` `:357`, `:400`).

## Q2. Why the 429s on folder open — dispatch order, and is there ANY per-message dedup/serialization?

Backend marker: `thumb_inflight()` is a `HashSet<i32>` of **message_id only** — server.rs:6353-6360. `remux_hover_thumb` inserts the marker before any work (server.rs:7755-7766) and clears it via `InflightGuard` drop (server.rs:7768-7775). Marker hold time is **unbounded-ish**: the duration-discovery ffprobe inside /thumb (`run_stream_probe(..., "5M", "2000000")` server.rs:7821-7828) has **no timeout wrapper**, then the frame extraction has a 15s timeout (server.rs:7904-7916). On a cold 1.9GB MKV at ~1.14MB/s the marker can legitimately be held ~10-25s per /thumb.

Frontend 429 sources (any second /thumb hitting the same message_id while the marker is held):
1. **Key-space mismatch.** The frontend's keying invariant is the composite `{folderKey}:{messageId}` ("message ids are unique per peer only", hook header `:13-17`, `thumbKey` `:80-83`), but the backend marker ignores folder. The same Telegram message reachable under two frontend keys (global search merging peers under `activeFolderId`, chat view vs folder view, `home` before `activeFolderId` restores from null at startup — `useTelegramConnection.ts:17`) dispatches two /thumb requests to the same backend message; the second 429s. Nothing in the frontend knows these keys alias.
2. **Abort-vs-marker race (documented in-repo as "observed live").** The hook's own comment `:1169-1176`: "Aborting each tick's fetch to supersede the last one livelocks against that marker (abort races the marker clear; every subsequent tick eats 429 → cooldown → repeat — observed live)". Frontend aborts (15s static timeout `:526`; scrub hover-end/unmount `cancelScrubJob` `:1022-1029`) cut the connection while the backend handler still holds the marker; the next request 429s.
3. **1s Retry-After re-collision.** 429 → `retryable` honoring `Retry-After: 1` (hook `:555-565`; header set server.rs:7763-7764) → requeue at 1s (`:1512-1521`) — inside the marker window for a cold file. After `TIER_C_MAX_RETRIES = 5` (`:53`, cap `:1513-1519`) the card is **session-marked failed** from a transient race.
4. **Player lane.** `useThumbnailExtractor.ts:2470-2497` fetches the same `/thumb` endpoint on a 400ms 429-retry loop, outside the pool — another same-marker competitor (playback sessions).

**Per-message dedup/serialization that exists:** pool exact-key dedupe (`:307-313`), `durationProbeInflight` (duration lane only, `:357`), scrub per-card in-flight guard (`if (scrubAborters.has(key)) return;` `:1177`).
**Per-message serialization that does NOT exist:** nothing orders the static job and the `#durp` job for the same message; nothing serializes across aliased composite keys; nothing coordinates frontend dispatch with the backend's message-only marker. "Per-message serialization" lives only in the backend 429 — the frontend's only response is the retry ladder, which amplifies (source 3).

## Q3. Duration probe retry/dead-mark ladder — the 404 path

Ladder (`enqueueDurationProbe` `:396-431`): `'ok'` clears retries; `'dead'` → `durationProbeDead.add(key)` `:410-413` (session-permanent; only `documents-changed` re-arms, `:692-694`); `'retry'` → 10s/20s/40s backoff (`:415-428`), and **>3 transport failures also dead-mark** `:417-421`.

The 404 dead-mark: `fetchDuration` `:385` — `if (resp.status === 404) return 'dead'` — "container has no duration".

**That classification is wrong for transient I/O failures.** Backend `video_duration_probe` (server.rs:7646-7727) maps *resolve* failures to 502 (server.rs:7661-7672) but runs the actual probe as `run_stream_probe(...).await.probed_duration` (server.rs:7708-7714) and returns **404 whenever `probed <= 1.0`** (server.rs:7715-7725). `run_stream_probe` collapses *every* execution failure — non-zero exit, ffprobe **I/O error from a truncated /stream read**, spawn failure — into `StreamProbeResult::default()` (`probed_duration = 0.0`) at server.rs:3475-3493. The endpoint comment claims "Only a successful probe with no duration is a real 404" (server.rs:7661-7663) but the implementation cannot tell those apart. Verified live in the digest: msg 18 `[REMUX-PROBE] ffprobe failed … I/O error` → frontend `/duration` 404 → `durationProbeDead` for the whole session, one second before the /thumb path probed the same file clean ("discovered duration 3548.0s"). This violates the success criterion "/duration transport failure NEVER dead-marks".

Additionally, during a storm the ladder itself dead-marks: 3 transport retries (502/429) exhaust in ~70s and `durationProbeDead.add(key)` (`:417-421`) — a cold-open storm guarantees the duration chip never fills in.

## Q4. Does the frontend abort in-flight /thumb or /duration? And does aborting poison the next request?

| Path | Aborts? | Evidence |
|---|---|---|
| Static thumb on unmount | **No** — fire-and-forget; effect cleanup is only the settle-subscriber unsubscribe | `:1591-1603` (`return unsubscribe`) |
| Static thumb on hover end | No (not scrub-related) | — |
| Static thumb, 15s timeout | **Yes** — own AbortController | `:523-526`; classified `failed` `:631-635` → recovery ladder 30/60/120s `:1525-1543` |
| Static thumb, playback start | **Yes** — `setPlaybackBusy(true)` sweeps `inflightTierC` aborters | `:170-184`, requeue-as-`busy` `:626-629` |
| Duration probe | No external abort ever; only its own 10s timeout | `:370-371` |
| Scrub fetch, hover end | **Yes** — `onScrubEnd` → `cancelScrubJob` → `ctl.abort()` | `:1351-1368`, `:1022-1029`; routes through `ctx.externalSignal` → `controller.abort()` `:529-541` → outcome `cancelled` `:620-624` |
| Scrub fetch, unmount | **Yes** — unmount effect → `cancelScrubJob` | `:1145-1156` |
| Scrub fetch, bucket supersede | Guarded OFF — per-card in-flight guard returns early instead of aborting (the livelock fix) | `:1169-1177` |

**Does the abort poison the next request? Yes, two verified ways:**
1. **Marker race → 429 livelock.** Abort cuts the TCP connection; the backend's `InflightGuard` clears only when the handler future actually drops. The codebase itself documents the observed loop (":1169-1176", quoted in Q2). Each 429 requeues at Retry-After 1s and can burn `TIER_C_MAX_RETRIES` → session `failedKeys`.
2. **Fragment poisoning → re-bootstrap storm.** Killing /thumb kills its ffmpeg (`kill_on_drop(true)` server.rs:7902) and thereby its in-flight `/stream` fallback downloads mid-chunk. Partial writes stay as small fragments; the next reader of those ranges finds a cached run `< MIN_BOOTSTRAP_CACHED_BYTES` (5MB, server.rs:1592, log at 1601-1605) and **re-bootstraps the whole range from Telegram**. Aborting doesn't save transfer — it guarantees the bytes already paid are re-paid. (The storm's `partial, superseded` logs at server.rs:1790-1792 are the sibling mechanism: same-`source_id` seeks >8MB apart zombie-cancel each other in `register_download`, stream_cache.rs:849-884 + `should_cancel_zombie` :157-177 — the /thumb pipeline's own head→tail→mid seek chain self-cancels on big MKVs whose cues live at EOF.)

## Q5. Minimal change list (frontend; backend items flagged for the other angle)

**A. Serialize same-message thumb+duration through one lane** (`useVideoCardThumb.ts`):
1. Delete the first-time `enqueueDurationProbe` call `:1469-1471`. The static tier-C /thumb already returns `X-Video-Duration` and the ok-path publishes it (`:592-595` → `:1493-1499`), so for first-time videos the probe is redundant *and* is the concurrent pair.
2. Keep/extend the probe only where /thumb will not run: existing failed/none path `:1445-1447` and cache-hit path `:1459-1461`, plus one new call in the static job's `failed` settle branch (`:1525-1543`) when `effectiveDuration === undefined`, so a thumbnail failure still probes duration exactly once — after the thumb lane is done.
3. Belt-and-braces pool serialization (~5 lines): in `pumpQueue` `:283-303`, skip (and re-append) any job whose base key (`job.key.split('#')[0]`) is already in `inflightGenKeys`, so no two jobs for the same message ever hold slots concurrently.

**B. Pace the folder-open burst with existing constants:**
4. Route `fetchDuration` through the existing dispatch floor: stamp/check `lastTierCDispatch` with `THUMB_FETCH_MIN_INTERVAL_MS` (`:40`, gate code already exists at `:506-513` for tier-C) — defer via the same `scheduleRequeue` mechanism instead of dispatching immediately. This removes the probe lane's pacing exemption (`:347-354`) that lets it jump the 300ms/1.5s gates on folder open. Static jobs keep `THUMB_TIER_C_PACING_MS` (`:42`) as-is.

**C. Stop aborting requests the backend still counts as in-flight (or make aborts safe):**
5. Static /thumb 15s timeout `:526` → raise to exceed the backend's real worst case (unbounded ffprobe + 15s ffmpeg + slack ⇒ ~35s), so the *server* always closes first and the marker is already clear when the client stops waiting. (Pairs with the backend fix that should bound the ffprobe — flagged below.)
6. Scrub hover-end/unmount: replace the hard `ctl.abort()` in `cancelScrubJob` `:1022-1029` (called from `:1154` and `:1365`) with nonce-bump + retry-timer disarm only. Display staleness is already guarded by the nonce check `:1251`, and late frames are already *stored* per the F1 principle ("the transfer was fully paid", `:1238-1248`) — the abort saves nothing and causes the documented 429 livelock. The bucket-supersede abort is already effectively disabled by the in-flight guard `:1177`.
7. Keep the playback sweep (`:173-178`) — constraint "yield to playback" — but note its aborts are the same marker-race hazard; with fix 5's longer static timeout the sweep becomes the only remaining abort, and its `busy` requeue only re-dispatches after the idle transition (`pumpQueue` is paused while busy, `:286-290`), by which time the marker has cleared in practice.

**Backend coordination points (not mine, required for "make aborts safe"):** bound the /thumb duration probe with a timeout (server.rs:7821-7828); clear `thumb_inflight` promptly on client disconnect; key the marker by `(folder_key, message_id)` to match frontend composite keys; return 503 (not 404) from `/duration` when `run_stream_probe` *failed* vs ran clean (server.rs:7715-7725 vs 3475-3493). With those, frontend aborts become safe by construction; without them, fixes 5-6 are the mitigation.

**Test pinning (repo convention):** new vitest cases in `__tests__/VideoCardThumb.test.tsx` — (i) first-time mount dispatches exactly one HTTP request until the first settles (no concurrent /duration+/thumb); (ii) 429 with `Retry-After: 1` while the marker-aged request is outstanding does not session-mark before the ladder; (iii) hover-end does not abort an in-flight scrub fetch (fetch stub asserts no `signal` abort, frame still stored); (iv) `/duration` 404 after a probe I/O error is retried, not dead-marked (requires backend 503 mapping; frontend test can pin that 503 → ladder, 404 → dead).

---

### Answer sketch for the digest's success criteria
- "Concurrent duration+thumb on same message coalesce to ONE download serving both" — frontend half: fixes A1-A3 remove the concurrent *requests*; the coalescing half is the backend agent's per-message single-flight.
- "Static-thumb burst on folder open: no self-inflicted 429 storms" — fixes B4 + C5-C6 + backend marker keying.
- "/duration transport failure NEVER dead-marks" — backend 503 mapping + frontend: treat 404 as dead ONLY when a clean probe said so; with the current backend, the frontend cannot distinguish — the fix must be backend-side (flagged), with the retry-ladder cap (`:417-421`) raised or made non-dead for 502/503-only failures.

# Adversarial review — cdda1f3 "Storm fix: subscriber-aware coordination"

Reviewed: 2026-09-09, fresh-eyes pass. `git show cdda1f3` full diff + live code read at HEAD
(working tree matches the commit for both Rust files — `git diff cdda1f3 -- app/src-tauri/` empty).
Tests re-run locally: **494/494 pass** (`cargo test --no-default-features --lib`, 12.2s), including
all 5 new tests individually. All line numbers below are current-tree (== commit) line numbers.

Severity scale: P0 = playback regression / storm fully alive · P1 = storm can recur in a reachable
state or a stated fix is not actually implemented · P2 = hardening gap, inaccurate claim, test gap ·
NIT = cosmetic.

---

## A1 — The "unproven guard" (subscriber loop)

### A1.1 dl_start capture for both subscription paths — VERIFIED (correct, with scope note)

- Coordinator subscriber path: `dl_start` captured at `server.rs:1300` from the
  `ActiveDownloadInfo` returned by `find_best_covering_download` (which copies the true
  `dl.start_byte`, `stream_cache.rs:812-818`), moved into the stream block as
  `dl_start_byte_for_guard` at `server.rs:1334`. Capture happens **before** `dl.progress_rx`
  is moved into the stream (`server.rs:1328`), so no partial-move hazard. Correct.
- Second "subscription" path (fMP4-segment wait loop, `server.rs:4949-5041`): it never uses the
  guard — and doesn't need it. It gates on `is_range_cached(meta, read_start, read_end)`
  (`server.rs:4988-4992`) which requires **full meta coverage**, and on `progress >= read_end`
  (`server.rs:4996`) before serving from disk. Meta is only written after real disk writes in that
  path (meta push follows the write, `server.rs:5105-5112`), so it cannot read phantom bytes the
  way the coordinator loop could. No guard needed; none applied; consistent.

### A1.2 Continuation with initial_progress == start_byte and no meta — VERIFIED (state currently unreachable)

`register_download` seeds the watch to `initial_progress.max(start_byte)`
(`stream_cache.rs:936`). The hypothetical dangerous state is a **continuation** whose
`initial_progress == start_byte` with the underlying bytes on disk but **not yet in meta**
(pre-existing data, meta flush lagging). In that state the guard would wait instead of reading
until the writer's first `update_download_progress` (which sends `chunk_range_end >
start_byte`, opening `current_progress > dl_start_byte_for_guard`).

Traced both `register_download` call sites in the entire crate (grep: exactly two):
- `server.rs:1833` — fallback writer: `is_continuation=false`, `initial_progress=fallback_start`.
- `hls/manifest.rs:925` — HLS targeted segment: `is_continuation=false`,
  `initial_progress=download_start`.

**No caller ever passes `is_continuation=true`**, so today every registration has
`initial_progress == start_byte` — which is exactly the "no data yet" state the guard is designed
to catch. The continuation edge is a future-caller hazard only. If a continuation writer ever
completes from cache without emitting a progress send, the subscriber's `changed()` returns Err on
unregister and the salvage reads meta — if meta lagged, salvage delivers nothing and the client
re-requests. Labeled HYPOTHESIS (unreachable today; worth a comment on `register_download`).

### A1.3 Deadlock via dropped sender — VERIFIED (no deadlock)

`progress_rx` is a tokio `watch::Receiver`. `changed()` returns `Err` once **all** senders drop.
The only sender lives in the `ActiveDownload` entry; removal paths:
- Fallback writer: `DownloadGuard::drop` (`server.rs:296-325`) spawns `unregister_download` on
  response end / client disconnect (runtime-present check included).
- HLS writer: explicit `unregister_download` at `hls/manifest.rs:961/991/997/1038`.

`unregister_download` (`stream_cache.rs:1009+`) removes the entry → sender dropped → subscriber's
`changed()` → `Err` → the Bug-#12/#14 salvage block (`server.rs:1376-1429`) delivers contiguous
meta bytes and breaks. A download that completes between subscribe-time and the first loop
iteration either (a) already pushed progress past `dl_start` (guard opens on the `borrow()` at
`server.rs:1348`) or (b) is unregistered → `Err` → salvage. No waiting-forever path found.

**A1 verdict: sound. No finding beyond the future-continuation NIT (NIT-1).**

---

## A2 — Read-fail retry

### A2.1 Does the meta-salvage run on the retry-exhausted break? — VERIFIED **NO** (comment and commit message are wrong about control flow) — **P2-1**

The salvage block lives **only** inside the `Err(_)` arm of the *wait-for-offset*
`progress_rx.changed()` (`server.rs:1376-1429`). The read-fail branch has two exits:

1. Retry wait sees sender dropped: `server.rs:1482-1485`
   `match progress_rx.changed().await { Ok(()) => continue, Err(_) => break }` — this `break`
   exits the loop **without** the salvage.
2. Retries exhausted: `server.rs:1491` `break` — also **bypasses** the salvage.

Both breaks land at the completion log (`server.rs:1504`) and end the body with whatever was
already yielded — identical end-state to the pre-fix code (after the bounded waits). The comment
at `server.rs:1473-1475` ("fall through to the exit path, which salvages whatever contiguous meta
bytes exist") and the commit message claim a salvage that this code path does not perform.
Practical impact is limited — if meta truthfully covers `read_offset`, `read_exact` succeeds, so
read-fail + truthful-meta ≈ disk corruption, where salvage's own read would fail too — but the
stated behavior is not implemented. Either wire the breaks into the salvage or fix the comment.

### A2.2 read_fail_retries reset on success — VERIFIED YES

`server.rs:1457`: `read_fail_retries = 0;` inside the `Ok(())` arm of the chunk read. Correct —
a burst of failures after a long healthy run gets a fresh budget of 4.

### A2.3 Livelock when progress advances but bytes never become readable — VERIFIED **bounded, but reachable** (phantom-publishing writers still exist) — **P2-2**

The retry loop is bounded (4 attempts) and each `changed()` resolves on progress or sender drop,
so no *unbounded* livelock. But two writer paths still publish progress/meta for bytes that may
not be on disk, which drives subscribers into this retry path and past it:

1. **Fallback writer with no cache file** — `cache_file_opt` is `None` when
   `open_data_file_write` fails (`server.rs:1094-1102`, logged as warn only). The A3 write-check
   block at `server.rs:1915-1933` is inside `if let Some(ref mut cache_file) = cache_file_mut`,
   but step 2 at `server.rs:1936-1973` (`pending_ranges.push`, meta save,
   `update_download_progress`) runs **unconditionally**. Every chunk then publishes a phantom
   meta range + progress → `meta_confirms_offset` returns true → subscriber guard passes →
   `read_exact` fails 4× → break with nothing. Pre-existing (the old `let _ =` writes had the
   same hole), but A3's "do NOT publish progress for this chunk" guarantee does not hold on this
   path. Fix: treat `cache_file_mut == None` as a write failure (skip meta/progress publish).
2. **fMP4-segment own-download writer** — `server.rs:5102-5103` still uses unchecked
   `let _ = cache_file.seek(...); let _ = cache_file.write_all(...)` immediately followed by the
   meta push at `server.rs:5110`. Exact A3 bug class, untouched by this commit. It does not
   register a download (no progress publish), but it poisons `meta.cached_ranges`, which
   `meta_confirms_offset` trusts — so it can still push *other* downloads' subscribers past the
   guard into failed reads.

Also noted: each retry's `changed()` wait is unbounded (no timeout) — consistent with the
pre-existing wait at `server.rs:1366`, so not a regression, but a stalled-but-alive writer holds
the response open across up to 4 indefinite waits (client-side aborts will clean up). NIT-2.

---

## A3 — Writer checks

### A3.1 Order: write before pending_ranges.push — VERIFIED CORRECT

- Write (with seek/write checks): `server.rs:1923-1932`.
- `pending_ranges.push((current_offset, chunk_range_end))`: `server.rs:1937` — **after** the
  write, and only reached if the write succeeded (failures `break` at 1926/1931 first).
- On break, the post-loop flush at `server.rs:2025-2043` drains **previously written** chunks'
  pending ranges into meta. Those ranges correspond to writes that returned Ok, so meta stays
  truthful; the failed chunk contributes no range. Meta consistency: **preserved**.
- Subscribers see sender drop via `DownloadGuard` → salvage on truthful meta. Consistent.

NIT-3: `add_downloaded_bytes` is charged at `server.rs:1911` *before* the write, so a failing
disk inflates the network-speed meter by the failed chunk(s). Cosmetic.

NIT-4: the final flush at `server.rs:2029` is `if let Some(mut meta) = load_meta(...)` — if meta
doesn't exist yet (failure on the very first chunk before any batch flush), pending ranges are
silently dropped. Since the failed chunk never pushed a range, and earlier chunks only exist if
they wrote successfully, the only loss is ranges of successfully-written chunks when the meta file
was concurrently deleted mid-stream. Acceptable.

---

## A4 — Zombie exemption (the important one)

### A4.1 trace-23 playback cases — VERIFIED byte-identical

`is_playback_source` (`stream_cache.rs:143-145`) classifies `None | Some("playback")` as
playback → `resolve_zombie_sources` returns `Evaluate` → the playhead/distance logic at
`stream_cache.rs:204-208` is textually identical to the pre-commit `match playhead` (verified
against the diff: same arms, same `new_d <= old_d`, same `None => true` fallback). All four
pre-existing zombie tests (`near_never_cancels`, `far_no_playhead_falls_back_to_cancel`,
`seek_target_survives_stale_walk`, `equal_distance_cancels_existing`) still pass with
`&PLAYBACK, &PLAYBACK` (= `None, None`). The `gap <= cancel_distance` early return
(`stream_cache.rs:388-390`) is unchanged and evaluated before classification.

### A4.2 source_id=None metadata callers — VERIFIED none today (exemption coverage complete for current call sites)

Exhaustive call-site audit (only two `register_download` callers exist; every `/stream` URL in
the app grepped):

| Path | source_id | Classification | OK? |
|---|---|---|---|
| `/stream` fallback writer (`server.rs:1833`, from `query.source_id`) | per-request | — | see rows below |
| HLS targeted segment (`hls/manifest.rs:925`) | **None** (hardcoded) | playback | OK — HLS segments ARE playback (`HLSPlayer.ts` byte-range fetches for playback) |
| `/thumb` ffmpeg input (`server.rs:7908`) | `thumbnail` | non-playback | exempt |
| `/duration` ffprobe input (`server.rs:7808`) | `duration` | non-playback | exempt |
| `/audio_tracks` input (`server.rs:6530`) | `tracks` | non-playback | exempt |
| Subtitle extraction input (`server.rs:6778`) | `subs` | non-playback | exempt |
| MKV bisect probes (`MediabunnyTransmuxer.ts:1122`) | `seek-bisect` | non-playback | exempt |
| Cluster warmer (`MkvClusterBisect.ts`) | `warmer` | non-playback | exempt |
| Thumbnail extractor (`useThumbnailExtractor.ts:826,1194`) | `thumbnail` | non-playback | exempt |
| MSE player reads (`useMSEPlayer.ts:8416`) | `playback` | playback | unchanged |
| Native `<video>` fallback / `/remux` ffmpeg input (`server.rs:3687`, `useMSEPlayer.ts:4778`) | **None** | playback | OK — playback semantics |

**No metadata path passes `source_id=None`.** Every metadata consumer that rides `/stream`
carries an explicit non-playback source_id. The `None` registrations that remain (HLS segments,
remux input, native fallback) are genuinely playback, and treating them as playback preserves
their cancel semantics exactly. VERIFIED.

### A4.3 The playhead leak that silently disables the exemption — VERIFIED — **P1-1 (sharpest finding)**

The exemption requires `playhead.is_none()` (`stream_cache.rs:353`). But `playhead_bytes`
(`stream_cache.rs:383`) is **write-only for the lifetime of the app**: entries are inserted by
`set_playhead_byte` (`stream_cache.rs:967-968`, called from `cmd_report_playback_position`
`streaming.rs:1998` and the remux-seek-authoritative path `server.rs:1166`) and — verified by
exhaustive grep (`remove|clear|retain|drain` over the crate) — **never removed**. There is no
playback-stopped event that clears the map.

Consequence: for any message the user has played **at any earlier point in the session**, the
playhead stays `Some(stale_byte)` forever. When they return to the grid and hover thumbnails,
the storm's exact same-source far-apart matrix (`thumbnail` header 0-5MB vs tail ~1.7GB,
gap > 8MB) now evaluates `Evaluate` instead of `NeverCancel`, and the stale playhead (e.g.
~1.39GB, near the tail) makes the new tail read *closer* than the old header read →
`new_d <= old_d` → **cancel fires** → the header read is orphaned → short 206 → client retry →
bootstrap re-download → cancels the sibling → the A4-fixed livelock resumes for that message.

The reported 5.9GB storm was a *cold open* (no prior playback → playhead None → exemption fires
→ fixed), so the commit does fix the observed case. But the fix silently stops working for any
previously-played message until app restart. Recommended: clear the playhead entry on
playback-end/pause-stop (frontend stop event or a TTL), or ignore playheads older than N seconds
in `resolve_zombie_sources`. VERIFIED (code-read; the recurrence itself is a HYPOTHESIS about
user behavior, the mechanism is verified).

### A4.4 `playback-tail` classification — NIT-5

`TauriStreamSource.ts:45` builds tail URLs as `${sourceId}-tail` → e.g. `Some("playback-tail")`,
which `is_playback_source` classifies as **non-playback**. Harmless today because (a) the
same-source gate (`source_ids_match`, `stream_cache.rs:124-130`) only ever compares
`playback-tail` with `playback-tail`, and (b) tail reads cluster at EOF so gaps stay ≤ 8MB and
the distance early-return fires first. But semantically a `playback-tail` download IS playback,
and under the P1-1 stale-playhead state two `playback-tail` reads would evaluate against a stale
playhead too. Worth a prefix match (`Some(s) if s == "playback" || s.starts_with("playback")`).

### A4.5 Opposite failure (runaway coexistence) — VERIFIED safe

`NeverCancel` between two non-playback sources means both run to completion. Bounded by:
`MAX_CONCURRENT_DOWNLOADS_PER_MESSAGE = 10` (`stream_cache.rs:119`), per-message `/thumb`
serialization (429 in-flight marker, `server.rs:7883-7899`), the `/duration` dedupe/ladder, and
the frontend pool. No unbounded-parallelism risk found.

---

## A5 — /duration 502

### A5.1 Backend mapping — VERIFIED

`run_stream_probe` sets `probe_failed = true` on non-zero ffprobe exit **and** on spawn failure
(`server.rs:3596-3603`); `duration_status(probed, probe_failed)` (`server.rs:57-65`, wired at
`server.rs:7838-7841`) returns 502 only when `probed <= 1.0 && probe_failed`, 404 when the probe
ran clean and found no duration. The `> 1.0` threshold matches both the 200-arm
(`server.rs:7826`) and the frontend's `d > 1.0` acceptance (`useVideoCardThumb.ts:379`), so a
"probe failed but still parsed a duration" case (test asserts 200) is consistent.

### A5.2 502 reaches the frontend retry branch — VERIFIED (no interceptor in the way)

- The only `window.fetch` override in the app (`StreamShadowCache.ts:433`, installed by
  `installStreamCacheInterceptor`) passes through any URL that doesn't contain
  `shadowCache.urlKey` = `/stream/{folder}/{message}` (`useMSEPlayer.ts:4904`) — a
  `/duration/...` URL never matches → `originalFetch` passthrough, status untouched.
- The actix stack wraps only CORS (`server.rs:8146/8380/8424/8459`) — no ErrorHandlers /
  status-mapping middleware exists in the file.
- `fetchDuration` (`useVideoCardThumb.ts:364-390`): `resp.status === 404 → 'dead'`
  (line 385), everything else non-ok → `'retry'` (line 386). 502 lands in `'retry'`. VERIFIED.

### A5.3 Dead-mark conditions — VERIFIED as designed

`'dead'` fires only on: (a) clean 404 (line 385), (b) 200 with unusable value (line 383), or
(c) `'retry'` outcome more than 3 times — the ladder at `useVideoCardThumb.ts:415-421`
(10s/20s/40s backoff, `n > 3` → dead-mark). A *persistent* 502 therefore still dead-marks after
~70s of retries — this is the documented design ("or 3 transport failures",
`useVideoCardThumb.ts:360-362`) and remounts re-arm via documents-changed. One note: a permanent
500 (`ffprobe unavailable`, `server.rs:7795`) also exhausts the ladder into a dead-mark —
acceptable (environmental error, session-scoped mark), but if you want 502-vs-500 distinction,
map spawn-unavailability to 503 so `Retry-After` semantics apply. NIT-6.

**A5 caveat for A2-adjacent behavior:** the /duration probe input caps at `max_bytes=2097152`
(`server.rs:7808`); when the underlying /stream subscriber ends short (any of the A2 break
paths), ffprobe exits non-zero → probe_failed → 502 → frontend retries. That is exactly the
intended retryable outcome, so the A2 salvage gap (P2-1) degrades to "retried later" rather than
"dead-marked". Good defense-in-depth pairing.

---

## A6 — The five new tests: mutation-style reasoning

| Test | Revert target | Killed? | Notes |
|---|---|---|---|
| `test_zombie_non_playback_header_tail_never_cancel` (`stream_cache.rs` tests) | Remove exemption (always `Evaluate`) | **YES** — `None => true` cancel flips `assert!(!…)` | Pins the storm matrix both directions (tail-registers vs header-registers) plus the `duration` source. Real kill. |
| `test_zombie_playhead_still_governs_non_playback` | "exemption ignores playhead" (drop the `playhead.is_none()` condition) | **NO at the should_cancel level** — mutated `NeverCancel` also returns false, matching `assert!(!…)` | Half-pinned: only the keep-old (false) direction is asserted. No case asserts **cancel=true** for non-playback + playhead + new-closer-than-old. Compensated *indirectly* by `test_zombie_mixed…` asserting `resolve_zombie_sources(thumb, thumb, Some(1000)) == Evaluate` (a resolve-level mutation IS killed there), but the composite behavior "Evaluate + closer-new cancels for non-playback" is uncovered. → P2-3 |
| `test_zombie_mixed_playback_non_playback_no_exempt` | `is_playback_source` loses the `None` arm (legacy → non-playback) | **YES** — `assert!(is_playback_source(&None::<String>))` fails | Also pins `Evaluate` for mixed pairs and for playhead-present. This is the byte-identical-legacy pin. |
| `test_read_fail_retry_bound` | Bound removed (always retry) | **YES** at the helper — `read_fail_should_retry(4)` would return true | But pure-helper only: nothing pins the *loop wiring* (that the loop calls the helper, resets on Ok at `server.rs:1457`, or breaks after exhaustion). Mutations "delete the retry branch" or "never reset" survive the whole suite. → P2-3 |
| `test_duration_status_mapping` | 502 mapping reverted to 404 | **YES** at the helper — `duration_status(0.0, true)` would return 404 | Again pure-helper only: the `probe_failed` plumbing in `run_stream_probe` (`server.rs:3596-3603`) and the endpoint wiring (`server.rs:7838-7841`) are untested; mutation "never set probe_failed" survives. → P2-3 |

All five exist and pass (ran each filter: `zombie` 7 passed, `read_fail` 1, `duration_status` 1;
full suite 494/494). The commit's "Mutation: 3/3 killed" is accurate **for the three pure
helpers** but should not be read as loop/endpoint coverage. → **P2-3** (test gap: composite
non-playback+playhead cancel case; A2 loop wiring; probe_failed plumbing).

---

## A7 — Regression sweep (playback / None byte-identical requirement)

- `source_id=playback` and `source_id=None`: classification → `Evaluate` → decision logic
  textually identical to pre-commit (diff-verified; all four pre-existing zombie tests still
  pass). **VERIFIED byte-identical.**
- A1 guard on playback subscribers: in the healthy state (progress > dl_start, or meta covers the
  offset — meta is written only after real writes in the fallback path), the guard passes without
  waiting, so the read path is unchanged. The only divergence: progress == dl_start **and** meta
  not yet covering — where OLD code would `read_exact` immediately. If the data file already
  holds valid bytes at that offset from an earlier download whose meta was lost, OLD code served
  them and NEW code waits for the writer to rewrite them (same bytes). Output byte-identical,
  timing differs. Ultra-edge (meta deleted, data kept). NIT-7.
- A2 on playback subscribers: a transient read failure now holds the response open across up to 4
  `changed()` waits instead of breaking immediately. Unbounded per-wait (NIT-2), but each wait
  resolves on sender drop, and `DownloadGuard` guarantees drop on client disconnect. No
  byte-level change; worst case is longer time-to-short-body vs. old immediate short-body.
- A3: write-failure now ends the body short *without* publishing the chunk — OLD code published
  phantom progress and ended short anyway. Strictly more truthful; no playback-path change on
  the happy path.
- A4: covered above — playback/None decision table unchanged; only same-source non-playback
  no-playhead pairs changed (the intended fix).
- A5: `/duration` is not on any player path (player uses `/remux` + `/stream`); 404→502 change
  touches only the thumbnail-card duration chip, whose ladder was verified to handle 502.

**No P0 regression found.**

---

## Findings summary

| ID | Severity | Finding | Evidence |
|---|---|---|---|
| P1-1 | **P1** | `playhead_bytes` is never cleared; any message played earlier in the session keeps `Some(stale_playhead)` forever, which disables the A4 `NeverCancel` exemption (`playhead.is_none()` required) and can resurrect the exact thumbnail header-vs-tail cancel storm for that message until restart. | `stream_cache.rs:353` (exemption condition), `stream_cache.rs:383/433/909/967-968` (write-only map, no removal anywhere in crate), `stream_cache.rs:204-208` (stale playhead arbitrates cancel) |
| P2-1 | P2 | A2's claimed meta-salvage on read-failure **does not exist**: both read-fail breaks (`server.rs:1484`, `server.rs:1491`) bypass the salvage block, which only lives in the wait-for-offset `Err` arm (`server.rs:1376-1429`). Comment `server.rs:1473-1475` + commit message inaccurate. | control-flow trace above |
| P2-2 | P2 | Phantom-publishing writers remain: (a) fallback writer with `cache_file_opt == None` still pushes meta + progress for unwritten chunks (`server.rs:1936-1973` runs unconditionally when the write block is skipped); (b) fMP4-seg writer still `let _ =` writes then pushes meta (`server.rs:5102-5110`). Both poison `meta_confirms_offset`, feeding subscribers into the A2 retry path. (Pre-existing, but A3's guarantee is incomplete.) | `server.rs:1094-1102`, `1915-1973`, `5102-5112` |
| P2-3 | P2 | Test gaps: no cancel-true case for non-playback + playhead at the `should_cancel_zombie` level; A2 loop wiring (helper call, reset-at-1457, exhaustion break) untested; `probe_failed` plumbing + `/duration` endpoint wiring untested. "Mutation 3/3" covers pure helpers only. | §A6 table |
| NIT-1 | NIT | Future-continuation hazard: a `register_download(is_continuation=true, initial_progress==start_byte)` with meta-lagged on-disk data would be stalled by the guard until the writer emits progress. No caller passes `is_continuation=true` today. | `stream_cache.rs:871/936`, call sites `server.rs:1833`, `hls/manifest.rs:925` |
| NIT-2 | NIT | Each A2 retry's `changed()` wait is unbounded (matches pre-existing style at `server.rs:1366`); a stalled-but-alive writer can hold the response across 4 indefinite waits. | `server.rs:1482-1485` |
| NIT-3 | NIT | `add_downloaded_bytes` charged before the write succeeds — speed meter overcounts failed chunks. | `server.rs:1911` vs `1923-1932` |
| NIT-4 | NIT | Final pending-range flush silently no-ops when the meta file is absent (`if let Some(meta)`) — only loses ranges of genuinely-written chunks if meta was deleted mid-stream. | `server.rs:2026-2029` |
| NIT-5 | NIT | `playback-tail` (from `TauriStreamSource.ts:45`) is classified non-playback by `is_playback_source`; harmless today (same-source gate + tail locality) but semantically wrong and interacts with P1-1. | `stream_cache.rs:143-145`, `TauriStreamSource.ts:45` |
| NIT-6 | NIT | Permanent 500 (`ffprobe unavailable`) exhausts the retry ladder into a session dead-mark, same as persistent 502. Consider 503 + Retry-After for spawn-unavailability. | `server.rs:7795`, `useVideoCardThumb.ts:415-421` |
| NIT-7 | NIT | A1 guard changes timing (not bytes) when the data file holds valid bytes at the offset but meta doesn't cover them — old code served them immediately, new code waits for rewrite. | `server.rs:1360-1362` |

## Verdict

**Approve with follow-ups.** No P0. The commit's three core mechanisms (A1 guard, A2 bounded
retry, A3 write checks) are correctly implemented at their primary sites, and A4 preserves
playback/None semantics exactly with full source_id coverage on all current metadata callers.
The one P1 — the never-cleared playhead map silently disarming the A4 exemption for
previously-played messages — is the follow-up that matters most; it re-opens the storm for a
reachable, session-long state. P2-1 (salvage comment vs. reality) and P2-2 (two remaining
phantom-publishing writers) should be triaged next; the test suite is 494/494 green and the
three pure-helper mutations die as claimed, but the composite/wiring behaviors named in P2-3 are
unpinned.

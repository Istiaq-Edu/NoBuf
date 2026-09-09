# Findings: per-message download coalescer design (Q3 + Q7)

Angle: backend download coalescing. Grounded in `app/src-tauri/src/server.rs` (10,028 lines), `app/src-tauri/src/stream_cache.rs` (1,909), `app/src-tauri/src/commands/streaming.rs` (2,762), `app/src-tauri/src/hls/manifest.rs`. All file:line refs verified by read on 2026-09-09. Companion docs: `2026-09-09-thumb-storm-evidence.md` (digest), `findings-external-best-practices.md`.

---

## 1. Current supersession logic — what actually happens (VERIFIED)

### 1.1 The registry and its entries

- `ActiveDownload` struct: `stream_cache.rs:182-215`. Fields: `start_byte`/`end_byte`, `progress_tx: watch::Sender<u64>` (:190), `cancel_flag: Arc<AtomicBool>` (:206), `source_id: Option<String>` (:214). Multiple downloads per message live in a `Vec` (`MAX_CONCURRENT_DOWNLOADS_PER_MESSAGE = 10`, `stream_cache.rs:119`).
- `register_download`: `stream_cache.rs:825-915`. Takes the `active_downloads` mutex, enforces the 10-slot cap (:828), runs the zombie-cancel sweep (:864-884), then pushes a new entry with a fresh `watch` channel initialized to `initial_progress.max(start_byte)` (:890-904).
- `unregister_download`: `stream_cache.rs:963-987`. Removes the exact `(start_byte, end_byte)` entry; **dropping `progress_tx` is the only "download ended" signal subscribers get** (:970-971).
- `DownloadGuard` (server.rs:296-328) unregisters on response-stream drop, using `Handle::try_current()` to survive shutdown (:317-325).

### 1.2 Zombie-cancel (supersession) rules

Pure decision function `should_cancel_zombie`: `stream_cache.rs:157-177`, called from `register_download` at :874 with `CANCEL_DISTANCE_BYTES = 8MB` (:849):

| Condition | Result |
|---|---|
| gap between ranges ≤ 8MB (overlap/adjacent/near) | **never cancel** (:166-168) |
| gap > 8MB, playhead known | cancel only if NEW range is at least as close to the playhead (`new_d <= old_d`, :169-174) |
| gap > 8MB, playhead **unknown** | **cancel** — original distance-only behaviour (:175) |

- Supersession only occurs **within the same source_id**: `source_ids_match` (`stream_cache.rs:124-130`) gates the sweep at :866. `None` matches `None` only; `Some("duration")` never cancels `Some("thumbnail")`'s download and vice versa. **Cross-source-id cancellation already does not exist** — the digest's framing ("multiple overlapping range-reads cancel each other") needs one correction, see §1.4.
- Playhead protection is playback-only: `playhead_bytes` (`stream_cache.rs:330-337`) is written by exactly two sites — `cmd_report_playback_position` (`streaming.rs:1998`) and the authoritative remux-seek path (`server.rs:1121`). Both fire only during playback. **During folder browsing (the storm session: zero playback) playhead is `None` for every message**, so every distant same-source_id pair takes the aggressive "cancel" branch (:175).

### 1.3 Subscription (the coalescing that already exists)

- Entry: `stream_media` → `find_best_covering_download` (`server.rs:1244-1248` → `stream_cache.rs:739-773`). Requires **full range coverage** (`dl.start_byte <= start_byte && dl.end_byte >= end_byte`, :752) and subscribes only if the download's effective progress is ≤ `MAX_SUBSCRIBE_DISTANCE = 10MB` behind our start (`server.rs:1251-1254`).
- Subscriber loop: `server.rs:1293-1416`. Follows the `watch` cursor, reads chunks from the **disk cache file** (no memory buffering, :1386-1397), never touches the semaphore or rate limiter (:1406-1407).
- **On download end** (`progress_rx.changed()` → `Err`, :1310-1364): deliver whatever contiguous cached bytes remain from meta (:1322-1350), then `break` → the HTTP body **ends short** (chunked 206 without Content-Length, :1418-1438). `bytes_remaining > 0` is logged at :1414-1415 and acknowledged as deliberate in the comment at :1419-1425.
- **On cache `read_exact` failure** (:1399-1403): `log::error!` + `break` → same short body. This is the digest's `failed to fill whole buffer` → `COORDINATOR: Subscriber … completed (bytes_remaining=2097152)` on msg 18.
- The subscriber **never checks `dl.cancel_flag`** (verified: no `cancel_flag.load` anywhere in 1280-1416) — it learns about cancellation only indirectly, when the owner's loop breaks and `DownloadGuard` drops `progress_tx`.

### 1.4 The storm mechanism, precisely (correction to the digest)

Same-source_id distant reads cancel each other; **subscription is source-id-agnostic**, so the cancelled download's *foreign* subscribers are truncated as collateral:

1. Both pipelines open the same big MKV. Each ffmpeg issues head (0), mid, and tail (~1.6-1.7GB) reads — mutually >8MB apart. `/thumb` uses `source_id=thumbnail&max_bytes=5242880` (server.rs:7783-7787); `/duration` uses `source_id=duration&max_bytes=2097152` (server.rs:7691-7695).
2. Request A (say duration, tail range) misses cache → poll → cached run < 5MB (`MIN_BOOTSTRAP_CACHED_BYTES`, server.rs:1592; `should_bootstrap_from_telegram`, server.rs:678-691) → Telegram fallback **registers download D(duration) at the tail** (server.rs:1743).
3. Request B (thumbnail, overlapping tail range, e.g. `1707519368-1707769367` vs D's `1704456196-…`) is covered → **subscribes to D** (distance ≈ 3MB ≤ 10MB — matches the log's `distance=24569`).
4. The duration pipeline's *own next read at a distant offset* (head/mid) calls `register_download`; same source_id, gap ≫ 8MB, playhead `None` → **D is cancelled** (:874-877). D's owner loop breaks at the cancel check (server.rs:1784-1794, "partial, superseded"), `DownloadGuard` unregisters, `progress_tx` drops.
5. Subscriber B wakes with `Err`, delivers the partial prefix, ends **short** (its `bytes_remaining=233630` in the log). ffmpeg sees a truncated body → I/O error → probe fails → frontend retries → new request → the aborted attempt left only a 4KB fragment → `< 5MB bootstrap` → **fresh Telegram download** → goto 2. Hundreds of 2-5MB re-downloads; ~5.9GB for ~6 thumbnails.

So the two defects are: **(i)** zombie-cancel ignores foreign riders, **(ii)** a subscriber whose ride dies has no self-recovery — it ends short, and the `<5MB` bootstrap turns each truncation into a fresh multi-MB download. Cross-source-id cancel is *not* the bug (it's already prevented); the truncation of foreign subscribers *is*.

### 1.5 The other download paths (for completeness)

- `/stream` 15s Telegram fallback: server.rs:1719-1938. Blocking `semaphore_clone.acquire()` per chunk (:1776) + `throttle_api_calls` 300ms limiter (server.rs:430-433, :830-851). Note: `FALLBACK_TIMEOUT_MS = 15000` (:1560) while the surrounding comments still say "30s" (:1465-1466, :1699) — stale comment, worth a one-line cleanup in any patch.
- `download_and_cache_range` (DAC, keyframe search): server.rs:2086-2205 — `try_acquire` + 100-yield cap, i.e. background priority.
- HLS targeted segments: `hls/manifest.rs:925` registers with `source_id: None`.
- Global transport: `Semaphore::new(2)` (`lib.rs:271`) + 300ms `MIN_API_CALL_INTERVAL_MS` (server.rs:433) ≈ 1.14MB/s serialized.

### 1.6 How playback reads are protected vs thumbnails

- `source_id=playback` (frontend: `useMSEPlayer.ts:8416`) + playhead-aware cancel (trace-23 fix) + `seek-bisect` suppression of proactive spawns (`is_seek_critical_source`, streaming.rs:344-346) + `player_actively_downloading` 20s freshness window (streaming.rs:253, consumed at :2635-2639).
- Thumbnail/duration reads get **none** of this: no playhead reporter exists during browsing, so `playhead_bytes` stays empty and the cancel rule degrades to its most aggressive branch; and their fallback downloads **block-acquire** the semaphore (:1776), i.e. they compete with playback as equals rather than yielding like the proactive (try_acquire, streaming.rs:2640-2647) and DAC (try_acquire, server.rs:2129).

---

## 2. Q3 — production coalescing patterns and their fit here

| Pattern | How it works | Fit here |
|---|---|---|
| **singleflight / read-through** (Go `singleflight`, Rust `tokio` mutex-per-key) | First requester computes; joiners await the same future; result shared | Fits "one in-flight per message". Weak fit for *streaming* delivery: joiners here don't want the whole result, they want their own byte window as it lands — which the existing watch-cursor subscriber already implements |
| **Varnish busy objects** | One object fetch; request coalescing via a waiting list; **the busy object is never cancelled by a new request** | This is the exact missing invariant: an in-flight download with riders must not be killed by supersession. Directly applicable (see I1) |
| **nginx `proxy_cache_lock` + slice module** | Fixed-size slices (1-2MB); per-slice lock so concurrent range requests for overlapping slices coalesce into ONE upstream fetch; every response is assembled from cacheable slices | The "chunk-aligned key" idea (option c). Would fit Telegram's 512KB chunking, but requires restructuring delivery around slice completion rather than a moving cursor; large diff; playback's sequential sweep is naturally cursor-shaped |
| **CDN origin-shield / request coalescing** | Coalesce by (path, range) exactness, short hold window | Exact-range matching only — ffprobe/ffmpeg ranges rarely coincide exactly (different `max_bytes`, different seeks), so this would have coalesced ~0 of the storm's requests |
| **HTTP/2 prioritized streams** | Lanes/priorities; lower-priority streams yield bandwidth | Maps to the "lanes" ask (playback > thumb/duration). Here the serialized 300ms limiter already provides de-facto serialization; what's missing is admission ordering, not bandwidth multiplexing |

**Applicable pattern:** the repo already has a Varnish-style busy-object coalescer (subscriber model). What production systems add — and this repo lacks — is (1) **cancellation isolation** (never kill a busy object that others are waiting on), and (2) **admission priority** (who gets the next limiter slot). Both are achievable without adopting slice-based delivery.

---

## 3. Can the proactive prebuffer be generalized?

`proactive_prebuffer_download` (streaming.rs:2187-2762) already solves "one download per message serving many readers" — for the playback case:

- **Single-writer per message**: `has_proactive_task` single-slot (streaming.rs:2013), generation counters cancel stale tasks (:2319, :2464-2468).
- **Demand-driven gap selection**: `proactive_candidate_gaps` + `coalesce_sub_chunk_gaps` (streaming.rs:96-129, :2394-2401) compute arbitrary gaps including backfill; the sweep resumes at the first uncached byte (`proactive_whole_file_resume`, :83-94).
- **Yield-to-foreground arbitration**: `player_actively_downloading` freshness (20s, :253, consumed :2635-2639), semaphore `try_acquire` (:2640-2647), seek-critical suppression (:2045-2068), and the 5s post-seek hand-off yield with distance check `distance_to_nearest_download` (stream_cache.rs:717-726, streaming.rs:2446-2452, PROACTIVE_YIELD_STREAM_NEAR_BYTES = 12MB, :235).
- **Delivery is decoupled**: it never talks to HTTP clients; it publishes meta ranges (1MB quanta, first chunk immediate, :2691-2718) and everyone reads disk.

**Crucially, the proactive never registers in the coordinator** (verified: `register_download` callers are server.rs:1743 and hls/manifest.rs:925 only) and it only spawns from `cmd_report_playback_position` (streaming.rs:1939+) — i.e. **during playback only**. During folder browsing there is no proactive, which is why the storm ran unchecked.

**Generalization verdict:** as a *transport engine* it is an excellent basis for option (a) — it is already "one in-flight download per message, gap-coalesced, disk-mediated". But it has no request-completion semantics (a thumbnail reader needs *its* range within a deadline; the sweep may wander to other gaps first) and no lane ordering. Turning it into the coalescer's engine means: a lane-priority gap picker (serve pending-request gaps in priority order, then background sweep), plus a spawn trigger for browsing mode. Feasible (~the sweep's skeleton is reusable), but it touches the most heuristically-loaded code in the repo (seek yields, re-anchoring, freshness decay — each with its own trace-numbered fix) and therefore carries the highest regression risk to the sacred playback constraint. Recommendation: **do not generalize it now**; borrow its *invariants* (single writer, disk-mediated fan-out, yield-on-foreground) for the design, keep its code untouched.

---

## 4. Options with honest tradeoffs

### Option (a) — Full per-message coalescer with lanes

A `DownloadManager` per message: one in-flight download, a subscriber registry, a priority lane queue (playback > seek-bisect > thumbnail/duration > subs/warm), preemption between lanes.

- **Pros:** structurally eliminates the storm *and* duplicate head/tail/mid transfers across pipelines; explicit priorities; single limiter consumer per message (best utilization of the 1.14MB/s budget); the "right" long-term architecture.
- **Cons:** ~600-900 LOC across server.rs + stream_cache.rs + streaming.rs; rewrites the subscriber loop, register/unregister, and cancel semantics — every playback heuristic (playhead cancel, 5MB bootstrap, poll timing, 10MB subscribe distance, trace-21/23 fixes) must be re-proven; highest risk to playback cold-start (the sacred constraint); biggest test burden (489 Rust tests must stay green plus new pins). Lane queues also introduce a new starvation class if priorities are not strictly preemptive.
- **Verdict:** correct end-state, wrong *next* change. The repo's own history (Bug #6…#15, rounds 3-28, each a surgical trace-driven fix with tests) shows this codebase converges by minimal verified steps, not rewrites.

### Option (b) — Minimal patch: subscriber-aware supersession + short-read self-continuation

Two load-bearing changes (details §5):
1. **Never zombie-cancel a download that has foreign subscribers** (Varnish busy-object rule). Same-source supersession stays exactly as-is for the no-rider case.
2. **A subscriber whose ride ends short re-dispatches** (re-subscribe → disk-poll, bounded) instead of ending its HTTP body short.

- **Pros:** ~180-250 LOC net, 2 files, 4 functions + 2 guard structs; **zero change to the playback path's download semantics** (playback reads only gain a *stronger* guarantee: their riding download can't be killed under them either); kills the storm cycle at its root (step 4 of §1.4 becomes a no-op; step 5's re-bootstrap amplification disappears because the tail download now runs to completion); preserves the existing subscriber architecture (disk-mediated, bounded memory, no new locks on hot paths beyond the existing `active_downloads` mutex).
- **Cons:** does not by itself dedupe *non-overlapping* duplicate reads (duration's head read + thumbnail's head read are separate downloads — mitigated because the second one usually finds the first's cached ranges after the 1MB meta batch, ~2s at current speed); no explicit priority lanes — thumbnail fallback downloads still block-acquire the semaphore and can slow a concurrent playback cold-start (pre-existing behavior, not regressed; an optional 15-LOC `try_acquire`-with-yield for non-playback source_ids closes most of it); the "own-download" leg of continuation requires either a small duplication or extracting the fallback body into a helper (a mechanical ~180-LOC move).
- **Verdict:** best risk/reward; directly implements the digest's success criteria ("concurrent duration+thumb coalesce to ONE download serving both" — they already *do* coalesce via subscription; the patch makes the coalescing *survive*).

### Option (c) — Queue-per-message, coalescing identical ranges only

Requests queue per message; only exact-range duplicates share a download; others wait.

- **Pros:** simplest coalescing semantics (~120-180 LOC); trivially correct memory bounds; no cursor-following complexity.
- **Cons:** **would have coalesced approximately zero of the storm's requests** — the two pipelines' ranges overlapped but were never identical (2MB vs 5MB `max_bytes` windows, different starts: `1704456196-…` vs `1707519368-…`), and ffprobe/ffmpeg seek patterns make exact matches rare in general. Does nothing about supersession (the actual killer), nothing about priority, and *removes* the existing cursor-following subscription (a regression versus `find_best_covering_download`). Chunk-aligning the key (nginx-slice style) fixes the match-rate but then it's a restructured version of (a) with (a)'s diff size and none of its priority benefits.
- **Verdict:** rejected — it solves a problem the storm didn't have and regresses a capability that already exists.

---

## 5. Recommendation: Option (b), with a named path to (a)

Rationale: the storm is caused by two specific missing invariants (cancellation isolation, subscriber self-recovery), not by the absence of a lane architecture. The existing subscriber model already *is* a coalescer — it just isn't cancellation-safe. Option (b) adds exactly the two production invariants (§2) at ~¼ the diff of (a) with near-zero playback risk, and every piece of it is also a prerequisite building block of (a) — nothing is throwaway. If thumbnail traffic later needs true priority lanes, (a) can be layered on top (the subscriber registry and continuation machinery are its foundations).

### 5.1 State machine

```
OWNER (one ActiveDownload per registered range)                    SUBSCRIBER (per /stream request that subscribed)
══════════════════════════════════════════════                     ══════════════════════════════════════════════════
              register_download (server.rs:1743)                                subscribe (server.rs:1254, coverage+≤10MB)
                       │                                                        + record source_id in dl.subscriber_sources
                       ▼                                                                        │
                 ┌────────────┐  first chunk acquired                             ┌─────────────────────────────┐
                 │ REGISTERED │──────────────────────────▶┌──────────────┐      │ FOLLOWING (read disk behind │
                 └─────┬──────┘                           │ DOWNLOADING  │      │ progress cursor)            │
                       │                                  └──┬───┬───┬───┘      └──────────┬──────────────────┘
   cancel_flag set by  │        end_byte reached ──────────┘   │   │ owner HTTP          │ progress_tx dropped
   register_download   │        (DONE)                error×4 ──┘ │ stream dropped        │ (DONE/ERRORED/CANCELLED/
   ONLY IF: same       │                                 (ERRORED) │ (OWNER_GONE)         │  OWNER_GONE) — server.rs:1310
   source_id AND       ▼                                           ▼                      │
   dl.subscriber_sources ┌───────────┐                     unregister_download            ├──────────────┐
   ⊆ {new source_id}     │ CANCELLED │                     (progress_tx dropped)          ▼              │
   (NEW: foreign riders  └───────────┘                                   bytes_remaining == 0    │ bytes_remaining > 0
    block cancel)                                                              │                  ▼
                                                                               ▼           ┌───────────────────────┐
                                                                           SATISFIED        │ CONTINUING (≤ 2)      │
                                                                                           │ 1. find_best_covering │
                                                                                           │    → re-subscribe ────┼──▶ FOLLOWING
                                                                                           │ 2. disk-poll ≤ 5s ────┼──▶ FOLLOWING (serve cached)
                                                                                           │ 3. else (optional leg)│
                                                                                           │    own fallback dl    │
                                                                                           └──────────┬────────────┘
                                                                                                      │ budget/attempt exhausted
                                                                                                      ▼
                                                                                           SHORT_DELIVERED (current
                                                                                           behavior, bounded: ≤1 short
                                                                                           body per continuation)
```

### 5.2 Invariants

- **I1 (cancellation isolation — the fix):** `register_download` may set `cancel_flag` on an existing download only if `source_ids_match` (unchanged) **AND every recorded subscriber source of that download matches the new request's source_id**. A download carrying any foreign rider is never superseded; the new request registers its own download instead (semaphore serializes them; both complete).
- **I2 (supersession scope):** supersession happens only within a single source_id (already true, `stream_cache.rs:124-130`, :866). No cross-source-id cancel exists before or after this change.
- **I3 (no silent truncation):** a subscriber whose riding download ends with `bytes_remaining > 0` gets at most `MAX_SUBSCRIBER_CONTINUATIONS = 2` re-dispatch attempts before any short body. `cached_prefix` requests never subscribe (server.rs:1244-1248) so their frontier semantics are untouched.
- **I4 (bounded re-download):** each continuation may cause at most one new registered download (via the existing fallback path), and only after the 5s poll budget proves no covering download exists. Total per original HTTP request: ≤ 1 + 2 downloads.
- **I5 (playback is untouched where it matters):** `source_id=playback`/`seek-bisect` cancel semantics, the 5MB bootstrap decision, poll-wait gating, `FALLBACK_TIMEOUT_MS`, the proactive's yields — all byte-identical. Playback subscribers only *gain* I1/I3 protection.
- **I6 (bounded memory):** no new buffers. Subscribers continue to read from the disk cache file; `subscriber_sources` is a `HashSet<String>` per `ActiveDownload` (≤ 10 downloads × HTTP requests per message). No mmap, no shared byte queues.
- **I7 (durability before signaling):** unchanged — `progress_tx` advances only after `write_all` + meta publish (server.rs:1824-1868), and dropping it only means "no more bytes will arrive", never "published bytes are invalid" (they're on disk + in meta). Continuations rely on this.
- **I8 (Windows-safety):** no new file opens beyond the existing per-subscriber read handle (default share modes); no deletes; all new async work spawns through the `Handle::try_current()` guard pattern (copy of `DownloadGuard`, server.rs:317-325), so shutdown can't panic. The `os error 32` deferred-deletion machinery is unaffected.

### 5.3 Event semantics

- **Subscriber join:** `find_best_covering_download` (coverage + ≤10MB distance) → subscribe → `record_subscriber_source(message_id, dl_range, own source_id)` under the `active_downloads` mutex (atomic with I1's check). Cursor starts at the subscriber's own `start_byte`, not the download's.
- **Subscriber leave (client disconnect / stream drop):** `SubscribeGuard::drop` removes the source from `dl.subscriber_sources` (spawned unregister, `try_current`-guarded). Riders never keep a download alive past its owner — the owner's stream drop still ends the download; I3 covers the riders.
- **Download completion (DONE):** owner unregisters → `progress_tx` drops → each rider consumes remaining cached bytes; `bytes_remaining == 0` → SATISFIED; else → CONTINUING (usually resolves instantly from the now-complete meta).
- **Download error (ERRORED after 3-4 retries, server.rs:1897-1915):** identical to DONE for riders (progress_tx drop) → CONTINUING; the poll leg serves whatever reached disk; riders do not inherit the owner's backoff/retry loop (the existing "Retrying in 3s" while app exits stays owner-local).
- **Timeout:** riders have no independent timeout today; CONTINUING adds a 5s poll budget per attempt (aligned with the poll path's existing 5s no-active-download heuristic, server.rs:1693-1697), capped at 2 attempts. Overall bound remains the client's own timeout (ffmpeg probe timeout / frontend AbortController).

### 5.4 Interaction with the 5MB bootstrap and the semaphore+300ms limiter

- **5MB bootstrap (`MIN_BOOTSTRAP_CACHED_BYTES`, server.rs:1592; `should_bootstrap_from_telegram`, :678-691):** unchanged as a rule. Its *amplification effect* disappears: today every cancel orphans a 4KB fragment that forces the next attempt to re-bootstrap 2-5MB from Telegram; with I1 the tail download survives and completes, so subsequent requests (same or other pipeline) hit the `find_best_covering_download` / CACHE-PREFIX paths instead of re-bootstrapping. Bounded transfer per video converges toward 1 head + 1 tail + 1 mid read naturally.
- **Semaphore (2 permits) + 300ms limiter:** no protocol change — every download still acquires per-chunk and passes `throttle_api_calls`. Coalescing *reduces* the number of concurrent download loops competing for the same serialized budget (in the storm, 40+ sequential re-downloads become 2-3 serialized downloads), which improves effective throughput for everyone. Subscribers continue to use neither (disk reads only).
- **Known residual (documented, optional 15-LOC follow-up):** non-playback fallback downloads still *block*-acquire (server.rs:1776), so a thumbnail read can occupy a permit during a playback cold-start. Switching non-playback source_ids to `try_acquire` + 500ms yield (the DAC pattern, server.rs:2129-2148) gives playback de-facto lane priority without a lane architecture.

### 5.5 Minimal-diff plan

| # | File / function | Change | ~LOC |
|---|---|---|---|
| 1 | `stream_cache.rs` `ActiveDownload` (:182-215) | add `subscriber_sources: Arc<StdMutex<HashSet<String>>>` | +6 |
| 2 | `stream_cache.rs` `register_download` (:864-884) | extend the cancel guard: skip `should_cancel_zombie`-positive cancels when `dl.subscriber_sources` contains a source ≠ new `source_id` (I1) | +12 |
| 3 | `stream_cache.rs` new `record_subscriber_source` / `remove_subscriber_source` (mutually excluded by the `active_downloads` mutex) | new methods | +30 |
| 4 | `server.rs` new `SubscribeGuard` (mirror of `DownloadGuard` :296-328, `try_current`-guarded spawn) | new struct | +35 |
| 5 | `server.rs` subscriber branch (:1254-1440) | record source + guard on subscribe; on `changed()→Err` with `bytes_remaining>0` and attempts<2: (i) re-`find_best_covering_download` → swap `progress_rx`, continue same loop; else (ii) 100ms disk-poll for ≤5s serving cached ranges; else short-deliver | +70-110 |
| 6 | *(optional, same PR or follow-up)* `server.rs` fallback loop (:1774-1780) | `try_acquire`+yield for non-playback `source_id`s | +15 |
| 7 | *(optional, follow-up)* extract server.rs:1719-1938 into `run_telegram_fallback(...)` | enables continuation leg 3 (own download) without duplication; mechanical move | ~180 moved, +20 |
| 8 | Tests | unit: subscriber-aware cancel rule (pure fn or table-driven over registry); integration-style: foreign rider blocks cancel; short-read triggers re-subscribe; `cached_prefix` unaffected; shutdown guard | +90-120 |

Net new logic: **~180-250 LOC** (excluding the optional extraction), touching `register_download`, `ActiveDownload`, the subscriber branch of `stream_media`, plus two new guard/record primitives — no signature changes elsewhere, HLS/DAC/proactive paths untouched. Phase-gate suggestion: commit 1 = #1-#4 + cancel-rule tests (storm root-cause fix, independently shippable); commit 2 = #5-#6 + continuation tests; follow-up = #7.

---

## 6. Answers to the digest questions

**Q3 (production coalescing patterns):** §2 — the applicable pattern is Varnish busy-object coalescing (never cancel an in-flight fetch that others are waiting on) on top of the existing cursor-following subscriber model; nginx-slice/chunk-aligned coalescing and HTTP/2-style lanes are the (a)/(c) end-states, not prerequisites.

**Q7 (per-message coalescer design):** §1 documents the verified supersession mechanism (correction: cross-source-id cancel already cannot happen; the killer is same-source cancel + source-agnostic subscription + `<5MB` re-bootstrap amplification). §4-§5 give the three options, the recommendation (option b, subscriber-aware supersession + bounded short-read continuation, ~180-250 LOC), its state machine, invariants I1-I8, event semantics, bootstrap/limiter interactions, and the function-level minimal-diff plan.

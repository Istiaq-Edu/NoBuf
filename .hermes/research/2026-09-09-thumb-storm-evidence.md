# Research digest: cold-open thumbnail/duration download storm (2026-09-09)

## Context
Tauri 2 app (Rust backend `app/src-tauri`, React frontend `app/src`) streaming videos from Telegram (grammers MTProto). Video grid cards fetch (a) a static thumbnail JPEG, (b) a duration, via localhost HTTP endpoints backed by an actix server that range-reads a disk cache, backed by Telegram downloads through a global semaphore + 300ms rate limiter (~1.14MB/s effective, serialized).

## The defect (from a 3-minute dev session log, folder `3574767635` with ~6 large MKV/TS files 1.3–1.9GB)

**Net effect: ~5.9GB downloaded from Telegram, ~6 thumbnails produced, zero playback.**

### Log receipts (abridged, timestamps 13:03–13:06)
- 13:03:07 startup: stream-cache wiped (fresh session). 13:06:01 exit: `[CACHE] clear_all_robust: freed 5948.2 MB`.
- Every request is `source_id=thumbnail` or `source_id=duration` — no playback in session.
- msg 18 @13:03:16: `[PREBUFFER] COORDINATOR: Cache read failed for msg 18 at offset 0: failed to fill whole buffer` (ERROR) → `COORDINATOR: Subscriber for msg 18 range 0-2097151 completed (bytes_remaining=2097152)` → `[REMUX-PROBE] msg 18: ffprobe failed (probesize=2M): ... I/O error` → frontend console: `/duration/3574767635/18` **404** → duration probe dead-marked for session. One second later the /thumb path probed the same file fine: `[THUMB] msg 18: discovered duration 3548.0s`.
- msg 2 & msg 3 from 13:04:35 → 13:06:00 (app killed): sustained storm. Interleaved `source_id=duration` and `source_id=thumbnail` STREAM-REQs on the SAME message at overlapping tail ranges (e.g. `1704456196-1707769367`, `1707519368-1707769367`). Pattern per cycle:
  1. `COORDINATOR: msg N range X subscribing to active download Y (progress=..., distance=24569)`
  2. `COORDINATOR: Subscriber for msg N range X completed (bytes_remaining=233630)` — **completes SHORT**
  3. New STREAM-REQ same range → `[STREAM-FALLBACK] msg N cancelled at offset ... (bytes_sent=... of ...) — partial, superseded`
  4. `CACHE-PREFIX: msg N served ... (4092B from disk cache), remainder ... from poll` → `cached run = 4092 bytes (< 5MB bootstrap threshold) — using Telegram bootstrap` → fresh download
  5. goto 1. Hundreds of 2–5MB re-downloads; ~40+ cycles on identical ranges.
- Exit: `[STREAM-FALLBACK] Download error ... dropped (cancelled)` ×5, `Retrying in 3s (attempt 1/3)` — retries still armed as app exits. Two cache files locked (os error 32) on exit.
- Frontend console @startup: `GET /thumb/4329207380/2 ... 429`, `/3 ... 429` — static-thumb burst self-collides with per-message serialization.

### Key code sites (verify all before relying)
- `server.rs:1330-1415` — coordinator subscriber loop. `:1400` `read_exact` failure → `log::error!` + `break` → subscriber stream ENDS with `bytes_remaining > 0` (short body, chunked encoding, comment at :1418-1425 acknowledges short delivery).
- `server.rs:1370-1384` — `progress = *progress_rx.borrow()`; `available_end = progress.min(subscriber_end)`; reads assume bytes at ≤progress are readable on disk. **Suspect: progress is published before bytes are flushed/visible in the cache file → `failed to fill whole buffer`.** Verify where progress_tx.send happens relative to file write+flush (find the writer side).
- `server.rs:1592` — `MIN_BOOTSTRAP_CACHED_BYTES = 5MB`: cached prefix < 5MB → ignore cache, fresh Telegram bootstrap download. Aborted attempts leave 4KB fragments → every retry re-bootstraps.
- `server.rs:1792` — cancellation logging: `EMPTY-BODY orphaned read` vs `partial, superseded`. Find the register_download/zombie-cancel logic that decides supersession (search `superseded`, `zombie`, `cancel` in server.rs).
- `stream_cache.rs:330-350` — `playhead_bytes` zombie-cancel rationale (prior trace-23 fix: two `source_id=playback` reads cross-cancelled 40×). Thumbnail/duration reads are NOT playback reads — check whether they participate in the same supersession and whether the playhead heuristic protects or ignores them.
- `/duration` endpoint (server.rs, this session's code): resolve-failure → 502 (retryable), but msg 18 got **404** on an ffprobe **I/O error** (truncated read) — verify the exact mapping; the probe-failure path may still return 404 (permanent dead-mark) instead of 503/502.
- `useVideoCardThumb.ts` (frontend): on card mount BOTH the static-thumb fetch AND the duration probe fire independently → two concurrent range-readers on the same message → the storm's input pair. Also: static-thumb burst for all visible cards on folder open → 429s.
- Big-MKV structure: seek index (cues/seekhead) at EOF → every ffmpeg probe/seek does a ~250KB–2MB TAIL read at 1.0–1.6GB offsets PLUS a mid-file read. These are the ranges being fought over.

### Constraints (solutions must respect)
1. Playback is king: player cold-start needs the 5MB bootstrap behavior; MSE starvation timeout ~10s. Any coalescing must not delay or truncate playback reads.
2. Telegram transport: global semaphore + 300ms limiter; FLOOD_PREMIUM_WAIT risk; ~1.14MB/s effective. Downloads are expensive; disk-cache hits are free.
3. Thumbnails/durations are LOW priority vs playback: existing yield-on-playback semantics (`setPlaybackBusy`) must survive.
4. Windows: file locks (os error 32 observed); atomic writes; no mmap assumptions.
5. grammers-client pinned; raw TL access IS possible (already used for document thumbs). `video_thumbs` (MPEG-4 thumbnail track) exists in TL schema but grammers doesn't map it — potentially fetchable raw.
6. No upstream patches; local fixes only. Repo conventions: cargo test --no-default-features (489 tests), vitest (1288), phase-gated commits, mutation tests on fixes.

### Success criteria
- Cold-open folder with N big uncached videos: bounded transfer (target ≤ ~15MB/video: 1 head + 1 tail + 1 mid read), no livelock, no cancel-supersede cycles.
- Concurrent duration+thumb on same message coalesce to ONE download serving both.
- /duration transport failure NEVER dead-marks; only probe-ran-clean-and-no-duration does.
- Static-thumb burst on folder open: no self-inflicted 429 storms.
- All 489 Rust + 1288 frontend tests green; new tests pin each fix; mutation-verified.

## Research questions (per-angle briefs reference this)
Q1. Exact mechanism of `failed to fill whole buffer` — progress-before-flush race, or partial write, or lock contention? (needs writer-side read)
Q2. What should a subscriber do when its cache read fails short — retry-read, wait-for-progress, fall back to own download, or fail the WHOLE request so the client retries cleanly?
Q3. How do production systems coalesce concurrent overlapping range requests (singleflight/read-through/CDN slice coalescing)? Applicable pattern for this coordinator?
Q4. Can the duration+thumbnail double-read be merged into one backend pass (probe + frame in one ffmpeg invocation, one set of range reads)?
Q5. Can Telegram's server-side `video_thumbs` (MPEG-4 thumbnail track) replace local ffmpeg frame extraction for hover previews entirely? Feasibility via raw TL from grammers session.
Q6. Frontend: per-message serialization of static-thumb + duration-probe dispatch; burst pacing on folder open. Exact minimal changes.
Q7. Backend: per-message download coalescer design — one in-flight download per message serving N subscribers, no supersession between distinct source_ids, bounded lanes. Invariants + minimal diff.

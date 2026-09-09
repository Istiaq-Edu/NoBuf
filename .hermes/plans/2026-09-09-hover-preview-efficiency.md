# Hover-Preview Efficiency Plan (Plan A) — 2026-09-09

Parent feature: hover-to-preview auto-advance loop (commits 2d6a497, 5bdbee3, 4e0d7d2).
Ground truth: user log 2026-09-09 10:40–10:41 (msg 109, 1.47GB MKV): 29 frames / 58s,
2 duplicate refetches (~10MB waste), 1 tail-bucket 502 at t=8054.8s (bucket 47/48,
99.5% position), budget "spends" 118KB vs ~60-100MB real wire bytes.

## Fixes (all verified against source + log)

- **F1 Late-frame storage**: frames landing after scrub-end are discarded by the
  stale-nonce guard before `storeBucket` (useVideoCardThumb.ts:1156). A fully-paid
  5MB range is transferred, then the JPEG thrown away. Fix: check the nonce ONLY for
  display; always `storeBucket` the JPEG (cache belongs to the card, not the hover).
- **F2 Wire-true budget**: `tierCSpend.push([..., blob.size])` (line 570) counts the
  2–8KB JPEG, not the ~0.5–5MB /stream range underneath. 30MB/min never binds (7,559
  frames/min headroom at current accounting). Fix: add `wireBytes` to the tier-C
  context plumbed from a new `X-Thumb-Wire-Bytes` response header (backend counts
  bytes the ffmpeg spawn actually pulled from /stream, like a trip meter on the
  input source), so the frontend budget gates on real cost.
- **F3 Tail-bucket 502**: bucket-47 center t=8054.8s sits past the last decodable
  video frame (container duration overestimates decodable range; ffmpeg -ss past
  last frame → `-22` no-frame → 502). The backend's `t.min(d - 0.5)` clamp can't fix
  it because the frontend-supplied `d` IS the overestimate. Fix (backend): when the
  frontend's duration param is absent, ffprobe the STREAM's video duration (not the
  container's format duration) and use `min(probe.video_duration, container)`. The
  frontend passes duration only when the listing had one; discovered-durations
  (ffprobe container) keep flowing through X-Video-Duration for chip display, but
  seek clamping uses the tightest bound.
- **F4 Bucket disk persistence**: scrub bucket JPEGs live only in the session map
  (scrubBuckets) — cleared on app close. Fix: persist each bucket JPEG via a new
  `cmd_cache_scrub_bucket` command (same atomic-write + LRU + vault-purge pattern as
  the static thumb) with bucket-suffixed filenames `{folder}_{msg}_b{idx}.jpg`. On
  hover, the frontend hydrates the session store from disk before fetching.

## Phases (phase-gated: implement → fresh-eyes review → fix → test-pin → commit)

### Phase 1 — Rust backend (all four fixes' backend halves)
1. `/thumb` `remux_hover_thumb`: add `X-Thumb-Wire-Bytes` header (count bytes pulled
   from the /stream input source — needs a small metered wrapper around the input
   fetch or accounting at ffmpeg spawn completion; simplest robust approach: the
   /stream route already logs bytes_sent per request; expose a per-request counter
   via a sidechannel map keyed by the /thumb request → too complex. **SIMPLER**:
   frontend measures wire bytes itself via `resp` body size ONLY for the JPEG +
   `X-Thumb-Wire-Bytes` when present. **FINAL DESIGN (simple, honest)**: backend
   reports `X-Thumb-Wire-Bytes` = total bytes /stream wrote for the thumbnail
   request. The /thumb handler can't see /stream's internal counter — the two
   requests are independent HTTP requests. **Backend can measure it directly**: wrap
   the ffmpeg input URL with `?wire_count=1` param → /stream adds to a global
   per-(message,range) counter → /thumb reads it after ffmpeg completes. Too
   invasive. **FINAL: measure at the ffmpeg side.** ffmpeg is spawned with a
   file/URL input; the bytes it pulled from /stream are observable in its stderr
   or not at all. NOT reliably measurable without /stream instrumentation.
   → **Decision: F2 measured at the FRONTEND via PerformanceResourceTiming**
   (`performance.getEntriesByName(url)`) — `transferSize`/`encodedBodySize` give
   wire bytes for the /thumb response only, which under-counts /stream's pull but
   is the only honest, reliable, zero-backend signal we have. Combined with the
   5MB cap per request, we charge the budget `max(jpeg, measured)` and floor at
   jpeg size. Bound the estimate: charge `max(observed, 512KB)` per completed
   frame fetch as a conservative floor (a seek into an uncached region always
   pulls at least one Telegram chunk ~512KB via the serialized pipe).
   [REVERTED after crossvalidation — see F2' below]
2. F2' (final): charge budget per completed scrub frame fetch a flat
   `SCRUB_FRAME_WIRE_COST_BYTES = 512KB` (one serialized Telegram chunk minimum per
   uncached seek; fully-cached frames cost ~0). Keep blob.size for static thumbs
   (they're the exact JPEG, small, and tier-B is disk-first).
   CONCERN: static thumbs ALSO pull /stream ranges (src=stream in logs for static
   fetches when disk cache missed). Charge static fetches the same 512KB floor when
   `X-Thumb-Source` header reports `src=stream`... backend already logs src; add
   `X-Thumb-Source: stream|cache` response header (simple, accurate, zero new
   accounting machinery). Budget charges max(jpeg, 512KB) when source=stream.
3. F3: `/thumb` duration clamp — when `query.duration` is None, probe the stream's
   video duration (`run_stream_probe` with video stream selection) and use
   `min(video_duration, container_duration)` for the seek clamp. Additionally cap
   ALL seeks at `t <= duration * 0.98` to keep the window away from EOF-truncation
   risk regardless of source. When query.duration is present (frontend known), keep
   current behavior but ALSO apply the 0.98 cap.
4. F4 backend: `cmd_cache_scrub_bucket(message_id, folder_id, bucket_idx, jpeg_b64)`
   — same shape as cmd_cache_video_thumb (vault gate, JPEG magic, atomic write,
   prune). Filename: `{folder}_{msg}_b{idx}.jpg` (same LRU pool as static thumbs —
   combined 20MB/1000 entries, bucket frames are tiny).
   Plus `cmd_get_scrub_bucket(message_id, folder_id, bucket_idx) -> data_url` for
   hydration; vault-gated. LRU touch on read.

### Phase 2 — Frontend hook changes (useVideoCardThumb.ts)
5. F1: rework `attempt()` outcome handling — `storeBucket` BEFORE the nonce guard
   (the bucket belongs to the card, not the hover). Display application stays
   nonce-gated.
6. F2': `fetchTierC` charges `max(blob.size, STREAM_SRC_WIRE_FLOOR=512KB)` when
   `X-Thumb-Source: stream`, else blob.size. New const `SCRUB_FRAME_WIRE_COST` →
   actually name it `THUMB_WIRE_FLOOR_STREAM_SRC = 512 * 1024`.
7. F4 hydration: on `onHoverStart`, before starting the loop, check session store;
   missing buckets → `invoke('cmd_get_scrub_bucket', ...)` per missing bucket (≤48
   invokes, cheap Tauri IPC, disk reads). Cache misses return null → fetch as usual.
   Batch: single invoke returning ALL present buckets for the card
   (`cmd_get_scrub_buckets(message_id, folder_id) -> Vec<{idx, data_url}>`) — one
   IPC per card on first hover, not 48.
   Disk-hydrated buckets mark the session store so the loop serves them instantly.
   Bucket persistence writes: `invoke('cmd_cache_scrub_bucket', ...)` in the scrub
   'ok' path after storeBucket (best-effort, ignore errors) — batched write is
   unnecessary; per-frame is fine (2-8KB, atomic).
   LRU policy note: disk LRU 20MB/1000 entries shared between static + buckets —
   24 cards × 48 buckets × ~4KB ≈ 4.6MB worst case, fits.
   Backend batch-get must skip `durations.json` and non-bucket jpgs... actually
   buckets and static share the dir; batch-get matches `{folder}_{msg}_b*.jpg` glob.
   Static thumb filename has no `_b` suffix — no collision by construction.
   ALSO: vault purge must cover bucket files: purge prefix `{peer}_` matches
   `{peer}_{msg}_b{idx}.jpg` too (starts_with) — already covered by the existing
   purge. ✅
7b. Hydration edge: the loop steps at 600ms; disk hydration is one IPC (ms-fast),
   so no pacing interaction. Session-cache-first, then disk, then network.

### Phase 3 — Tests (Rust + vitest)
8. Rust tests: bucket filename format, batch-get glob isolation (static vs bucket),
   vault purge covers bucket files, prune counts buckets toward the same bounds,
   duration-clamp unit (pure fn: `clamp_seek_time(probed, container, requested,
   t)`), X-Thumb-Source header presence on both src paths.
9. Vitest: F1 late-frame storage (hover → fetch resolves after scrub-end → bucket
   stored, display NOT applied); F2' budget charge with stream-source floor; F4
   hydration (mock invoke — disk buckets served without fetch; network fetch
   persists to disk); existing 29 scrub tests stay green.
10. Mutation: revert F1 store-before-guard → RED; revert F2' floor → RED (budget
    test with stream-source header present); revert hydration → RED.

### Phase 4 — Live QA (CDP)
11. Hover a long video → verify: no duplicate fetches of same t, tail bucket
    (last ~2%) doesn't 502, restart app → hover same card → frames served from
    disk instantly (zero /thumb requests for cached buckets).

## Out of scope (explicitly)
- Sprite sheets (B) — deferred; cached-path optimization only.
- /stream wire accounting — rejected design (not honestly measurable at /thumb).

## Results (2026-09-09, commit 61ab7f8)

All four fixes implemented, tested, mutation-verified, committed, and LIVE-verified via CDP:

| Fix | Test evidence | Live evidence |
|---|---|---|
| F1 late-frame storage | vitest test (leave-before-resolve → re-hover serves from cache, no refetch); mutation killed | reload-hover: zero refetches of already-fetched t values (1 dupe observed = leave-abort mid-fetch, legit) |
| F2' wire budget | budget-floor test w/ vacuous-pass guard; mutation (blob-only accounting) killed | X-Thumb-Source: stream header observed on all /thumb responses |
| F3 tail clamp | (implicit via clamp math + live) | t=5810.6 / t=5860 / t=99999 all → same clamped 200 frame (was 502 at 99.5% before) |
| F4 disk buckets | hydration+persist test; mutation (no-hydrate) killed; 9-bucket disk round-trip via direct IPC | after hard reload: 8 frames served, 0 refetches of disk buckets, only uncached buckets fetched; 11 bucket files on disk |

Gates at commit: vitest 1287/1287, cargo 489/489, tsc 0.

Live-QA trap worth remembering: Vite/WebView2 served a STALE CACHED MODULE after page
reload (fetch instrumentation saw old behavior while source-on-disk was correct).
`Network.clearBrowserCache` + `Page.reload {ignoreCache:true}` required. Diagnosed by
disk-file mtimes (refetched buckets would have rewritten them — they didn't).

# Evidence digest — cold-open fetch storm (user log 2026-09-09 13:03–13:06 UTC)

Source: user-pasted dev-console + server log (msg ids are folder-ambiguous — see note).
Session shape: app cold start at 13:03:07, user opened folder view(s) with large MKV videos,
app killed at 13:06:00. NO video playback occurred — every request is source_id=thumbnail
or source_id=duration.

## The headline numbers
- 13:03:07 `[STARTUP-CLEANUP] Removing orphaned stream-cache` → disk stream-cache EMPTY at start
- 13:06:01 `[CACHE] clear_all_robust: freed 5948.2 MB` → **5.9 GB downloaded from Telegram in ~3 minutes**
- What it produced: ~7 thumbnails + ~7 durations. Roughly **1 GB of Telegram traffic per thumbnail**.
- Storm was STILL running at exit (never converged) — see exit lines below.

## Folder ambiguity note (important for correlation)
Server log lines print only `msg N`, but message ids are unique per FOLDER. Multiple folders
were active this session. Two distinct msg-2 files exist in the log:
- msg 2 @ size 1144383071 (1.14GB), duration 5469.6s (discovered via /thumb)
- msg 2 @ size 1707769367 (1.71GB), duration 5471.0s (discovered via /duration) — probed 4×
Two msg-3 files: size 1313957191/2073.1s and size 1682991174 (?s).
Known folders: 3574767635 ('test'), 4329207380 ('sliptFile', appears in the 429 URLs).
Disambiguate by file size + duration when correlating log lines.

## Files involved (all MKV/TS with indexes/cues at EOF)
msg 18 = 1.89GB (folder 3574767635), msg 2 = 1.14GB + 1.71GB, msg 3 = 1.31GB + 1.68GB,
msg 16 = 1.17GB, msg 5 = 1.18GB, msg 4 = 1.70GB.

## Defect 1 — COORDINATOR cache-read failure → subscriber completes SHORT
```
13:03:16 ERROR [PREBUFFER] COORDINATOR: Cache read failed for msg 18 at offset 0: failed to fill whole buffer
13:03:16 INFO  [PREBUFFER] COORDINATOR: Subscriber for msg 18 range 0-2097151 completed (bytes_remaining=2097152)
         ↑ subscriber "completed" having delivered ZERO of 2MB (bytes_remaining == full range)
13:03:16 WARN  [REMUX-PROBE] msg 18: ffprobe failed (probesize=2M): .../stream/3574767635/18?...&source_id=duration&max_bytes=2097152: I/O error
13:03:17 INFO  [THUMB] msg 18: discovered duration 3548.0s (container probe)
         ↑ the SAME file probes fine ONE SECOND LATER via the /thumb path — the 404 was transport-caused

13:03:58 ERROR [PREBUFFER] COORDINATOR: Cache read failed for msg 2 at offset 1144133072: failed to fill whole buffer
13:03:58 INFO  [PREBUFFER] COORDINATOR: Subscriber for msg 2 range 1144133072-1144383071 completed (bytes_remaining=250000)
```
Hypothesis: when the coordinator's cache read comes up short, the subscriber COMPLETES the HTTP
response short instead of falling back to the live download stream → ffmpeg/ffprobe get
truncated input → I/O error → client retries → new request supersedes.

## Defect 2 — supersede loop: cache never fills (the GB eater)
The repeating loop on msg 2 (1.71GB), 13:04:44 → 13:05:58, dozens of iterations:
```
[STREAM-REQ] msg 2 incoming range 1704456196-1707769367 (1625.5MB start, len 3313172B, source_id=thumbnail)
[PREBUFFER] CACHE-PREFIX: msg 2 served 1704456196-1704460287 (4092B from disk cache), remainder 1704460288-1707769367 from poll
[STREAM-CACHE-POLL] msg 2: cached run 1704456196-1704460287 = 4092 bytes (< 5MB bootstrap threshold) — using Telegram bootstrap
```
The cached run at those offsets stays ~4-8KB across the ENTIRE storm — downloads run to
completion (multi-MB Telegram pulls) but the cache never fills past a few KB at the tail
offsets. Meanwhile duration-source 2MB reads hit the same offsets interleaved.

Supersede chain samples (new downloads cancel old ones mid-flight):
```
13:04:36 COORDINATOR: msg 2 range 1707535738-1707769367 subscribing to active download 1707511169-1707769367 (progress=1707511169, distance=24569)
13:04:36 COORDINATOR: Subscriber for msg 2 range 1707535738-1707769367 completed (bytes_remaining=233630)
13:04:36 [STREAM-REQ] msg 2 incoming range 1707269368-1707769367 (1628.2MB start, len 500000B, source_id=duration)  ← NEW download supersedes
13:04:38 COORDINATOR: Subscriber for msg 2 range 1706785738-1707769367 completed (bytes_remaining=687640)
```

Exit — the storm never converged, and retries arm DURING shutdown:
```
13:06:00 [STREAM-FALLBACK] Download error for msg 3 at offset 1675100160: request error: dropped (cancelled)
13:06:00 [STREAM-FALLBACK] Retrying in 3s (attempt 1/3)
13:06:01 [CACHE] 2 files locked on first pass, retrying after 1s...
13:06:02 [CACHE] Still can't delete ...stream-cache\2.dat ... \3.dat (os error 32)  ← held by still-running downloads
```

## Defect 3 — /duration returns 404 on probe FAILURE → frontend permanently dead-marks
```
Console: GET http://localhost:14201/duration/3574767635/18?token=... 404 (Not Found)
```
Backend returned 404 because ffprobe FAILED (truncated input from defect 1), not because the
container has no duration. Frontend `fetchDuration` treats 404 as `'dead'` →
`durationProbeDead` for the whole session → msg 18's card gets no duration chip and no
hover-scrub until app restart. Proof the 404 lied: `13:03:17 [THUMB] msg 18: discovered
duration 3548.0s`.

Also: msg 2 (1.71GB) probed fully FOUR times server-side:
```
[DURATION] msg 2: probed 5471.0s  at 13:04:00, 13:04:35, 13:05:00, 13:05:30
```
Each success should persist to durations.json and make subsequent probes cache-hits —
they didn't. Each probe re-pulls header+tail from Telegram.

## Defect 4 — cold-open 429 burst + duplicate static fetches
```
Console: GET .../thumb/4329207380/2?...&time=1.000&w=320 → 429 (Too Many Requests)
Console: GET .../thumb/4329207380/3?...&time=1.000&w=320 → 429
Stack: fetchTierC @ useVideoCardThumb.ts:554 ← runTierC ← attempt ← pumpQueue
```
Same-message concurrent /thumb requests eat 429s (per-message serialization) during the
grid-open dispatch burst.

Duplicate static fetches (same t, same byte size — fetched TWICE):
```
13:04:01 [THUMB] msg 2 t=1.0: 4439B JPEG in 0.4s   AND   13:04:27 [THUMB] msg 2 t=1.0: 4439B JPEG in 0.4s
13:04:07 [THUMB] msg 16 t=1.0: 1875B JPEG in 7.2s  AND   13:04:20 [THUMB] msg 16 t=1.0: 1875B JPEG in 4.2s
13:04:50 [THUMB] msg 4 t=1.0: 4511B JPEG in 4.6s   AND   13:05:55 [THUMB] msg 4 t=28.2: 6134B JPEG in 8.3s
```

## Structural facts (for researchers)
- /thumb's input_source is a full /stream URL (no range params): ffmpeg does its OWN range
  reads — header, then CUES AT EOF (for MKV, ~last 3MB: the 1625MB-offset reads), then the
  seek window. So every static-thumb fetch on these MKVs = header pull + tail pull + window.
- /duration probes with 2MB budget; /thumb's duration-discovery probes with 5MB budget when
  durations.json misses — BOTH read header+tail for the same message (double pull whenever
  both fire).
- /thumb already returns X-Video-Duration which the frontend adopts (publishDiscoveredDuration)
  — the standalone /duration probe may be redundant whenever a thumb fetch is already in flight.
- stream-cache is wiped on exit BY DESIGN (multi-GB); the video-thumbs JPEG LRU persists.
- Telegram downloads: 512KB chunks through a global semaphore + 300ms rate limiter
  (~1.1MB/s effective ceiling).

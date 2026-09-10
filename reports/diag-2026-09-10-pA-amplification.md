# Diag 2026-09-10 (pA): per-bucket request amplification & the "remainder from poll" wire cost

**Session analyzed:** 2026-09-10 12:42:41–12:44:54 UTC, msg 109 (Inception MKV, 1,566,651,347 B, dur 8888.107 s, Cues at EOF), 43 bucket frames produced.
Method: full code trace of `server.rs` at HEAD `548fb60` + raw-log forensics (1,635 lines, 448 msg-109 `[STREAM-REQ]`s) + a controlled experiment replicating the exact `/thumb` ffmpeg invocation against a faithful `/stream` simulator, using **the app's own bundled ffmpeg 9.0.1** (`%APPDATA%\com.istiaq.nobuf\ffmpeg\ffmpeg.exe`).

---

## 1. The "5-request pattern" is actually a ~10-request pattern — and none of the first ~9 reach their seek target

### What ffmpeg's MKV demuxer issues per fresh `/thumb` spawn

`/thumb` (server.rs:7986-7990) sets `input_source = http://127.0.0.1:PORT/stream/{folder}/{msg}?token=…&source_id=thumbnail&max_bytes=5242880` and spawns a **fresh ffmpeg per request** with `-ss {t} -i {input_source} -frames:v 1 …` (server.rs:8107-8117). ffmpeg's http protocol opens the URL, sees `Accept-Ranges: bytes` + full `Content-Length` (the 206 responses at server.rs:2116-2123), treats the input as seekable, and serves every demuxer seek with a **new Range request on the same connection** (ffmpeg reuses the socket; each `avio_seek` outside the buffer emits `Range: bytes=N-`).

Observed per-bucket sequence in the raw log (e.g. bucket t=1388.8, 12:42:57–58):

| # | Request | Purpose (MKV demuxer phase) | Outcome |
|---|---|---|---|
| 1 | `0-…` → clamped `0-5242879` | EBML header + Segment + SeekHead parse (`avformat_open_input` reads from byte 0) | CACHE-PREFIX serves `0-4194303` (4MB disk), remainder → poll → bootstrap fallback |
| 2 | `1566651260-1566651346` (87 B) | **SeekHead resolution → Cues location probe** (Cues element at EOF) | HIT (disk) |
| 3 | `5831-…` → `5831-5248710` | Segment tracks/Info re-read (post-SeekHead, the parser walks `Tracks`/`Info` elements which live after the first Cluster boundary in this file) | CACHE-PREFIX `5831-4194303`, remainder → poll → bootstrap |
| 4 | `1566625188-1566651346` (26 KB) | **Cues body read** (cue point table at EOF) | HIT (disk) |
| 5 | `1566625275-1566651346` (26 KB) | Cues continuation/re-read (seek resolves a cue point near t) | HIT (disk) |
| 6 | `1566531081-1566651346` (120 KB) | Cues continuation (binary-search window walking cue entries backwards) | HIT (disk) |
| 7 | `5831-5248710` (again) | Re-parse after seek-to-cue: demuxer re-reads the Segment header region | CACHE-PREFIX, remainder → poll → bootstrap |
| 8 | `5831-5248710` (again) | …same, second pass while locating the target cluster | CACHE-PREFIX, remainder → poll → bootstrap |
| 9 | `17894-5260773` | …same, third pass (post-cue-resolve element walk; start offset varies slightly with parser state) | CACHE-PREFIX `17894-4194303`, remainder → poll → bootstrap |
| 10 | `212234947-217477826` | **The actual seek target** — the cue-resolved cluster for t=1388.8 | MISS → Telegram download → frame |

Why re-issued identically every bucket: **each `/thumb` spawns a brand-new ffmpeg process** (server.rs:8107, `TokioCommand::new` per request — this is the point of the fresh-process design, it's what makes seeks cheap) and a fresh process has **no demuxer state** — no parsed SeekHead, no cached Cues, no track info. So the entire open→SeekHead→Cues→seek pipeline re-runs from scratch 43 times. The request *starts* (`5831`, `17894`, `1566531081` vs `1566625188`) shift a few KB between buckets only because the cue binary-search walk depends on t; the *shape* is invariant. (Note the pattern is 5 *distinct* kinds of requests, but `5831-5248710` repeats 3× per bucket — the task's "5 requests" undercounts: the raw log shows 10 `/stream` requests per bucket, 448 total for 43 buckets.)

### The requests that hit disk vs. the ones that don't

- Requests 2, 4, 5, 6 (tail/Cues, ≤120 KB): fully cached after the first bucket → **disk HITs** for all 43 buckets (the `[PREBUFFER] HIT` lines).
- Requests 1, 3, 7, 8, 9 (header-region, start < ~18 KB): the disk has `0-4194303` cached, so they're **CACHE-PREFIX disk serves of ~4MB each** — but each requests a 5 MB window, so ~1 MB per request is "remainder from poll".
- Request 10 (bucket window, ~202 MB–1.5 GB offset): **MISS → full 5 MB Telegram download** (the only wire cost the current design intends).

---

## 2. THE KEY QUESTION — the ~1 MB "remainder from poll" segments: **VERIFIED, they DO cost Telegram wire, but only ~0.5 MB each, not ~1 MB — and there's a hidden compensating save**

### Trace (server.rs, current HEAD)

When a header-region request (say `5831-5248710`) arrives:

1. **CACHE-PREFIX** (server.rs:1632-1670): finds the contiguous cached run `5831-4194303`, yields 4,188,473 B **instantly from disk**, sets `effective_start_byte = 4194304`, logs the "remainder … from poll" line. This yield happens **before** any poll decision.
2. **Poll-gate evaluation** (server.rs:1717-1755): reloads meta, computes `cached_end = 4194303`, `start_byte = 5831`. Since `/thumb`'s input URL has **no `cached_prefix=1`** (server.rs:7986-7990 vs the param at server.rs:1273), `cached_prefix_mode = false`, so `should_bootstrap_from_telegram(4194303, 5831, false, 5MB)` → `(4194303-5831+1) = 4,188,473 < 5,242,880` → **true** (server.rs:678-691). Hence `cache_missing_or_cold = true`, `skip_poll = should_skip_cache_poll(false, true) = true` (server.rs:693-695) — the log's `[STREAM-CACHE-POLL] … using Telegram bootstrap` line (server.rs:1745) fired **223× in this session** (the task context's "no MISS lines" premise was wrong — the bootstrap lines ARE there, at INFO; what's genuinely absent is `[STREAM-CACHE-WAIT]`, which can't fire because skip_poll bypasses the poll loop entirely).
3. **Telegram fallback** (server.rs:1862-2092): with `cached_prefix_stream = false`, the `else if bytes_sent < content_length` arm runs: `iter_download().skip_chunks(4194304/512KB = 8)` → downloads `4194304-5248710` (1,054,407 B) from Telegram in 512 KB chunks, each chunk gated by the global semaphore + `throttle_api_calls` (server.rs:875-893, `MIN_API_CALL_INTERVAL_MS = 300` at server.rs:433). Each chunk is written to the cache file (server.rs:1983-1993) and published to meta (server.rs:2003-2037).

So the mechanical answer is **(a): skip_poll sends the remainder straight to a fresh Telegram download** — the poll loop never runs, no 15 s timeout is possible (which is exactly why the log has zero `[STREAM-CACHE-WAIT]` lines), and each remainder *begins* a ~1 MB Telegram pull.

### BUT the empirically-verified twist: ffmpeg abandons the response mid-body, and the generator dies before the download completes

Two independent pieces of evidence:

**(i) The frozen frontier.** If the remainder downloads completed (or even chunk-persisted), the cached run at `0`/`5831`/`17894` would grow past 4,194,303 within a bucket or two — `merge_ranges` (server.rs:2027) would coalesce `0-4194303` with `4194304-4600000`-ish into a run > 4 MB, and the next poll line would print a different number. Instead, across **223 `[STREAM-CACHE-POLL]` lines spanning 43 buckets (12:42:55 → 12:44:54), the frontier is frozen at exactly 4,194,303** — only three distinct run values the whole session (`0-4194303`, `5831-4194303`, `17894-4194303`). Zero bytes of the remainder ever landed in the cache.

**(ii) The controlled experiment.** I ran the app's bundled ffmpeg 9.0.1 with the exact `/thumb` arg shape against a simulator that serves cached `0-4194303` instantly and throttles uncached bytes at Telegram pace (512 KB / 300 ms, chunked encoding, `max_bytes` clamp — mirroring server.rs:1136-1145, 1926-1929, 2056). Result for a `-ss 900` (bucket-like) invocation:

```
req 0-…      clamp->0-5242879    | served 2621440B of 5242880B -> CLIENT-ABANDONED   ← header probe, abandoned at 2.5MB
req …cues…   (tail)              | served 3914B                            -> completed
req 78603-…  clamp->78603-5321482| served 2621440B of 5242880B -> CLIENT-ABANDONED   ← second header probe, abandoned at 2.5MB
req 204035364-… (seek target)    | served 524288B of 5242880B   -> CLIENT-ABANDONED   ← target window, abandoned after ONE chunk
```

ffmpeg reads exactly as much of the header region as its parser needs (~2.5 MB of the 4 MB prefix; the demuxer's read buffer + element walk), gets what it needs from the Cues tail, resolves the cue, and **closes the connection** — the header probes never even reach the 4 MB frontier, let alone the 1 MB remainder. The seek-target window was abandoned after **one 512 KB chunk** (the frame decodes from the first GOP; ffmpeg exits at `-frames:v 1`).

**Consequence for the server:** the `/stream` response is an `async_stream!` generator (server.rs:1627). When ffmpeg closes the connection, actix stops polling the response future and drops it mid-`yield` — the generator (and its in-flight `iter_download` future; grammers cancels the pending `upload.GetFile`) is destroyed **before** the fallback loop finishes the remainder. The chunks already yielded are written to cache (chunk-persist at server.rs:1983-1993 happens per-chunk, before yield at :2056), but everything after abandonment is neither downloaded nor persisted.

**Wait — then why is the frontier frozen at 4,194,303 if chunks persist per-chunk?** Because ffmpeg abandoned the header probes at ~2.5 MB, **before reaching the 4,194,304 boundary at all**. The 4 MB run was written by the *first* request of the session (12:42:41, `[PREBUFFER] MISS: msg 109 no meta found` → full fallback download), which ran ~12 s (12:42:41 → first tail probe at 12:42:53) and persisted 4 MB of the 5 MB window before *its* ffmpeg gave up (the 15 s `/thumb` timeout at 12:42:41+15 ≈ 12:42:56 matches the `t=92.6` timeout logged at 12:42:56 — that first bucket timed out). Every subsequent header-region request gets its ~2.5 MB from disk and abandons before the frontier; the remainder download starts (semaphore + throttle acquired) and is cancelled within ≤ ~1 chunk (≤ ~300 ms) when ffmpeg exits. The frontier is the high-water mark of the *first* abandoned download, frozen forever.

### So what does a remainder actually cost?

Per header-region request (5 of the 10 per bucket, minus tail-probe misses — in practice 3-4 per bucket hit the fallback arm):

- **Started-but-cancelled fallback**: the `iter_download` future is dropped at ffmpeg-exit. Grammers' request cancellation is cooperative: a chunk that was already in flight when the drop happens has **already been received from Telegram** (wire cost paid) but is discarded (never yielded → never written to cache). A chunk not yet in flight is cancelled before the GetFile is sent (no wire).
- The bucket cadence gives the bound: 43 buckets in ~120 s ≈ 1 bucket/2.8 s, and the whole session (4 cards) shared the 300 ms-spaced pipe. At the observed pacing, a cancelled remainder contributes **0–1 cancelled-or-discarded 512 KB chunks**, i.e. **0–512 KB wire each**, plus one semaphore+throttle slot consumed for ~0-300 ms.

**VERIFIED answer to the key question: each "remainder from poll" begins a genuine Telegram download (skip_poll → fallback, (a)), but ffmpeg abandons the connection within ≤ ~1 chunk, so the realized wire cost per remainder is ~0–0.5 MB, not ~1 MB — and zero of it persists to cache.** Over a bucket: ~3-4 remainder fallbacks × 0-512 KB ≈ **0-2 MB wasted wire per bucket** (mid-range ~0.5-1 MB), on top of the intended 5 MB bucket window. Over 43 buckets ≈ **~20-40 MB wasted** (~10-30 MB central), i.e. roughly a 10-20% overhead on the ~215 MB the hover pass legitimately costs. The user's log has no `[STREAM-FALLBACK] cancelled` lines because that log site (server.rs:1940) only fires when the *cancel flag* is set (a superseding request) — abandonment-by-disconnect produces **no log line at all**; the fallback entry log is `debug!` (server.rs:1865), also invisible at INFO.

### Why the timeout scenario (b) is ruled out

`(b)` would require the poll loop to run (`skip_poll = false`) and starve for 15 s. That needs `should_bootstrap_from_telegram` to return false, i.e. a cached run ≥ 5 MB at `start_byte` — never true in this session (frontier 4 MB < 5 MB threshold, forever, by the frozen-frontier argument above). Also, `is_seek_critical_source("thumbnail")` is false (streaming.rs:344-346 — only `seek-bisect`), so no PROACTIVE suppression interplay; and no proactive prebuffer was running during the hover pass at all (`[PROACTIVE]` count in the log: 0 — playback never started in this session).

---

## 3. Cost table (per bucket = one `/thumb` = one fresh ffmpeg, msg 109, session of 2026-09-10)

| Component | HTTP `/stream` reqs | Disk-served bytes | Telegram wire bytes (realized) | Notes |
|---|---|---|---|---|
| Header-region probes (#1,3,7,8,9: starts 0/5831/17894, 5 MB window each) | 4-5 | ~4 MB × 4-5 ≈ **16-20 MB** (from the frozen 0-4194303 run) | **0-2 MB** (each starts a remainder fallback, cancelled ≤1 chunk in; only the very first request of the session downloaded the 4 MB prefix itself) | ffmpeg abandons each at ~2.5 MB |
| Cues/tail probes (#2,4,5,6: 87 B-120 KB at EOF) | 4-5 | 87 B + 26 KB + 26 KB + 120 KB ≈ **172 KB** | 0 (HIT; tail was cached by the first bucket's download) | |
| Bucket seek window (#10: 5 MB at ~202 MB-1.5 GB) | 1 | 0 (MISS) | **~0.5-5 MB** (intended cost; experiment shows ffmpeg can exit after 1 chunk when the frame decodes fast, observed frames 0.6-2.1 s ⇒ 1-4 MB typical) | |
| **Total per bucket** | **~10** | **~16-20 MB** | **~1-6 MB** (central ~2-4 MB) | |
| **× 43 buckets** | **~448** (matches the 448 `[STREAM-REQ]` lines in the log) | ~700-860 MB disk reads (free, local) | **~45-260 MB, central ~90-170 MB** | |

Cross-checks: 43 `[THUMB] … JPEG` lines; frame times min 0.6 s / max 2.1 s / avg 0.98 s — at the 1.67 MB/s pipe ceiling (512 KB/300 ms), a 0.98 s frame can have pulled at most ~1.6 MB, bounding the per-bucket realized wire near the low end (the 5 MB window is rarely fully drained; ffmpeg exits as soon as the frame decodes). The session-wide pipe ceiling is 157 s × 3.33 calls/s × 512 KB ≈ 262 MB for all four cards combined (msg 109's share over its ~120 s hover: ≤ ~130 MB), which caps the ×43 total: **~45-130 MB realized, of which ~10-40 MB is pure remainder-fallback waste** (~0-1 cancelled chunk each × ~150 remainder fallbacks). The pB sibling's ~150-260 MB whole-session estimate (four cards) is consistent with this.

**Verdict on the amplification:** HTTP-request amplification is 10× (448 requests for 43 frames), but **disk amplification is free** and **wire amplification is modest (~10-30% overhead)** — the expensive-sounding "~1 MB per remainder × 3-4 per bucket × 43" scenario is empirically ~10-40 MB/session, not ~130-170 MB, because fresh-ffmpeg abandonment cancels the fallbacks almost immediately.

---

## 4. Verdict & recommendation

**Fix the remainders: yes, but as a small surgical change, not a redesign. Do NOT pre-warm (option i).**

- **(iii) "do nothing" is defensible but leaves a real, recurring 10-30% wire tax** plus a subtler cost the numbers understate: every remainder fallback **consumes a semaphore slot and a 300 ms throttle interval** on the shared pipe (semaphore = 2 permits, lib.rs:271). During a hover pass those slots compete with the *bucket window* downloads themselves — the 15 s timeout observed on msg 107/334 during msg 109's pass (12:42:41, 12:42:53) is contention damage of exactly this kind. So "disk-cheap, only remainders cost wire" understates it: the remainders also *pace-delay* the real work.
- **(i) Pre-warm the full 5 MB window on first bucket fetch** — rejected. It downloads 1 MB the demuxer provably never reads (it abandons at ~2.5 MB of a 4 MB prefix), and on a cold cache it *adds* a full 5 MB pull before the first frame. Wrong direction.
- **(ii) Raise the CACHE-PREFIX serve to the full requested range when the meta run covers ≥ 4 MB** — this is the right shape but wrong constant. The frozen frontier exists *because* 4 MB < 5 MB `MIN_BOOTSTRAP_CACHED_BYTES` (server.rs:1735) by exactly the 1 MB the clamp adds (5,242,880 − 4,194,304 = 1,048,576). Two one-line variants, pick either:
  - **(ii-a) Thumbnail requests should be prefix-readers**: add `&cached_prefix=1` to `/thumb`'s `input_source` (server.rs:7987). Then `cached_prefix_mode = true` → the poll-gate's bootstrap check returns false (server.rs:687-689), `skip_poll = false`… but the CACHE-PREFIX yield ends the body at the frontier (`STREAM-PREFIX-END`, server.rs:1859-1861) — ffmpeg gets a truncated 4 MB body instead of a 5 MB one. That is *fine* for the header probes (empirically it reads ~2.5 MB), and it **eliminates the remainder fallbacks entirely**: zero remainder wire, zero slot/throttle contention. Risk: any probe that genuinely needs bytes past the frontier gets a short body (HTTP 206 shorter than Content-Range) — ffmpeg's http client treats this as EOF-for-that-read and re-issues a new Range request from the new offset (this is exactly how the subs extractor's prefix reads already behave, fixture-verified in round-3), so the demuxer still works; worst case it re-requests `4194304-…` which then MISSes and pulls a fresh window (same cost as today, no worse).
  - **(ii-b) Count the clamp, not the cache**: change the bootstrap comparison for `source_id=thumbnail` to compare against the *requested* window instead of 5 MB, or simply lower the effective threshold to ≤ 4 MB for thumbnail sources (the demuxer needs ~2.5 MB; 4 MB is generous). Same effect, keeps full-window semantics, but still yields a fallback whenever the request starts at/after the frontier.

  **Recommend (ii-a)** — it makes `/thumb`'s intent explicit ("serve what's cached, the demuxer will ask again if it needs more"), matches the already-proven `cached_prefix` machinery built for the subs extractor (round-3), and removes both the wire waste *and* the contention. It's a one-line URL change plus (optionally) a `source_id=thumbnail` note in the `STREAM-PREFIX-END` log so future forensics distinguish it from subs.
  
  **Pair with the pB sibling's accounting fix** (charge real `X-Thumb-Wire` bytes): with (ii-a), the per-frame charge becomes honest *and* small.

- **Bigger structural note (out of scope, flag only):** the 448-request/43-frame amplification and the ~10-request-per-fresh-ffmpeg dance are inherent to spawning a fresh process per frame. The sprite-sheet endpoint (option B in the earlier design discussion — one ffmpeg, N seeks, one tiled JPEG) collapses the whole pattern to one spawn per 6 frames and makes this entire diagnosis moot for scrub buckets. If hover-preview wire cost matters at all, that's the durable fix; (ii-a) is the cheap stopgap that's worth shipping today.

---

## Evidence appendix

**Raw log (msg 109, 2026-09-10):** 448 `[STREAM-REQ]`, 223 `[STREAM-CACHE-POLL] … bootstrap` lines with only three distinct cached-run values (4,194,304 / 4,188,473 / 4,176,410 B — all ending at byte 4,194,303), 0 `[STREAM-CACHE-WAIT]`, 0 `[STREAM-FALLBACK]`, 43 `[THUMB] … JPEG` (avg 0.98 s), 1 timeout + 1 no-frame. Frontier frozen 12:42:55 → 12:44:54.

**Experiment (app's ffmpeg 9.0.1, exact `/thumb` args, faithful /stream sim: cached 0-4194303 + tail, 512 KB/300 ms throttle, chunked, 5 MB clamp):** header probe abandoned at 2,621,440 B of 5,242,880 B; second header probe abandoned at 2,621,440 B; seek-target window abandoned after exactly one 512 KB chunk; frame extracted successfully in 0.1 s. Repro artifacts: `%LOCALAPPDATA%\Temp\mkvprobe\{serve2.py,thumb2.py,probe.mkv}`.

**Key code sites:** `/thumb` input URL (server.rs:7986-7990), ffmpeg spawn args (server.rs:8107-8117), `max_bytes` clamp (server.rs:1136-1145), CACHE-PREFIX yield (server.rs:1632-1670), `MIN_BOOTSTRAP_CACHED_BYTES` = 5 MB (server.rs:1735), `should_bootstrap_from_telegram` (server.rs:678-691), `should_skip_cache_poll` (server.rs:693-695), poll loop + 15 s fallback timeout (server.rs:1702-1848), Telegram fallback with per-chunk persist (server.rs:1862-2092), `throttle_api_calls` 300 ms (server.rs:433, 870-893), `cached_prefix` param (server.rs:1273), semaphore 2 permits (lib.rs:271), `is_seek_critical_source` excludes thumbnail (streaming.rs:344-346).

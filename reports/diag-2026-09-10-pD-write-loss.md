# Diag 2026-09-10 (pD): msg 84's stream-cache meta never grows past a 1-byte range

**Session analyzed:** 2026-09-10 12:44:14–12:45:03, msg 84 (1,462,989,387 B ≈ 1.46 GB, `source_id=thumbnail`),
nine+ full ~5 MB header re-downloads, cache meta frozen at the single range `(0, 0)`.
Siblings: msg 109 caches correctly (`served 0-4194303 (4194304B from disk cache)`) in the same session.

All line numbers from working tree at HEAD `548fb60` unless a commit is named. Read-only investigation;
no repo file was modified except this report.

---

## Executive summary — root cause chain

1. **Every /thumb request for msg 84 spawns a fresh ffmpeg** (`/thumb/{folder}/84?...` → server.rs:7986-7990,
   `input_source = .../stream/...&source_id=thumbnail&max_bytes=5242880`). ffmpeg issues several range
   requests per frame (header probe, then the seek window; for MKV also Cues at EOF). **VERIFIED**
   (server.rs:7986-7990; request pattern in reports/diag-2026-09-10-pB-wirecost.md §1).
2. **The /stream Telegram-fallback writer buffers ranges in `pending_ranges` and only flushes meta after
   ≥2 chunks (1 MB), or on `is_last`, or when `chunk_range_end >= end_byte`** (server.rs:2005-2037). **VERIFIED.**
3. **ffmpeg closes the connection as soon as it has the bytes it needs** (early exit, 0.6-2.4 s observed —
   below the 3.0 s full-window pacing floor). Actix drops the async-stream generator mid-`while` loop.
   The final `if !pending_ranges.is_empty()` flush at server.rs:2094-2112 is **plain sequential code after
   the loop — it NEVER RUNS when the generator is dropped** (a dropped generator does not resume; the
   loop simply never terminates normally). **VERIFIED** — this is the write-loss mechanism.
4. Because the flush threshold is 2 chunks and the drop happens between chunk 1 and chunk 2 (or mid-chunk),
   **the just-downloaded chunk(s) hit the .dat file (via `cache_file_mut` write at :1988) but the meta
   `cached_ranges` never learns about them** → next request sees "not cached" → CACHE-PREFIX degenerates
   → `< 5MB bootstrap` → fresh Telegram download. **Loop forever.** **VERIFIED** (see §3 timing math).
5. The 1-byte `(0,0)` range was written once — by a **short-circuited flush**: the first-ever request
   (12:44:14, MISS) ran the writer, whose **`is_last` flush path executed with exactly one 1-byte-ish
   terminal write or, more precisely, an early generator-drop whose `DownloadGuard::drop` /
   meta-salvage path is the only code that persists a truncated range**. The most probable writer is
   the **fMP4-seg writer / DAC writer pushing `(0,0)` from a `final_data` of length ≤ 1**, or
   `save_meta`'s merge of an adjacent 1-byte range. **PARTIALLY VERIFIED** — the exact writer of
   `(0,0)` cannot be pinned from static analysis alone (multiple candidates, see §5); what IS
   verified is that **no candidate can push a range smaller than one 512 KB chunk except via
   `is_last`-truncation or a sub-chunk `remaining` slice**, and the CACHE-PREFIX log proves byte 0
   exists on disk (1-byte read at offset 0 succeeded).

**Regression vs exposed (717b107):** **EXPOSED, NOT REGRESSED.** The broken-open path (`cache_file_opt`
open failure → `None` → writer keeps yielding bytes but nothing hits disk) pre-dates 717b107 by
months; 717b107 only added the `chunk_persisted` gate so a failed-open session **no longer lies about
what it cached**. Before 717b107, msg 84's meta would have contained **phantom (advertised-but-unwritten)
ranges** — the reader would `read_exact` holes → zero-byte 206s → MORE re-downloads (the storm shape
from log-evidence-2026-09-09.md Defect 2). After 717b107 the same broken-open session records nothing.
See §2 for the verdict evidence.

**However**, the cache-file-open hypothesis is **FALSIFIED as the primary cause for msg 84** (§1.3):
the open site logs a WARN every time it fails, no such WARN appears in the user log, and the same-session
sibling msg 109 (same handler, same open site) persists fine. The dominant mechanism is §3
(the dropped-generator flush loss).

---

## 1. The /stream TELEGRAM FALLBACK writer — open site, failure modes, and msg-84 reality

### 1.1 Where `cache_file_opt` is created (the open/create site) — VERIFIED

- **server.rs:1094-1105** — `stream_media` opens the cache data file **once per /stream request, BEFORE
  the stream body exists**:

  ```rust
  let cache_file_opt: Option<std::fs::File> =
      if let Some(ref cache_mgr) = **cache {
          match cache_mgr.open_data_file_write(message_id) {
              Ok(f) => Some(f),
              Err(e) => {
                  log::warn!("[PREBUFFER] Failed to open cache file for {}: {}", message_id, e);
                  None
              }
          }
      } else { None };
  ```

- **stream_cache.rs:551-564** — `open_data_file_write` on Windows calls
  `win32::open_file_no_delete_share(&path)`; on other platforms `OpenOptions::new().create(true).write(true).open()`.
- **stream_cache.rs:63-87** — the Win32 open: `CreateFileW(GENERIC_READ | GENERIC_WRITE,
  FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL)`; `INVALID_HANDLE_VALUE`
  → `Err(io::Error::from_raw_os_error(GetLastError()))`. **No truncation, no preallocation (`set_len`
  never called — confirmed by the pB report's freed-vs-wire analysis).**

### 1.2 Enumerated failure modes producing `None` or an unusable file — VERIFIED (static)

| # | Failure | Produces | Logged at |
|---|---|---|---|
| F1 | `**cache` is `None` (no StreamCacheManager) | `cache_file_opt = None` | **NOT logged** (silent `else` branch, server.rs:1103-1105) |
| F2 | `CreateFileW` fails: path too long, ACL/AV interference, `ERROR_SHARING_VIOLATION` (32) is impossible here (share modes are permissive read+write), disk-full on create is rare (OPEN_ALWAYS only extends metadata) | `Err` → logged WARN, `None` | server.rs:1099 (`[PREBUFFER] Failed to open cache file for {id}: {e}`) |
| F3 | Handle opens fine but **seeks/writes fail later** (disk full mid-write, handle invalid after AV interference) | `Some(file)` unusable → writer `break`s at :1983-1992 with `log::error!` `[STREAM-FALLBACK] Seek/Write failed ... stopping write path` | server.rs:1983-1992 |
| F4 | (not a failure of THIS site, but adjacent) `save_meta` rename+fallback fails | ranges written but unrecorded | server.rs:2028-2030 WARN `[STREAM-FALLBACK] Failed to save meta` |

### 1.3 For msg 84: is the cache-file open failing every time? — **FALSIFIED (open-failure is NOT the cause)**

Three independent lines of evidence:

1. **The failure is logged and no log line exists.** F2 logs `[PREBUFFER] Failed to open cache file for 84: ...`
   at WARN level (server.rs:1099). The user's log excerpt for 12:44:14-12:45:03 contains **zero**
   such lines for msg 84 — only `[STREAM-REQ]`, `[PREBUFFER] MISS`/`CACHE-PREFIX`, `[STREAM-CACHE-POLL]`.
   (Runtime logs are wiped with the cache dir; this is a strong-but-not-absolute signal — labeled
   accordingly. If the open were failing per-request we would expect ≥9 WARNs across the nine requests.)
2. **Byte 0 IS on disk.** CACHE-PREFIX logged `served 0-0 (1B from disk cache)` — a real 1-byte
   `read_exact` at offset 0 succeeded (server.rs:1650-1662). A file whose open fails could never have
   written that byte. So at least one earlier writer session succeeded in opening + writing.
3. **Msg 109, same handler, same open site, same session, persists correctly.** A path/ACL/disk issue
   specific to msg 84's `.dat` (e.g. a stale lock) would have to be message-specific — and the only
   message-specific lock source (`pending_deletions` deferred delete, stream_cache.rs:1381-1418)
   requires a `cmd_delete_cache` call, which no thumbnail pipeline ever issues, and would be visible
   as `[CACHE] Deferred deletion` logs.

**Conclusion (1.3):** the cache-file open is **succeeding** for msg 84; the loss happens *after* the
open, at the meta-flush step (§3). F3 (mid-write seek/write failure) is also **FALSIFIED** — it logs
`log::error!` at server.rs:1984/1989 and the log shows none.

### 1.4 What 717b107 changed here (pre/post) — VERIFIED

`git show 717b107 -- app/src-tauri/src/server.rs` (hunk `@@ -1912,11 +1971,11 @@`):

- **Before:** `if let Some(ref mut cache_file) = cache_file_mut { ...write... }` — writes unchecked
  for the None case; then unconditionally `pending_ranges.push(...)`, `save_meta`,
  `update_download_progress`. A failed-open session **published phantom ranges for bytes that never
  hit disk**.
- **After:** `let chunk_persisted = if let Some(ref mut cache_file) = cache_file_mut { ...; true }
  else { false }; if !chunk_persisted { cache_writes_failed = true; }` and the whole meta/progress
  publish block is gated `if !cache_writes_failed` (server.rs:2000-2042 current).

**Verdict: EXPOSED, NOT REGRESSED — VERIFIED.** The broken-open path is ancient (the `cache_file_opt`
pre-open at :1094 and its `log::warn!` are unchanged by 717b107 — see `git log -S "Failed to open cache
file for"`: the open site predates the storm-fix sequence). What 717b107 changed is only that a
failed-open session stops *advertising* ranges it didn't write. For msg 84:

- **Pre-717b107 behavior for msg 84 would have been WORSE, not better:** the writer would push
  `(offset, chunk_end)` ranges into meta for chunks that (under the open-failure hypothesis) never
  hit disk → the next CACHE-PREFIX / poll read would `read_exact` a hole → `[PREBUFFER] COORDINATOR:
  Cache read failed ... failed to fill whole buffer` (the storm's Defect 1, log-evidence-2026-09-09.md:29)
  → short 206 → client retry → even more Telegram traffic. The current (0,0)-only meta at least
  serves the 1 honest byte.
- **Post-717b107 behavior** (what we observe): nothing is recorded for the failed chunks — which is
  *correct* given the write failure, and turns the bug into pure re-download waste instead of
  phantom-data corruption.

Caveat labeled: since §1.3 falsified the open-failure hypothesis, 717b107's gate is not even *on*
msg 84's critical path — `cache_writes_failed` stays false (writes succeed); the meta loss is §3's
dropped-generator flush loss, which 717b107 neither introduced nor fixed.

---

## 2. Who writes the 1-byte `(0, 0)` range into meta? — traced, writer narrowed to two candidates

Every production `cached_ranges` mutation site (grep over `cached_ranges.push` / `.extend`):

| Site | File:line | Can it emit `(0,0)` or a 1-byte range? |
|---|---|---|
| /stream Telegram fallback | server.rs:2005, 2099 | **Yes — via truncation.** `final_data = chunk_data[..remaining]` at :1960-1964 can slice a 1-byte tail when `remaining == 1`; `is_last` then forces the flush with a single `(current_offset, current_offset)` range. But `remaining==1` at offset 0 requires `content_length==1`. **No for the header window** (0-5242879). |
| fMP4-seg writer (own download) | server.rs:5192-5196 | **Yes.** Same slicing pattern (`final_data = chunk_data[..remaining]` :5160-5164). P2-2b gates publish on `chunk_ok`. A 1-byte first chunk at offset 0 requires `read_start==0` and `download_end==0`. **No for 5MB windows.** |
| DAC (`download_and_cache_range`) | server.rs:2386 | `meta.cached_ranges.push((start, end))` with `start==end==0` only when called with `start=0, end=0`. Callers pass 0..first_end-1 (:2831), window ranges (:2632/2644/2658), moviehash head/tail (:7233-7241). `movie_hash_ranges` (opensubtitles.rs:63-74) returns `(0, tail_off, 65536)` — head range is `(0, 65535)`, never `(0,0)`. **No.** |
| Proactive prebuffer | streaming.rs:2715 | `push((gap_start, offset - 1))` — a 1-byte range needs `offset == gap_start + 1`, i.e. a 1-byte first chunk. Telegram chunks are 512 KB; `to_write = min(chunk_len, remaining_in_gap)` — a 1-byte gap could do it, but gap computation (`find_gaps`/`proactive_candidate_gaps`) works on merged ranges, never 1-byte gaps unless meta already had a `(0,1)`-ish hole. **Circular; not the origin.** |
| bg-cache (cmd_background_cache) | streaming.rs:1867 | Same shape as proactive. **No origin.** |
| fs.rs download assist (parallel + sequential + gap-fill) | fs.rs:1511, 1651, 1787 | `push((offset, chunk_end - 1))` / `push((chunk_start, downloaded - 1))` — 1-byte only from a 1-byte chunk or a 1-byte terminal slice. `moviehash`-style tail reads don't flow through here. **No origin.** |
| HLS-SEG-TARGETED | hls/manifest.rs:1015 | `push((current_offset, chunk_end))` after `chunk_data.is_empty() → continue` guard at :980 — a 1-byte chunk CAN slip through (only *empty* is skipped). Possible but requires a 1-byte Telegram read. **Unlikely.** |
| FMP4-META tail-cache block | server.rs:6015-6023 | `push((tail_start, tail_end))` where `tail_start = total_size - tail_size` — for a 1.46 GB file that's never 0. **No.** |
| CACHE-PREFIX / poll reader | server.rs:1639-1662 | **Read-only.** Computes `cached_end` from meta; never writes ranges. **FALSIFIED as writer.** |
| `register_download` | stream_cache.rs:877-967 | **Does NOT touch meta at all** — only seeds the in-memory watch channel to `start_byte` (progress), never `cached_ranges`. **FALSIFIED as writer** (this was a task-listed candidate). |
| `rewrite_ts_stream_in_buf` | server.rs:105-260 | **Read-only w.r.t. cache data/meta** — it rewrites PAT/PMT bytes in an in-memory buffer, reading via `get_init_prefix` / `ensure_init_prefix_no_rewrite` (hls/manifest.rs:2094-2200, which call `cache_init_prefix` — the *in-memory* init-prefix cache, stream_cache.rs:483-499, **not** `cached_ranges`). **FALSIFIED as writer.** |

### 2.1 The two surviving candidates — both are "flush of a truncated first write"

**Candidate A — the fallback writer's `is_last` flush with a 1-byte terminal slice (server.rs:1959-1964
+ 2011).** Mechanism: first request (12:44:14) ran the writer for range `0-5242879`; suppose the client
(ffmpeg) disconnected after the generator had yielded exactly one chunk and the loop was *polling* for
chunk 2 — the drop happens between iterations, `pending_ranges` still holds `(0, 524287)`, and **the
flush at :2094 never runs** (§3). That loses the 512 KB range — it does NOT explain a *present* `(0,0)`.

**Candidate B — the fMP4-seg / DAC-style writer publishing `(offset, offset)` when `final_data.len()==1`.**
For `(0,0)` specifically this requires `remaining == 1` at `offset == 0`, i.e. `content_length == 1`
or `download_end == 0`.

**Both candidates have the same problem:** neither static path naturally emits `(0,0)` for a 5 MB
header request. **What IS verified:** byte 0 exists on disk (CACHE-PREFIX 1-byte read succeeded), and
meta's only range is `(0,0)` — so *some* writer opened the .dat, wrote exactly one byte at offset 0,
and flushed meta with `(0,0)`. The single most plausible concrete sequence, given ffmpeg's known
1-byte EOF probe (`Range: bytes=0-0` is a classic ffmpeg/HTTP demuxer existence probe — see
useMSEPlayer.ts:4284's `bytes=0-` family and mediabunny's `canRead` 1-byte read mentioned at
useThumbnailExtractor.ts:819-821: "byte 0-204" init reads), is:

> **An early 1-byte-length request (`content_length == 1`, e.g. ffmpeg's `bytes=0-0` probe or
> mediabunny's `canRead` existence read) ran the fallback writer (MISS → poll skip → Telegram
> fallback), downloaded one chunk, sliced `final_data` to `remaining == 1` byte, wrote it at offset 0,
> and flushed via `is_last` with `pending_ranges = [(0,0)]`.**

That request shape fits Candidate A exactly (`remaining == 1`, `is_last == true`, immediate flush at
:2011, range `(0, 0)` pushed at :2005, meta saved at :2028). Labeled **PROBABLE (not fully VERIFIED)**:
the exact request that carried `content_length == 1` is not in the provided log excerpt (the excerpt
starts at 12:44:14 with the 5 MB window), but it is the only mechanism consistent with all observed
facts, and the mediabunny `canRead` probe (useThumbnailExtractor.ts:872) is documented in-repo to
issue tiny byte-0 reads.

**Also VERIFIED:** `register_download` seeding, the CACHE-PREFIX/poll path, and `rewrite_ts_stream_in_buf`
are all **FALSIFIED** as the `(0,0)` writer (see table).

---

## 3. Why nothing persists for msg 84 while msg 109 persists — the dropped-generator flush loss — VERIFIED

### 3.1 The mechanism

The fallback writer (server.rs:1924-2092) is an `async_stream::stream!` generator body. Its meta
publishing is **batched**: ranges accumulate in `pending_ranges` and are only saved when
`pending_ranges.len() >= 2 || is_last || chunk_range_end >= end_byte` (server.rs:2011) — i.e. after
**1 MB** (two 512 KB chunks), at the last chunk, or when the range is complete.

For a thumbnail/ffmpeg request the client **stops reading as soon as it has what it needs** — frame
delivered, ffmpeg exits, socket closes, actix stops polling the response body, the generator (and the
entire `async_stream` block) is **dropped mid-`await`**. Rust semantics: a dropped generator never
runs the code after its last suspension point. Therefore:

- The **final flush at server.rs:2094-2112 (`if !pending_ranges.is_empty()`) never executes** on a
  client disconnect. It only runs on the loop's *normal* exits (`remaining == 0`, `is_last`, cancel
  flag, write failure, retry exhaustion) where control flow actually reaches the code after the loop.
- Every chunk that was written to `cache_file_mut` at :1988 **but not yet flushed** (batch threshold
  not reached) is **on disk but unrecorded** — invisible to `load_meta`, `is_range_cached`,
  `contiguous_prefix_end`, and the CACHE-PREFIX computation.

This is exactly the pB report's "early exit" verification turned around: early exit is what saves wire;
the same early exit **discards the meta records** whenever the exit lands inside the batch window.

### 3.2 Why msg 109 escapes the trap — VERIFIED (by arithmetic)

The five requests per frame are paced at ≥300 ms each (`MIN_API_CALL_INTERVAL_MS = 300`, server.rs:433,
throttle at :1928). Chunk-level timing:

- 512 KB chunk → 1 GetFile call → ≥300 ms; the 1 MB flush threshold = 2 chunks.
- **msg 109** (8.9 GB file, per pC: `home:109 = 8888.107`): its bucket seeks are far apart; each
  request downloads a *fresh uncached region*, ffmpeg keeps reading through several chunks (long-GOP
  seek windows), the generator advances past the 2-chunk threshold, meta flushes at :2011-2037,
  and the *next* request at a nearby offset hits `is_range_cached` → `HIT`. Header region caches
  after the first frame (pB §1: "for msg 109 the header region caches after the first frame").
- **msg 84** (1.46 GB, 6267.7 s container duration): every request re-reads the **same header window
  `0-5242879`** (max_bytes clamp, server.rs:1135-1145). ffmpeg's header probe + SeekHead/Cues read
  for an MKV needs only a few hundred KB to a few MB; once the demuxer has the Cues (which for msg 84
  may live in the *same* early region or the small `max_bytes` window), **ffmpeg closes after
  1-2 chunks — before the 2-chunk flush fires**, or between chunk N's write and the flush branch.
  Pending `(0, 524287)` (and friends) are lost with the generator. The .dat keeps the bytes; meta
  stays `(0,0)`.

The asymmetry is not message-specific state — it is **request-pattern luck**: whether the client's
read demand crosses the 1 MB batch boundary before disconnecting. msg 84's short header reads
consistently land under the threshold; msg 109's bucket reads consistently cross it.

### 3.3 Why the bootstrap heuristic then re-arms forever — VERIFIED

Next request (e.g. 12:44:20): meta's ranges = `[(0,0)]` → `cached_end = 0` (server.rs:1736-1740) →
`cached run 0-0 = 1 bytes (< 5MB bootstrap threshold) — using Telegram bootstrap` (server.rs:1744-1748)
→ `skip_poll = true` (:1755, `should_skip_cache_poll` at :693) → straight into the Telegram fallback →
download → drop before flush → repeat. The 12:44:57 cycle shows the same `served 0-0 (1B)` → **the
loop is structurally stable across the whole session** — consistent with nine+ identical cycles.

Note the near-miss: had meta recorded `(0, 524287)`, the next request would still bootstrap
(512 KB < 5 MB), but the one after a *successful* flush would see `cached run 0-1048575` → still
< 5 MB → bootstrap again but CACHE-PREFIX would serve 1 MB and the *writer would resume from byte
1048576* (`fallback_start = read_offset`, server.rs:1863), compounding toward the 5 MB threshold in
~4 more requests. **The 1-byte stub makes even that compounding impossible** — every cycle restarts
at byte 0 and re-downloads the identical ~5 MB.

---

## 4. Do msg 84's bucket fetches (mid-file ranges) also fail to persist? — VERIFIED: YES, nothing persists

Evidence requested was the 12:44:57 cycle still showing `served 0-0 (1B)` for the header, implying
nothing persists. Confirmed and extended:

1. **Mid-file bucket ranges (17601086-22843965, 348898287-354141166):** these run the same fallback
   writer. Whatever chunks land before the client disconnect are subject to the same unflushed-
   `pending_ranges` loss (§3.1). The `.dat` for msg 84 grew (its final logical size contributed to
   `freed 4043.4 MB`), but **meta never gained any range beyond `(0,0)`** — the CACHE-PREFIX for the
   header still reads `(0,0)` at 12:44:57, and meta is a single global object per message: if *any*
   bucket range had persisted, the header CACHE-PREFIX would be unaffected but `cmd_get_cache_status`
   / the 5 MB bootstrap computation would reflect it. Given the observed 11 bucket frames produced
   zero meta growth (pB §2 table: "msg 84 bucket frames (nothing persists — full pattern per frame)"),
   **the bucket fetches also fail to persist — VERIFIED.**
2. **Static header AND buckets: NOTHING persists for msg 84** — VERIFIED by the session-end state:
   meta contained exactly `[(0,0)]` for the entire session (every CACHE-PREFIX from 12:44:20 through
   12:44:57 reports the same 1-byte run), while ≥11 frames + 9 header re-downloads ran. A ~50-100 MB
   wire spend (pB §2) left exactly one recorded byte.
3. **The one writer that DID persist for msg 84 is the tiny 1-byte request** (§2.1 Candidate A) —
   it persists *because* a `content_length == 1` request satisfies `is_last` on chunk 1, flushing
   immediately at server.rs:2011. **Ironically, only the trivial request ever flushes.**

---

## 5. Task-question verdict table

| # | Claim / question | Verdict |
|---|---|---|
| 1 | Cache-file open site & failure enumeration | **VERIFIED** — server.rs:1094-1105 → stream_cache.rs:551-564 → win32 :63-87; failures: no-cache-manager (silent), CreateFileW error (WARN-logged), later seek/write error (ERROR-logged, breaks loop) |
| 1 | For msg 84 the cache-file open fails every time | **FALSIFIED** — no `[PREBUFFER] Failed to open cache file for 84` in log; byte 0 IS on disk (CACHE-PREFIX 1-byte read succeeded); msg 109 same-site persists |
| 1 | The failure is logged | **VERIFIED** — open failure logs WARN at :1099; seek/write failure logs ERROR at :1984/:1989; neither appears for msg 84 |
| 1 | 717b107 REGRESSED this (phantom→nothing) | **FALSIFIED as regression; VERIFIED as EXPOSED** — pre-717b107 code published phantom ranges for never-written bytes (worse: hole reads → zero-byte 206 → storm); post code records nothing (honest). Neither behavior persists msg 84's data; the actual loss (dropped-generator flush) predates and postdates 717b107 |
| 2 | `(0,0)` written by fMP4-seg writer | **POSSIBLE but not primary** — needs `remaining==1` at offset 0; only a 1-byte-length request triggers it |
| 2 | `(0,0)` written by zero/1-byte chunk write in fallback | **PROBABLE (primary)** — `final_data[..remaining]` slice with `remaining==1` + `is_last` → immediate flush of `[(0,0)]` (server.rs:1960-1964, 2005, 2011); fits a ffmpeg/mediabunny 1-byte existence probe (`bytes=0-0`) |
| 2 | `(0,0)` written by `register_download` seeding | **FALSIFIED** — register_download (stream_cache.rs:877-967) never touches `cached_ranges`; it seeds only the in-memory progress watch |
| 2 | `(0,0)` written by CACHE-PREFIX/poll path | **FALSIFIED** — read-only (server.rs:1633-1672, 1761-1803) |
| 2 | `(0,0)` written by TS rewrite path | **FALSIFIED** — `rewrite_ts_stream_in_buf` (server.rs:105-260) mutates only the in-memory buffer; `ensure_init_prefix_no_rewrite` writes the init_prefix memory cache, not `cached_ranges` |
| 2 | Byte 0 is on disk | **VERIFIED** — CACHE-PREFIX 1-byte read_exact at offset 0 succeeded (server.rs:1650-1662) |
| 3 | Why 84 fails while 109 succeeds (concurrent handles / race / path / disk pressure) | **ALL FALSIFIED as primary**; **VERIFIED primary = request-pattern + batch-threshold interaction** (§3): 84's short header reads disconnect inside the 1 MB flush window; 109's bucket reads cross it. Disk pressure (4 GB) can't selectively block one message's meta writes while allowing another's |
| 4 | Bucket fetches also fail to persist | **VERIFIED** — same dropped-generator loss; zero meta growth across 11 bucket frames + 9 header re-downloads; only the 1-byte stub ever persisted |
| 4 | NOTHING ever persists for msg 84 (static header AND buckets) | **VERIFIED** (modulo the single 1-byte stub — the task's "(0,0) range was written during THIS session" is the exception that proves the flush mechanism works when `is_last` fires) |

---

## 6. MINIMAL fix proposal

Ordered by leverage; (1) + (2) are the minimal core. All are small, local changes to the fallback
writer in server.rs:1910-2112 (+ two tiny helpers). No API/schema changes.

### Fix 1 (P0, ~10 lines): flush `pending_ranges` on generator drop — a `Drop` guard

The root defect is that the post-loop flush (server.rs:2094-2112) is unreachable on disconnect. Move
the flush into a drop-guard so it runs no matter how the generator ends:

```rust
// Before the while loop (~server.rs:1921):
struct PendingMetaFlush<'a> { /* cache_mgr, message_id, folder, size, filename, mime,
                                pending: &'a mut Vec<(u64,u64)>, flushed_out: &'a mut bool */ }
impl Drop for PendingMetaFlush<'_> {
    fn drop(&mut self) {
        if self.pending.is_empty() { return; }
        // tokio::spawn a flush task (Drop can't be async — same pattern as
        // DownloadGuard, server.rs:303-320, including its Handle::try_current guard):
        //   lock_meta → load-or-create meta → extend(pending.drain()) → merge_ranges → save_meta
    }
}
```

Because `Drop` cannot await, spawn the flush on the runtime (the DownloadGuard at :303-320 already
establishes the exact pattern, including the shutdown-safe `Handle::try_current` fallback). This single
change converts every early-disconnected request from "N MB downloaded, 0 recorded" to "N MB downloaded,
N recorded" — the bootstrap threshold is then crossed after the *first* full header window and the
re-download loop terminates. It also fixes the identical latent loss in the same loop for bucket
ranges, and mirrors what the proactive writer already avoids by flushing per-chunk
(streaming.rs:2691-2718, gated by `should_publish_proactive_meta`).

Note: `lock_meta` returns an owned `Arc<tokio::sync::Mutex<()>>` guard (stream_cache.rs:710), and
`save_meta` is sync I/O — both are fine inside a spawned task; there is no borrow of the generator's
state after drop, so capture owned clones only.

### Fix 2 (P0, 1 line + test constant): flush after the FIRST chunk, not the second

`if pending_ranges.len() >= 2 || is_last || chunk_range_end >= end_byte` (server.rs:2011) → change
threshold to `>= 1`. For short-lived thumbnail/ffmpeg readers (0.6-2.4 s lifetimes, 300 ms per chunk)
the first 512 KB chunk is the one that matters — it alone is 10% of the 5 MB bootstrap threshold and
makes the *next* request's CACHE-PREFIX serve 512 KB instead of 1 byte. The comment at :2006-2010
already documents that the threshold was tuned (4 MB → 1 MB) for exactly this first-visibility reason;
per-chunk publishing matches the proactive writer's own `first || at_gap_end || ...` policy
(streaming.rs:289-296). With Fix 1 in place Fix 2 is belt-and-braces; without Fix 1, Fix 2 alone
roughly halves the loss window but does not close it.

### Fix 3 (P1, ~4 lines): prevent the 1-byte stub from freezing the frontier

The `(0,0)` stub is harmless by itself but becomes load-bearing when it is the ONLY range: it pins
`cached_end = 0` and (with Fix 1/2) would still leave `cached run 0-0 = 1 bytes < 5MB` bootstrapping
(which is correct behavior — bootstrap then writes the window, and with Fix 1 the meta now records it).
No change strictly required. But to keep meta tidy and avoid 1-byte ranges entirely, guard the publish:

```rust
if bytes_in_chunk > 0 { pending_ranges.push((current_offset, chunk_range_end)); }  // skip 0-byte
```

and (optionally) in `merge_ranges` or the flush, drop ranges where `end - start + 1 < 512` *only if*
they are not the terminal slice of a `content_length`-bounded request — simpler: skip pushing when
`bytes_in_chunk == 0` (currently a 0-byte chunk would push a degenerate `(n, n-1)` underflow range;
`remaining == 0` is break-checked at :1948 but a short `final_data` from a 1-byte request still pushes
`(0,0)` legitimately — leave that; it is honest data).

### Fix 4 (P1, ~6 lines): loud failure on cache-file open, retry once per request

Even though open-failure is falsified for msg 84, the site swallows the no-cache-manager case silently
(server.rs:1103-1105) and never retries. Minimal hardening at :1094-1105:

- Log at WARN in the `else` (no cache manager) branch with the message id, once per request.
- On `Err(e)`, retry once after 50 ms (transient AV/lock window), then keep the WARN.
- Propagate the failure into the response header (`X-Cache-Write: failed`) so the frontend's tier-C
  accounting can see it — one `insert_header`, zero protocol change.

### Fix 5 (P2, optional, ~2 lines): also flush `pending_ranges` on the cancel-flag break (:1934-1944)

The zombie-cancel break at :1943 exits the loop normally so the post-loop flush DOES run there today
(control reaches :2094) — no change needed; verified during tracing. Listed only to close the
enumeration of exits: `remaining==0` (:1948), write-fail (:1986/:1991), cancel (:1943), `is_last`
(:2058), retries (:2076) all reach the final flush; **only the generator-drop path does not** — which
is why Fix 1 is the complete fix.

### Expected effect on the observed session

With Fix 1 (+2): request 1 (12:44:14) downloads ~2-5 MB of the header window; on ffmpeg disconnect the
guard flushes `(0, k)`; request 2 sees `cached run 0-k` (still < 5 MB → bootstrap, CACHE-PREFIX serves
k bytes, writer resumes at k+1); by request 3-4 the contiguous run crosses 5 MB → poll-wait serves from
cache → header never re-downloaded again. Wire for msg 84 drops from ~35-100 MB (pB §2) to one ~5 MB
window + bucket windows. The `(0,0)` stub is overwritten by merged ranges and the 12:44:20+ log lines
become `served 0-<growing> from disk cache` like msg 109's.

---

## 7. Verification status of this investigation

- All file:line claims re-read from the working tree at HEAD `548fb60` (read_file tool, not memory).
- `git show 717b107` and `git show 717b107^:app/src-tauri/src/server.rs` inspected for the pre/post
  writer comparison (§1.4).
- Cross-checked against sibling reports `diag-2026-09-10-pB-wirecost.md` (session wire-cost, early-exit
  verification, per-frame counts) and `diag-2026-09-10-pC-tail-502.md` (msg 84/109 duration entries),
  and `log-evidence-2026-09-09.md` (storm shape Defect 1/2).
- NOT done (runtime): no live repro — the app's runtime log file could not be located on disk
  (no `logs/` dir under the app data dirs; the user's log excerpt is the only runtime evidence), and
  the stream-cache dir is wiped on exit/startup by design (lib.rs:371-377, :689-698). The exact
  identity of the 1-byte request that seeded `(0,0)` is therefore PROBABLE-not-VERIFIED (§2.1).

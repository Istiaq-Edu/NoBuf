# Findings: coordinator cache-read failure (angle: server.rs pre-buffer coordinator)

Parent digest: `2026-09-09-thumb-storm-evidence.md` (Q1, Q2). All cites are `file:line` in the
current working tree. Labels: **VERIFIED** = read in code / provable from code+log receipts;
**HYPOTHESIS** = plausible from code, not provable from the session log.

---

## 0. TL;DR

- The `failed to fill whole buffer` at offset 0 (msg 18) is **not** a flush race. It is a
  **seeded lie in the watch channel**: `register_download` initializes `progress_tx` to
  `fallback_start` (server.rs:1743 → stream_cache.rs:890-891), which under the channel's
  "last byte written (inclusive)" semantics claims byte `fallback_start` is already on disk
  before the download has written **anything**. A subscriber at `read_offset == fallback_start`
  computes `readable = 1` (server.rs:1370-1372) and `read_exact`s 1 byte out of a **0-byte**
  `.dat` file → `UnexpectedEof` → error + `break` (server.rs:1399-1403) → zero-byte chunked
  206 with `Content-Range: bytes 0-2097151/…` → ffprobe I/O error → `/duration` 404 dead-mark.
- The msgs 2/3 short-completes (`bytes_remaining=233630`) are the **`progress_tx`-drop path**:
  a same-`source_id` sibling range >8 MB away (header 0-2MB vs tail ~1.7GB, both
  `source_id=duration`, or both `thumbnail`) zombie-cancels the download the subscriber is
  riding (stream_cache.rs:849-884; `playhead=None → cancel`), the fallback breaks
  (server.rs:1784-1793), its guard unregisters → `progress_tx` dropped → subscriber's
  `changed()` returns `Err` (server.rs:1310) → it salvages the contiguous remainder from meta
  (server.rs:1318-1350) and **ends the body short**. Client retries → 4092B cache-prefix →
  <5MB bootstrap (server.rs:1592) → fresh fallback → registers → cancels the sibling → loop.
  That mutual annihilation is the storm's engine.
- The subscriber **cannot distinguish completion from cancellation** (both = `progress_tx`
  dropped), **never reads the `cancel_flag` it holds**, and has **no timeout**.
- The proactive prebuffer is a red herring for this session: it never registers with the
  coordinator at all, and in this session it never ran (spawned only from
  `cmd_report_playback_position`, streaming.rs:~2004-2125; no playback occurred). **Every
  download in the storm came from `/stream`'s own TELEGRAM FALLBACK** (server.rs:1707-1938).

---

## 1. The writer side: who registers, who writes, who publishes progress

There are exactly three download writers; only two publish coordinator progress
(VERIFIED — `register_download` has 3 call sites: server.rs:1743, hls/manifest.rs:925,
and the definition itself):

| Writer | Registers with coordinator? | Writes `.dat` | Publishes progress_tx | Meta publish |
|---|---|---|---|---|
| `/stream` TELEGRAM FALLBACK (server.rs:1774-1918) | YES (server.rs:1743) | server.rs:1826-1828, **results ignored** (`let _ =`) | server.rs:1865-1868 (`update_download_progress`) | batched every 2 chunks (server.rs:1832-1864) + final flush (1920-1938) |
| HLS targeted downloader (hls/manifest.rs:945-1038) | YES (manifest.rs:925) | manifest.rs:989-999, **checked**, + explicit `flush()` (1000) | manifest.rs:1021 | per chunk (1004-1019) |
| Proactive prebuffer / bg-cache (commands/streaming.rs:2187+, 1782+) | **NO** | streaming.rs:2674-2679, checked with `?` | **never** (no `register_download` call in the file) | 1MB quanta (streaming.rs:2691-2718) |

### Is progress published before bytes are visible to a second handle? — NO (for real chunks)

VERIFIED ordering in the fallback writer: `write_all` (server.rs:1827) happens **before**
`update_download_progress` (server.rs:1867). `std::fs::File` has no user-space buffer —
`write_all` is a `WriteFile` syscall; once it returns, the bytes are in the OS cache manager
and a second handle's `ReadFile` on the same file sees them without any `flush()`. The HLS
writer even flushes explicitly (manifest.rs:1000). **The digest's "progress before flush"
suspicion is disproven for real chunk updates.** The actual defects are:

1. **The seed lie** (the msg-18 killer): `register_download(..., initial_progress =
   fallback_start, ...)` (server.rs:1743) → `let initial_value = initial_progress.max(start_byte)`
   (stream_cache.rs:890) → watch value = `fallback_start`. Semantics of every other send is
   "last byte written, **inclusive**" (`chunk_range_end`, server.rs:1817 →
   `update_download_progress(..., last_cached_byte)`, stream_cache.rs:930-941). So at
   registration the channel claims **byte `fallback_start` is on disk when zero bytes are**.
   Note `last_progress` is seeded to the same lie (stream_cache.rs:897), so
   `find_best_covering_download`'s `effective_progress = last_progress.max(start_byte)`
   (stream_cache.rs:757) reports the download "at" `fallback_start` before its first chunk.
2. **Write failures still publish progress**: server.rs:1826-1828 ignore both `seek` and
   `write_all` results (`let _ =`), then unconditionally publish progress at 1865-1868. A
   failed write (disk full, AV lock) advertises bytes that don't exist. VERIFIED.

Also VERIFIED: the proactive prebuffer writes and publishes **meta only** — it is invisible
to `active_downloads`, so the poll loop's "no proactive prebuffer running" 5s check
(server.rs:1683-1697, which actually counts **coordinator registrations**, not proactive
tasks) can never be satisfied by the proactive prebuffer. But in this session the point is
moot: the proactive prebuffer spawns only from `cmd_report_playback_position`
(streaming.rs:2004-2125), and the session had zero playback — so the storm's downloader of
record is the `/stream` fallback itself, despite the architecture comment claiming the
opposite (server.rs:1450-1454: "the proactive prebuffer is the ONLY path that downloads
from Telegram" — contradicted by the fallback at 1707-1938). VERIFIED contradiction.

---

## 2. Q1 — Exact interleavings

### 2a. msg 18: `failed to fill whole buffer` at offset 0

Actors: the card mount fires BOTH `/thumb` and `/duration` (digest, useVideoCardThumb.ts).
Both hit `/stream` with `source_id` + `max_bytes` clamping (server.rs:1091-1100):
`/duration` → range `0-2097151` (server.rs:7691-7695), `/thumb` → range `0-5242879`
(server.rs:7783-7786).

1. 13:03:07 cache wiped → both requests find no meta → `skip_poll` cold-start
   (server.rs:1574-1612) → `/thumb`'s request enters TELEGRAM FALLBACK, registers
   `D_thumb(0-5242879, source_id=thumbnail)` with `initial_progress=0` → watch seed = **0**
   (server.rs:1743; stream_cache.rs:890-891). Its first chunk is queued behind the global
   semaphore + 300ms limiter shared by 6 cold files (~1.14MB/s serialized, digest).
2. `/duration`'s `/stream` request arrives. Coordinator:
   `find_best_covering_download(18, 0, 2097151)` (server.rs:1247) — **no `source_id`
   filter** (stream_cache.rs:739-773) — matches `D_thumb` (0 ≤ 0, 5242879 ≥ 2097151).
   `current_progress = 0` (the seed), `distance = 0` → subscribe (server.rs:1250-1256,
   the `distance=0` case). `.dat` exists (0 bytes) because **every** `/stream` request
   opens it `OPEN_ALWAYS` read-write at server.rs:1049-1051 (stream_cache.rs:499-512,
   win32 CreateFileW at stream_cache.rs:63-87); subscriber opens it read-only at
   server.rs:1285.
3. Subscriber loop: `current_progress (0) >= read_offset (0)` → "data available"
   (server.rs:1295-1297). `progress=0; available_end = 0.min(2097151) = 0; readable =
   0-0+1 = 1` (server.rs:1370-1372). `read_exact` of **1 byte from a 0-byte file** →
   `Err(UnexpectedEof)` = "failed to fill whole buffer" → `log::error!` + `break`
   (server.rs:1390-1403). **Note the asymmetry: the read-error branch does NOT attempt the
   meta-based salvage that the tx-drop branch has (1318-1350)** — it just ends.
4. `bytes_remaining` still 2097152 → "Subscriber … completed (bytes_remaining=2097152)"
   (server.rs:1414-1415). Response was already committed as `206 PartialContent` +
   `Content-Range: bytes 0-2097151/…`, chunked, no Content-Length (server.rs:1418-1432) →
   client sees a **zero-byte 206**.
5. ffprobe on that URL: `run_stream_probe` fails → `[REMUX-PROBE] … I/O error`
   (server.rs:3479-3485 returns `default()`), `probed=0.0` → `/duration` endpoint returns
   **404 "No duration"** (server.rs:7715-7725) → frontend dead-marks for the session.
   One second later `/thumb`'s own probe succeeds (`discovered duration 3548.0s`) because
   by then `D_thumb` had written real chunks. Matches the digest receipt exactly.

Root cause chain (all VERIFIED): **seed lie (stream_cache.rs:890) + subscriber trusting
progress without consulting `meta.cached_ranges` (server.rs:1295-1297, 1370-1375) + read-error
branch ending the stream without salvage (1399-1403) + /duration mapping any probe failure to
404 (7722-7725)**.

### 2b. msgs 2/3: short-completes with `bytes_remaining > 0` on tail ranges

MKV probes read **header (0-2MB) and tail (~1.7GB)** with the **same `source_id`**
(duration, or thumbnail). Both pipelines do this concurrently (digest: interleaved
`source_id=duration` and `source_id=thumbnail` tail STREAM-REQs).

1. A tail request (e.g. `1704456196-1707769367`, source `duration`) bootstraps (cached run
   <5MB, server.rs:1582-1606) → fallback registers `D_tail(1704456196-…, duration)`
   (server.rs:1743). A sibling overlapping request (e.g. `1707519368-1707769367`) subscribes
   — `distance=24569` receipt matches `find_best_covering_download`'s
   `effective_progress` math (stream_cache.rs:757-758) with ~6 chunks (3MB) written.
2. The same pipeline's **header** request (0-2097151, `duration`) misses cache/bootstrap →
   its fallback registers `D_hdr(0-2097151, duration)`. Zombie-cancel loop:
   `D_tail.start_byte != 0`, `source_ids_match(duration, duration)` = true (stream_cache.rs:124-130);
   ranges disjoint → `gap ≈ 1.70GB > 8MB` (CANCEL_DISTANCE_BYTES, stream_cache.rs:849);
   `playhead = None` (no playback this session — `playhead_bytes` is only written by
   `cmd_report_playback_position`, streaming.rs:921-923/1996) → `should_cancel_zombie`
   returns **true** (`None => true`, stream_cache.rs:175) → `D_tail.cancel_flag = true`
   (stream_cache.rs:877).
3. `D_tail`'s fallback loop sees the flag at the top of the next chunk iteration
   (server.rs:1784-1793) → logs "cancelled at offset … — partial, superseded" (receipt 3)
   → breaks → final pending-range meta flush (server.rs:1920-1938) → body ends →
   `DownloadGuard::drop` → `unregister_download` → **`progress_tx` dropped**
   (stream_cache.rs:963-971; guard at server.rs:296-329).
4. The subscriber's `progress_rx.changed()` returns `Err` (server.rs:1310) — **identical
   signal to normal completion**. It loads meta, finds the contiguous cached run from
   `read_offset`, delivers it (server.rs:1318-1350), logs the misleading
   "subscriber will continue" (1352-1358 — it actually `break`s at 1364), and ends the
   body with `bytes_remaining = 233630` (the cancelled in-flight chunk + rest). Receipt 2.
5. The client (ffmpeg/ffprobe) got a truncated chunked body → retries the range →
   CACHE-PREFIX serves the sliver between the new range start and the old frontier
   (`4092B`, server.rs:1490-1525) → remainder `4092 < 5MB` → bootstrap (server.rs:1592)
   → **fresh fallback re-downloads from scratch** (receipt 4) → its registration
   zombie-cancels the *other* sibling (header↔tail, same source, >8MB, playhead None) →
   goto 1. ~40+ cycles, 5.9GB. The `4092B` is not a magic fragment size: it is simply
   `old_frontier − new_start + 1` — the retry lands 4092 bytes before where the previous
   cycle died. VERIFIED arithmetic shape; exact values cycle-dependent.

Root cause chain (all VERIFIED): **same-source header↔tail mutual zombie-annihilation with
`playhead=None → cancel` (stream_cache.rs:166-176) + subscriber conflating cancellation with
completion (server.rs:1310-1365) + short 206 with full-range Content-Range (1418-1432) +
<5MB bootstrap re-download threshold (1592)**. The playhead heuristic (trace-23) cannot
protect thumbnail/duration reads: it only has data when playback position reports exist.

---

## 3. Completion vs cancellation — the subscriber's blindness (asked explicitly)

- **Can it distinguish? No.** Both completion and cancellation end in `progress_tx` being
  dropped; `changed() → Err` is the only terminal signal (server.rs:1310-1311,
  stream_cache.rs:957-971). There is no terminal state on the channel.
- **It holds `cancel_flag` and never reads it** — `ActiveDownloadInfo.cancel_flag`
  (stream_cache.rs:227) is cloned into `dl` but the subscriber loop (server.rs:1267-1416)
  contains zero references to it. VERIFIED (grep over the loop body).
- **On supersession it sees progress freeze, then Err.** The cancel flag is set instantly,
  but the doomed fallback only checks it at the top of the chunk loop (server.rs:1784) — and
  if it is inside a retry backoff it sleeps 3-12s FIRST and checks the flag only after
  (server.rs:1904-1910). So the subscriber can sit on a frozen download for seconds before
  the `Err` arrives. The subscriber has **no timeout** — its only wait is
  `progress_rx.changed().await` (server.rs:1301); the poll path's 5s/15s escapes
  (server.rs:1693-1704) do not exist here. VERIFIED.
- On **completion** the Err path happens to do the right thing (meta is complete; it
  delivers the remainder; `bytes_remaining → 0`). The final meta flush (server.rs:1920-1938)
  is ordered before the guard drop, so the Err path reads complete meta. VERIFIED ordering.

---

## 4. Q2 — What the subscriber does today vs what it should do

**Today (VERIFIED):** main-loop `read_exact` failure → `log::error!` + `break`, no salvage,
no retry (server.rs:1399-1403). tx-drop → salvage contiguous remainder from meta, then end
short regardless (1310-1365). Both end the chunked body short while `Content-Range`
advertises the full requested range (1426-1432).

**Options:**

| Option | Assessment |
|---|---|
| **Retry-read + wait-for-progress (recommended, minimal)** | On `read_exact` Err, do NOT break: wait for `progress_rx.changed()` (Err → existing salvage path) and retry the read once per progress tick, bounded (~3-8 attempts). Fixes the seed-lie/off-by-frontier class at near-zero cost: the only observed failure is reading at a frontier that isn't on disk yet; one progress tick (~300-600ms at the limiter) resolves it. No steady-state latency added; playback unaffected (subscriber path only exists when a covering download exists). |
| Fail the whole request (503/502) | Correct semantics for "nothing delivered", but **impossible mid-stream** — headers are committed at server.rs:1426 before the first read. Pre-streaming variant ("don't subscribe to a zero-chunk download; fall through to the poll/bootstrap path") is cheap and kills the msg-18 class outright — recommend as a **companion guard**, not the primary fix (it adds a meta check at subscribe time only). |
| Stream-from-download (broadcast the writer's chunks) | The right end-state (true singleflight, no disk round-trip, no `read_exact` at all) but a real refactor of `ActiveDownload` + all three `progress_rx` consumers (server.rs:1293+, 4869+; manifest.rs:1045+). That is Q7's coalescer design — not minimal. |
| Do nothing / rely on client retry | Disproven by this session: the client did retry, and each retry re-entered the supersession livelock → 5.9GB. |

**Recommendation:** retry-read/wait-for-progress (primary) + subscribe-time zero-chunk guard
(companion) + the zombie-cancel rule change (section 6, hunk D — without it, even a perfectly
resilient subscriber still short-completes on every cancel and the client keeps
re-downloading, so the ≤15MB/video target fails).

---

## 5. Additional bugs found in/around this loop

1. **Read-error branch has no salvage** (VERIFIED, server.rs:1399-1403): unlike the tx-drop
   branch (1318-1350), a main-loop read failure delivers nothing even when contiguous bytes
   exist from `read_offset` (e.g. meta covers read_offset but the read raced a truncation).
2. **`Content-Range` lies on short delivery** (VERIFIED, server.rs:1426-1432): chunked 206
   advertises `bytes start-end/size` for the full requested range while the body delivers
   fewer (or zero) bytes. RFC-wise a 206 should carry exactly the advertised bytes; clients
   treat it as truncation/I/O error. Cannot be fixed mid-stream; acceptable only once
   short-delivery itself is fixed.
3. **No timeout in the subscriber loop** (VERIFIED, server.rs:1293-1412): a stalled-but-alive
   download (rate-limiter starvation, 3-12s backoffs at server.rs:1897-1916) freezes the
   subscriber indefinitely; only client disconnect cleans up.
4. **Misleading log** (VERIFIED, server.rs:1352-1358): "…subscriber will continue" is
   printed immediately before `break` — the subscriber ends. Cost us real diagnosis time.
5. **Duplicate registration aliasing** (VERIFIED code behavior, HYPOTHESIS for this session):
   `register_download` pushes without dedup (stream_cache.rs:902-904) — two live entries with
   identical `(start_byte, end_byte)` are possible after a cancel/retry race; then
   `update_download_progress` updates the **first** `start_byte` match (stream_cache.rs:937)
   and `unregister_download` removes the **first** `(start,end)` match (stream_cache.rs:966)
   — potentially the wrong (live) one, dropping its `progress_tx` while it still downloads →
   subscribers see a spurious Err/short-complete; or progress updates go to the zombie →
   subscribers see progress freeze.
6. **`update_download_progress` range-based fallback can update the wrong download**
   (VERIFIED path, stream_cache.rs:946-951): if no exact `start_byte` match, it updates any
   download whose declared range contains `last_cached_byte`.
7. **Every `/stream` request opens the `.dat` for WRITE** (VERIFIED, server.rs:1049-1051 →
   stream_cache.rs:499-512): even pure cache-HIT and pure-subscriber requests hold
   `GENERIC_READ|GENERIC_WRITE` handles for the response lifetime (no `FILE_SHARE_DELETE`,
   stream_cache.rs:34-39). Dozens of concurrent retry cycles = the os error 32 lock factory
   seen at exit ("two cache files locked"). Also means the subscriber's `File::open`
   (server.rs:1285) only works because some request already created the file.
8. **Zombie-cancel ignores `source_id=None` callers' intent / misnamed 5s check**
   (VERIFIED, server.rs:1683-1697): the check says "no proactive prebuffer running" but
   tests `active_download_count` (coordinator registrations only) — the proactive prebuffer
   never registers, so this branch can never be kept alive *by* the proactive task; with no
   playback it always fires after 5s. Comment/architecture mismatch with server.rs:1450-1454.
9. **`/duration` dead-marks transport failures as 404** (VERIFIED, server.rs:7715-7725 +
   3457-3495): `run_stream_probe` returns `default()` for spawn error / non-zero exit /
   malformed output alike; the endpoint maps `probed <= 1.0` to `404 No duration`. A
   truncated read (this bug) is indistinguishable from "probed clean, no duration".
   Cross-listed for the endpoint owner; success criterion #3.
10. **Ignored write results in the fallback writer** (VERIFIED, server.rs:1826-1828):
    `let _ =` on seek+write_all, then progress is still published (1865-1868) — advertises
    bytes that may not exist (partial write, disk full, AV lock).

`bytes_remaining` accounting itself is **correct** (VERIFIED: init server.rs:1282, decrement
1342/1395, terminal checks 1379/1409) — the short completes are genuine short deliveries.

---

## 6. Minimal-diff fix sketch

Four hunks, ~30 lines total, plus tests. Nothing touches the poll path or playback semantics.

**Hunk A — subscriber: don't trust a download that has written zero chunks** (fixes msg 18).
At server.rs:1297 change the availability condition to also require that the download has
published at least one real chunk. A download that has written chunks always has
`progress > dl.start_byte` (a 512KB chunk's `chunk_range_end` is strictly greater than
`start_byte`); the seed equals `dl.start_byte` exactly. So:

```rust
// server.rs:1297 (and mirror in the 1370 `progress` borrow)
let unproven = current_progress <= dl.start_byte;         // seed, no chunks yet
if current_progress >= read_offset && !unproven {
    // safe to read from cache
} else { /* existing changed().await wait branch */ }
```

For `read_offset < dl.start_byte` (continuation-style seeds where the claim is actually
true) consult `meta.cached_ranges` as the tiebreaker — same helper the Err path already uses
at server.rs:1324-1328.

**Hunk B — subscriber: read failure ⇒ wait-and-retry, not break** (fixes the read-error
class). At server.rs:1399-1403:

```rust
Err(e) => {
    log::warn!("[PREBUFFER] COORDINATOR: cache read behind progress for msg {} at offset {} ({}); waiting for next chunk",
        subscriber_msg, read_offset, e);
    read_failures += 1;
    if read_failures > 4 { break; }                       // bounded, then Err-style salvage
    if progress_rx.changed().await.is_err() { break; }    // tx dropped → salvage path via loop exit
    continue;                                             // re-evaluate progress/meta, retry read
}
```

On final break, fall into the meta-salvage block (1318-1350) instead of skipping it —
i.e. set a flag and run the salvage before the "completed" log (fixes bug 5.1).

**Hunk C — writer: don't publish progress for bytes that failed to write.**
At server.rs:1824-1828, check `seek`/`write_all`; on error, log and `break` (the subscriber
salvage path then serves what is on disk — same behavior as the HLS writer's error handling
at manifest.rs:989-998).

**Hunk D — zombie-cancel: never annihilate non-playback reads with no playhead**
(fixes the msgs 2/3 livelock engine). In `register_download`'s cancel loop
(stream_cache.rs:864-884), skip cancellation when `playhead.is_none()` and both source_ids
are known non-playback (thumbnail/duration). Simplest: extend `should_cancel_zombie`
(already pure + unit-tested, stream_cache.rs:157-177) with the source pair, or pre-check at
the call site:

```rust
let non_playback = |s: &Option<String>| matches!(s.as_deref(), Some("thumbnail") | Some("duration") | Some("subs"));
if playhead.is_none() && non_playback(&source_id) && non_playback(&dl.source_id) {
    continue; // no playhead ever exists for these sources; >8MB apart is normal (header vs tail)
}
```

Playback keeps the exact trace-23 behavior (playback requests report playhead; the
`None => cancel` fallback remains for `None`/playback sources). Cross-check with the
coalescer design (findings-coalescer-design.md) so both agree on the source-classification
helper.

**Companion (endpoint owner):** `/duration` should return 502/503 when the probe failed
from truncation/transport and 404 only for "probe ran clean, no duration" — needs
`run_stream_probe` to return an error discriminant (server.rs:3457-3495, 7715-7725).

**Tests to pin (repo convention: `cargo test --no-default-features`, 489 tests):**
- Hunk A predicate: subscriber with `progress == dl.start_byte`, `read_offset == start_byte`,
  empty file ⇒ must wait, not read (unit test on the extracted predicate).
- Hunk B: file shorter than progress ⇒ read fails, waits for `changed()`, retries
  successfully after the writer publishes (integration with tmp cache dir).
- Hunk D: `should_cancel_zombie`-level tests — (duration-header, duration-tail, playhead
  None) ⇒ no cancel; (playback, playback, playhead None) ⇒ cancel (unchanged); trace-23
  case (playhead Some, new closer) ⇒ cancel. Mutation points: flip the `unproven` guard,
  remove the retry bound, invert the non-playback skip.

---

## 7. Answer digest

- **Q1:** Seed-lie (registration publishes `fallback_start` as "last byte written" before
  anything is written, stream_cache.rs:890 + server.rs:1743) + subscriber trusting the watch
  value over `meta.cached_ranges` (server.rs:1295-1297/1370-1375) → 1-byte `read_exact` on a
  0-byte file at offset 0 → error+break with no salvage (1399-1403) → zero-byte 206 →
  ffprobe I/O error → 404. Short tail completes = same-source header↔tail zombie-cancel
  (`playhead=None → true`, stream_cache.rs:166-176) → `progress_tx` drop conflated with
  completion (server.rs:1310) → short chunked body with full `Content-Range` (1426-1432) →
  client retry → 4092B prefix → <5MB bootstrap re-download (1592) → cycle. NOT a flush race
  (write at 1827 precedes publish at 1867; OS-level visibility is immediate).
- **Q2:** Today: break/no-salvage on read error; short-close on tx drop. Should: bounded
  wait-for-progress + retry-read, meta-validated; salvage-before-exit; plus a subscribe-time
  "zero-chunk download" guard, and hunk D so cancellation stops manufacturing short bodies.

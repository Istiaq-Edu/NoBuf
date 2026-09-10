# Wire-cost quantification & budget policy — hover-preview tier C (part B)

Session analyzed: 2026-09-10 12:42:26–12:45:03 (157 s), four hovered cards (msg 109, 108, 84 + statics 107/334).
Sources: `app/src-tauri/src/server.rs`, `app/src-tauri/src/stream_cache.rs`, `app/src/hooks/useVideoCardThumb.ts`, log excerpts + on-disk bucket artifacts (`AppData/Local/com.istiaq.nobuf/video-thumbs/home_{109,108,84}_b*.jpg` — 43/35/11 files, matching the log's per-card frame counts).

---

## 1. Per-frame real wire — early exit or full 5 MB? → **VERIFIED: early exit (with bounded overshoot)**

**Code (fallback loop, server.rs:1924–2092).** The loop's explicit exits are:

| Exit | Site | Trigger |
|---|---|---|
| cancel flag | :1934–1944 | a newer /stream request for the same msg supersedes this one |
| `remaining == 0` | :1947–1948 | `content_length` fully sent |
| cache seek/write fail | :1983–1992 | stops the write path |
| `is_last` | :2058 | final chunk yielded |
| retries > 3 | :2071–2090 | Telegram errors |

There is **no explicit client-disconnect check** in the loop. The early stop is structural: the loop is an `async_stream!` generator that only advances when actix polls it. When ffmpeg gets its frame and exits, the socket closes; actix stops polling / drops the response future, which drops the generator **and its in-flight `iter_download` future** (grammers cancels the pending GetFile). Overshoot is bounded by the in-flight 512 KB chunk + socket/actix buffers (≤ ~1–2 chunks).

**Empirical cross-check (the pacing floor).** Every chunk passes `throttle_api_calls` (server.rs:875–893), which serializes **all** GetFile calls app-wide at `MIN_API_CALL_INTERVAL_MS = 300` (server.rs:433; comment: 3.33 req/s ⇒ **1.67 MB/s hard pipe ceiling**). A full 5 MB window = 10 chunks = **≥ 3.0 s** at the floor. Observed frame times are 0.6–2.4 s ⇒ at most 2–8 chunks ⇒ **1–4 MB wire per frame**. The full 5 MB window is only pulled when ffmpeg genuinely reads that far (long-GOP seek, or it never finds a frame). P3-1's independent estimate (~2–3 MB/frame) agrees.

- "It always pulls the full 5 MB window" → **FALSIFIED** (frame times below the 3.0 s full-window floor prove it).
- "It stops once ffmpeg closes the connection" → **VERIFIED** (structurally, via generator drop; no explicit disconnect handling, overshoot ≤ ~1 MB).

**One caveat that matters for policy:** the 5 MB cap is per **/stream request**, and one `/thumb` spawns a fresh ffmpeg that issues **several** range requests (header/SeekHead/Cues probes + the seek window — the 5-request pattern, quantified in the part-A sibling analysis). So the true per-frame worst case is *k × 5 MB* (k = ffmpeg's request count), not 5 MB. For msg 109 the header region caches after the first frame (its cache writes succeed), so k ≈ 1 for later buckets; for msg 84 (P-D: cache meta stuck at a 1-byte range, nothing persists) **every** request re-downloads the header region — k > 1 on every frame.

---

## 2. Session wire total → **~150–260 MB real (central ≈ 200 MB), vs 46.5 MB charged — under-count ≈ 4–5×**

**Hard ceiling (strongest bound):** 157 s × 3.33 calls/s × 512 KB = **262 MB** if the pipe never idled. It did idle (429 cooldowns, pacing gaps, pool serialization), so real wire < 262 MB.

**Bottom-up ledger:**

| Item | Count | Wire each | Subtotal |
|---|---|---|---|
| msg 109 uncached mid-file bucket frames | 43 | 1–4 MB (early exit; header probes disk-cached after frame 1) | 45–130 MB |
| msg 108 bucket frames (partially cached prefix) | 35 | 0.5–2 MB | 18–70 MB |
| msg 84 bucket frames (nothing persists — full pattern per frame) | 11 | 2–5+ MB | 25–55 MB |
| msg 84 repeated header re-downloads (P-D) | ~9 | 1–5 MB | 10–45 MB |
| msg 109/108 statics + header/cues probes | 2 | 1–8 MB | 3–16 MB |
| msg 107 + msg 334 15 s timeouts (download ran, no frame) | 2 | ~10–25 MB (15 s × 0.7–1.7 MB/s share) | 20–50 MB |
| 429/503 refetches, retries | ~3 | 0.5–3 MB | 2–10 MB |
| **Total** | | | **≈ 125–375 MB, pipe-capped at 262 ⇒ real ≈ 150–260 MB** |

The two timeouts are **contention casualties, not absolute slowness**: they ran during msg 109's hover pass, sharing the serialized 300 ms-spaced pipe; at a ~0.5–1 MB/s share even a modest multi-request pattern (header + EOF-cues + window) exceeds 15 s.

**What the frontend charged:** ~91 ok frames × 512 KB floor + 2 failures × 512 KB (P2-3 fix, useVideoCardThumb.ts:595) = **46.5 MB over 2.62 min = 17.8 MB/min** — the 30 MB/min budget never bound, exactly as the review's P3-1 predicted. Real rate was **≈ 60–100 MB/min (2–3× the budget)**.

**Sanity check vs `freed 4043.4 MB` → the freed number is NOT wire.** `clear_all_robust` sums `m.len()` — the **logical** file size (stream_cache.rs:1177–1179) — and the data files are written at scattered offsets (seek + write, no preallocation; `open_data_file_write` :551–564 has no `set_len`). msg 109's last bucket wrote at offset ~1.505 GB, so its data file alone reports ~1.5 GB logical for ~90 MB of actual downloaded extents; msg 108's file is extended to its own max bucket offset (likely ~2.4 GB, which with msg 109 ≈ the 4 GB total). Real wire ≈ **1/20 of the freed figure**. Two further distortions: (a) cached *ranges* (meta extents), not file size, are what was actually downloaded; (b) "the cache stores everything downloaded" is only true for **persisted** writes — msg 84's wire never landed at all (the P-D bug), so it's in neither the cache nor the freed number.

---

## 3. Policy options

| | (a) Honest accounting — charge 5 MB/frame | (b) 2 MB scrub windows + charge 2.5 MB | (c) Per-pass cap 100 MB/card, then cached-only | (d) Hybrid: (a) now, (b) later |
|---|---|---|---|---|
| Change | Frontend constant: `THUMB_WIRE_FLOOR_STREAM_SRC` 512 KB → 5 MB (useVideoCardThumb.ts:49; also the failure floor :595) | New `/thumb` query param (`Fmp4Query` today has **no** scrub indicator — VERIFIED, server.rs:2192–2212, request URL :542–543 carries only token/time/duration/w) + backend branch on `input_source` (:7986–7990) + retry-on--22 path | New per-card session spend map + cached-only fallback state | (a) immediately; (b) behind a flag after validation |
| Frames/min at 30 MB budget | **6** | **12** | unbounded by rate — 100 MB ÷ 2 MB ≈ 50 frames (one 48-bucket pass) up front | 6 now → 12 later |
| Real-wire bound | **Exact worst case at the per-request level**: 6 × 5 MB = 30 MB/min. (Residual under-count only for multi-request frames: k × 5 MB, k ≤ ~5.) | 12 × ~2.5 MB = 30 MB/min *if* every frame fits in 2 MB; frames needing > 2 MB chase extra ranges or 502 → real can exceed charge | **None on rate.** 24 cards × 100 MB = 2.4 GB/session possible; 100 MB also monopolizes the 1.67 MB/s pipe for ~60 s per card | (a)'s bound now; tighter later |
| UX on first hover (48 buckets) | ~6 fresh buckets instantly, then ~1 new frame/10 s average (rolling window ⇒ bursts of ~6/min); re-hovers instant from session/disk cache; % cached label communicates progress | 12 frames/min ⇒ full 48-bucket pass in ~4 min of hovering; smoother | First card's pass completes fully (great); later cards starve while pipe drains; no protection for a hover-happy user on metered data | Modest now, best later |
| Risks | Over-charges typical 2 MB frames 2.5× (conservative, safe direction); hover pass feels slow on huge videos | **-22 no-frame** when the seek target sits > 2 MB past a keyframe (high-bitrate/long-GOP) — needs a fallback-to-5 MB retry; more range requests per frame = more 300 ms floors; doesn't fix the request-pattern amplification (msg 84's k × window) or timeouts | New state machine; wrong resource bounded (total ≠ rate); interacts badly with the 2-slot pool | Two rollouts instead of one |
| Effort | ~1 line + test constant updates | Backend param + branch + tests + frontend flag | Frontend state + cache-only mode | Staged |

**Recommendation: (d) — ship (a) now, design (b) behind a flag.**

Rationale:

1. **Only (a) makes the budget bind on the resource it protects.** The skill's own pitfall ("a limiter whose accounted unit ≠ the real cost never binds") is the whole point of the 30 MB/min window. (c) bounds total, not rate, and can legitimately permit multi-GB sessions; (b) improves the exchange rate but leaves the accounting unit still misestimated for multi-request frames.
2. **The observed session is precisely the failure (a) prevents:** ~200 MB real / 157 s would have been capped at ≤ 78 MB (30 MB/min × 2.62 min), and typical-frame wire would actually land near 30–60 MB because real frames use ~2 MB of their 5 MB charge. The over-charge is in the *safe* direction — it throttles earlier than strictly needed, never later.
3. **(b) has a real regression surface** (-22 on codecs needing > 2 MB after seek; note `/duration` already uses a 2 MB window at server.rs:7887, but that's a header-region read — a much easier case than a mid-file cluster seek). It also doesn't address the dominant costs this session: the per-frame request-pattern amplification (msg 84) and the contention timeouts.
4. **When (b) lands, pair it with an exactness fix the backend is one header away from:** `add_downloaded_bytes` (stream_cache.rs:691) already counts real Telegram bytes per message — expose the per-request delta as `X-Thumb-Wire` and charge *that*. Then the budget needs no floor heuristic at all, and multi-request frames (k × window) are honestly charged.
5. Sequenced as (d), (b) can also carry the msg-84-amplification fix (header-window reuse / persistent header cache), which is where the biggest per-frame savings actually are.

**Ship-with-(a) details:**
- Raise the **failure floor** (useVideoCardThumb.ts:595) from 512 KB to the same 5 MB — the two 15 s timeouts pulled 10–25 MB each and charged 0.5 MB.
- Keep `THUMB_TIER_C_BUDGET_BYTES_PER_MIN = 30 MB` unchanged; the observed real rate (60–100 MB/min) is 2–3× it, so the cap will bite on the first heavy hover — intended.
- Update the VideoScrub budget test (currently pins 60 × 512 KB = 30 MB; becomes 6 × 5 MB).

---

## 4. Static-thumb timeouts (msg 107 / msg 334)

- **Does the static path use the same 5 MB? → VERIFIED.** `/thumb` builds ONE `input_source` for both static and scrub requests (server.rs:7986–7990: `…&source_id=thumbnail&max_bytes=5242880`); the static seek is just `time = duration × 0.1` (useVideoCardThumb.ts:108–112). The clamp applies at server.rs:1135–1145.
- **Would 2 MB for statics cut the 15 s timeouts? → No — FALSIFIED as the right fix.** Three reasons:
  1. Per-request wire is **need-based, not window-greedy**: ffmpeg reads until it has what it needs, then closes (the same early-exit as §1). The 5 MB cap is a runaway bound, not the thing being waited on.
  2. The observed timeouts are **latency/contention-bound**: the needed bytes (header + possibly EOF-located Cues for a large MKV/MP4 + first GOP at the 10 % mark) had to flow through the serialized 300 ms-spaced pipe *while msg 109's hover pass was consuming it*. Shrinking the window doesn't reduce the request count and can increase it (more ranges → more floors).
  3. **-22 risk is real for statics**: at 8 Mbps, one 4 s GOP ≈ 4 MB — a 2 MB window can strand the seek target's keyframe, turning a slow success into a definitive 502.
- **Right fix: a longer static timeout, matched on both sides.** The backend kills ffmpeg at 15 s (server.rs:8124–8136 → 504) and the frontend aborts at 15 s (useVideoCardThumb.ts:548) — both apply to static and scrub alike. Statics are **one-shot per card** (no livelock risk from a longer deadline, unlike per-tick scrub), and they already have the 30/60/120 s recovery ladder. Raise statics to ~30 s on both sides (keep 15 s for scrub), so a contended static survives until the hover pass's share ebbs. Note (a) makes this *more* effective, not less: an honest 5 MB/frame charge throttles hover traffic within the first minute, freeing pipe share for the static retries.
- Secondary (optional, backend): persist the header window per message (the msg-84 P-D fix) — every static/scrub request re-probing an uncached header is pure re-spend; `/duration`'s 2 MB probe already demonstrates a smaller header read is viable, but that's a cache fix, not a window-size fix.

---

## Verdict summary

| Question | Verdict |
|---|---|
| 1. Fallback always pulls full 5 MB | **FALSIFIED** — early exit via generator drop on ffmpeg disconnect; frame times (0.6–2.4 s < 3.0 s full-window pacing floor) prove 1–4 MB typical |
| 1. Loop has explicit connection-drop handling | **FALSIFIED** — no explicit check (server.rs:1924–2092); early stop is structural (async_stream dropped by actix) |
| 2. Real session wire | **~150–260 MB** (pipe ceiling 262 MB; central ~200 MB) vs **46.5 MB charged** — under-count ≈ 4–5×; real rate 60–100 MB/min vs 30 MB/min budget |
| 2. `freed 4043 MB` ≈ wire | **FALSIFIED** — logical file extents (m.len()) from scattered writes; wire ≈ 1/20 of it; msg 84's wire never even persisted |
| 3. Policy | **(d) Hybrid**: (a) honest 5 MB charge now (incl. failure floor), (b) 2 MB scrub windows + `X-Thumb-Wire` real-bytes header later behind a flag |
| 4. Static uses same 5 MB max_bytes | **VERIFIED** (server.rs:7986–7990, one input_source for all /thumb) |
| 4. 2 MB static windows fix the 15 s timeouts | **FALSIFIED** — need-based reads + contention latency + -22 risk; raise the static timeout to ~30 s (backend :8124 and frontend :548) instead |

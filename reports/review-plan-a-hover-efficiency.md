# Adversarial review — 61ab7f8 (hover-preview efficiency) + fbf167f (netFetching progress line)

Fresh-eyes re-review (prior reviewer's analysis unavailable; full independent pass).
Scope: `git show 61ab7f8`, `git show fbf167f` on branch `dev`, plus live verification runs.

**Gates re-run at HEAD:** vitest `VideoScrub.test.tsx` **33/33 pass** · cargo `video_thumb` **18/18 pass** · `tsc --noEmit` **0 errors**.
**Empirical checks:** `touch_mtime` semantics replicated in a standalone Rust binary on this Windows host (same-size `set_len` DOES update mtime — the LRU read-touch works); filename-decomposition cases hand-traced; `git log -S` confirms bucket files never existed on disk before 61ab7f8.

## Summary verdict

| Severity | Count |
|---|---|
| P0 | 0 |
| P1 | 0 |
| P2 | 3 |
| P3 | 4 |
| NIT | 4 |

No correctness/data-loss bugs found. The three P2s are a visual-contract violation with a comment that contradicts the code, a tail-clamp whose precise component is mostly unreachable in practice, and a remaining hole in the "honest budget" goal. All F1/F4 race guards held up under adversarial tracing.

---

## 1. F1 — store-before-nonce-guard

**Claim: store leaks frames across cards (key mismatch).** — `useVideoCardThumb.ts:1244-1248`. **FALSIFIED.** `storeBucket(key, …)` and `persistScrubBucket(folderId, file.id, …)` both close over the same `key = thumbKey(folderId, file.id)` computed at `requestBucket` scope (line 1074). No cross-card path exists; two cards = two hooks = two keys.

**Claim: 'cancelled' outcome correctly does NOT store.** — `useVideoCardThumb.ts:1244`. **VERIFIED.** The store is gated on `outcome.kind === 'ok'`; `cancelled` (external abort mid-fetch, `fetchTierC` catch path line 620-625) never produces a dataUrl, so nothing to store. Correct.

**Claim: wasted disk writes for aborted-but-resolved fetches.** — `useVideoCardThumb.ts:1247`. **FALSIFIED (as a defect).** A fetch that resolved `ok` before the abort took effect has already paid the wire cost; persisting it is exactly the fix's intent (cache warming for the next hover). Not wasted.

**Corrupt-bucket re-store loop (adversarial extra):** `evictScrubBucket` (line 1036) deletes the bucket and the scrub-reset trigger aborts the in-flight fetch. The only re-store window would need a second concurrent fetch for the same card — impossible: the `scrubAborters` slot guard (line 1177) admits one fetch per card, queue-prune (1226-1228) removes queued same-card jobs, and the defer-retry timer's nonce check (1274) blocks stale re-enqueues. **FALSIFIED.**

## 2. F1 display race (late frame vs restored static)

— `useVideoCardThumb.ts:1251-1252`. **VERIFIED SAFE.** Display application sits behind BOTH `nonce !== fetchNonce.current` (every reset path — `onScrubEnd` 1356, scrub-reset 1136, unmount effect — increments the nonce) and `ctl.signal.aborted` (scrub-end aborts the shared per-key controller). Cross-instance case (two mounted hooks, same key): instance B's `onScrubEnd` aborts the shared `ctl`, which instance A's late frame trips via the abort guard. No path found where a late frame reaches `setDisplay` after restore. The F1 test (VideoScrub.test.tsx:460) pins this (regression → `calls` becomes 2 → fail).

## 3. F2' — wire budget honesty

**Header exposure under CORS.** — `server.rs:35-50` (`X-Thumb-Source` added to `STREAMING_CORS_EXPOSED_HEADERS`, applied at both `.expose_headers` sites 8019/8327). **VERIFIED.** Same mechanism as the already-working `X-Video-Duration`; frontend reads case-insensitively (`headers.get('x-thumb-source')`). Both `Ok` match arms carry the header (7942-7951).

**"The other tierCSpend.push site (~467) should get the floor."** — `useVideoCardThumb.ts:474`. **FALSIFIED (mischaracterized).** That site is `__seedTierCSpendForTests` — a test seam taking explicit bytes; the duration-probe path (`fetchDuration`, ~360-390) pushes nothing at all (see P3-4 below for the adjacent real gap).

**Charge code.** — `useVideoCardThumb.ts:585-589`. **VERIFIED** `max(blob.size, 512KB)` only when header === `'stream'`; cache-sourced frames charge blob size. Test (VideoScrub.test.tsx:527) pins the floor with a vacuous-pass guard (61st call must defer; blob-only accounting fails the `sawDefer` assertion).

**P2-3 (CONCERN): failed fetches still charge zero.** — `useVideoCardThumb.ts:566-576`. The charge runs only after `resp.ok` + blob. A 502/504 `/thumb` attempt ran ffmpeg against the `/stream` input (up to `max_bytes=5242880` pulled through the pipe) and charged **nothing**. The motivating log's tail bucket was exactly a 502. Per-card cooldowns (30s definitive) bound it, but ~20 failing cards ≈ 100MB/30min of unaccounted wire the 30MB/min budget never sees. The commit's "honest wire budget" goal stops at successful frames. Suggested: charge the floor (or a failure floor) on `!resp.ok` too.

**P3-1 (CONCERN): 512KB floor under-counts worst case ~10×.** The log itself (~60-100MB / 29 frames ≈ 2-3MB/frame vs 5MB cap) shows real per-frame cost can far exceed the floor; at 58 frames/min the "30MB/min" budget can permit ~150MB/min actual. The floor is documented as a minimum so this is a design compromise, not a defect — but the budget's bound on the protected resource is still soft.

## 4. F3 — tail-seek clamp

**Both durations absent → t unclamped.** — `server.rs:7861-7875`. **FALSIFIED as regression.** `duration_bound = 0.0` → `t = t_requested`, identical to pre-commit behavior when no duration was supplied. Note the new clamp is *tighter* than the old `d - 0.5` whenever a duration exists (0.98·d < d−0.5 for d > 25s), and marginally looser for d < 25s (0.98·2 = 1.96 vs 1.5) — harmless for bucket centers, which never approach the tail on short videos.

**Container vs video duration mismatch (bucket math).** — `server.rs:7861-7875` vs `useVideoCardThumb.ts:123-141`. **VERIFIED acceptable (visual-only).** Bucket count/times use the frontend (container) duration; tail seeks clamp to `min(video, container)·0.98`. Effect: when container > video, the last bucket(s) clamp to the same seek time → duplicate tail frames instead of 502s. That is the fix working; the alternative (renumbering buckets on video duration) would churn cache keys.

**Static thumb seek (10%).** — `useVideoCardThumb.ts:104-110`. **VERIFIED unaffected** — `duration*0.1` never approaches the tail clamp.

**P2-2 (CONCERN): the precise clamp is effectively one-shot and usually unreachable.** — `server.rs:7815-7845`. `probed_video_duration` is populated only on the durations-cache **miss** inside `/thumb`. Two real sequences defeat it:
1. Duration-less card (the primary beneficiary — self-uploaded files): `enqueueDurationProbe` fires at mount from every card state (`useVideoCardThumb.ts:1445/1459/1469`); `/duration` runs first and stores the **container** duration (`server.rs:7710-7717`). Every later `/thumb` — including the entire scrub pass — finds a cache hit → `probed_video_duration = 0.0` → clamp = `container·0.98` alone, forever (durations.json persists).
2. Listed-duration card: first `/thumb` probes and clamps precisely; every subsequent request (buckets 2..48) hits the cache and loses the video-stream bound.

The 0.98 heuristic alone fixes the observed msg-109 case (8054.8 → 7933, well inside the last decodable frame), but any container whose video track ends before 0.98·container (>2% trailing audio/tags) keeps 502ing on tail buckets with no self-heal. Suggested: persist `video_duration` (or `min(video, container)`) in durations.json instead of discarding it — `video_duration_probe` already runs `run_stream_probe` and throws `probed.video_duration` away.

## 5. F4 — filename collisions

**`rfind("_b")` on negative peer ids (`-456_42_b13.jpg`).** — `video_thumb.rs:79-88`. **FALSIFIED.** Folder keys are i64 stringifications (digits + optional leading `-`) and message ids i32 digits; the only `_b` in `{folder}_{msg}_b{idx}.jpg` is the real separator. `scrub_bucket_index_from_name("-456_42_b13.jpg")` → `Some(13)`. Safe by construction.

**`is_scrub_bucket_filename('home_108_b0.jpg')` vs msg id containing 'b'.** — **FALSIFIED.** `TelegramFile.id: number` (`types.ts:2`); msg ids can't contain letters. Static names `{folder}_{msg}.jpg` contain no `_b` at all. Prefix matching in `cmd_get_scrub_buckets` (740-746) can't cross-match either: `"-456_42_b"` never prefixes `"-456_425_b3.jpg"` (char 7 `_` vs `5`).

**bucket_idx > 47 from older runs.** — **FALSIFIED.** `git log -S` confirms disk bucket files were *introduced* by 61ab7f8 (SCRUB_MAX_BUCKETS=48 since the first scrub commit 2d6a497/309a0ce; nothing persisted buckets before). No legacy files can exist. Even if present, hydration stores by idx and the 64-per-card FIFO cap absorbs them.

**Cross-peer 'home' prefix.** — **FALSIFIED.** Search-view cards carry their real `folder_id` from `m.peer_id` (`fs.rs:2029`); `home` (folder_id None) is the single-peer root listing. Two peers can't both key to `home`.

## 6. F4 — command mechanics

**O(n) dir scan per first hover.** — `video_thumb.rs:723-765`. **VERIFIED acceptable.** One `read_dir` over ≤1000 entries (LRU cap) + name-prefix filtering, once per card per session, only matching files read. Sub-ms-to-few-ms on SSD; not per-tick.

**Vault gate on folder_id None consistent with cmd_get_video_thumb.** — `video_thumb.rs:495-499, 524, 705, 735, 782`. **VERIFIED.** All five commands share `vault_denied`; `None => false` (home never vault-denied) is uniform. Vault-locked hydration rejects → frontend `.catch` swallows → network fallback still works (and would equally fail the gate, correctly).

**Permission TOMLs match command names.** — **VERIFIED.** `permissions/autogenerated/cmd_get_scrub_buckets.toml` + `cmd_cache_scrub_bucket.toml` exist with correct identifiers; `build.rs:41-42`, `capabilities/default.json:62-63`, `lib.rs:558-559` all list both. Cargo tests parse them (18/18).

**Empirical: `touch_mtime` (read-touch for true LRU).** — `video_thumb.rs:301-307`. **VERIFIED.** A standalone Rust replica (`OpenOptions::write` + `set_len(same)`) on this Windows host updates mtime — re-run twice, stable. (Python's `truncate` does not, which is a Python artifact, not a Rust one.) Hydration genuinely refreshes LRU rank.

**P3-3 (CONCERN): shared LRU capacity is tight for buckets.** 1000-file / 20MB pool shared with statics; ~48 buckets/card at ~10-15KB ⇒ ~21-34 cards of preview, plus statics. Heavy scrub use evicts static thumbs of other cards (cards fall back to tier-B/tier-C). Documented tradeoff (skill notes "SAME LRU pool"), but the practical ceiling is ~2 dozen fully-cached preview cards.

## 7. F4 hydration races

**Quick leave during hydration → interval leak?** — `useVideoCardThumb.ts:1338-1348`. **FALSIFIED.** The `.finally` re-checks `hovering.current` (cleared synchronously by `onScrubEnd`); no `setInterval` is created after a leave.

**Hydration rejection (vault locked) → loop still starts?** — `useVideoCardThumb.ts:845`. **VERIFIED correct.** `.catch(() => {})` swallows; `.finally` marks hydrated; loop starts, network fills the gaps.

**Two rapid hovers during hydration window → double setInterval?** — `useVideoCardThumb.ts:823-825, 1341`. **FALSIFIED.** Second `onHoverStart` gets the immediate-return resolved promise; its `.finally` and the in-flight hydration's `.finally` are both guarded by `loopTimer.current !== null` — exactly one interval survives regardless of ordering.

**P3-2 (CONCERN): immediate-return doesn't wait for the in-progress hydration.** — `useVideoCardThumb.ts:823-825`. A re-hover landing inside the first hydration's IPC window gets `Promise.resolve()` *before* the disk data lands → the loop can dispatch a network fetch for a bucket the disk supplies milliseconds later. One wasted fetch, sub-50ms window, self-corrects via F1 store + nonce guard. Waiting on the in-flight promise (return the stored promise) would close it.

## 8. netFetching lifecycle (fbf167f)

**"Set-true runs before fetch dispatch but the job may sit QUEUED — line lights while queued?"** — `useVideoCardThumb.ts:1309-1313`. **FALSIFIED.** `setDisplay(netFetching: true)` is *inside* `guardedAttempt`, which executes only when the pool dispatches the job. While queued, nothing is set — the commit message's "set at pool dispatch" is accurate. (Queued ≠ on the wire; the line is honestly off while the job waits. A dimmed `pending` frame with no line during a busy-pool wait is a design choice, arguably a UX gap but consistent with the stated contract.)

**"Two cards share display state?"** — **FALSIFIED.** `display` is per-hook-instance `useState` (line 1096). The no-op guards (`prev.netFetching ? prev : …`) are per-instance idempotence, not cross-card coordination.

**"Straggler guardedAttempt re-sets true after restore, leaving the line stuck?"** — `useVideoCardThumb.ts:1317`. **FALSIFIED for a stuck state.** The only set-true is at job start; the `finally` only ever sets false, and it runs on every exit. A job that was *queued* when scrub-end hit will still run later (scrub-end doesn't prune the queue — only the next `requestBucket` does, line 1226-1228), setting true then false within a handful of microtasks (`fetchTierC`'s early `externalSignal.aborted` return at 534-539 fires before any network). React 18 batches those updates into one render — no visible flash. **NIT-4:** theoretical flash only if a render ever flushes between the microtasks; pruning queued jobs on scrub-end would make it structurally impossible.

**P2-1 (VERIFIED bug): defer-retries run with the line OFF, and the comment claims the opposite.** — `useVideoCardThumb.ts:1272-1276` vs `1309-1313`. The defer-retry timer enqueues the **raw** `attempt`, not `guardedAttempt` (`enqueueGeneration(…#r, attempt)` at 1275). The `guardedAttempt` comment says *"the timer re-enqueue path runs this too, so defer-retries keep the line lit"* — it does not. Consequence: whenever a scrub fetch paces out (300ms floor after another dispatch, or a 60s budget-drain defer), the actual wire fetch that follows runs with `netFetching` false — a real Telegram round-trip with no progress line, on a card showing a dimmed pending frame. Most visible after budget exhaustion (line dark for up to 60s + the subsequent fetch). Fix is one word (`attempt` → the guarded wrapper, or hoist the set/clear into `attempt` itself). Note the raw-attempt path also skips the slot release — harmless today because the slot was already released at the defer and the nonce check stops stale retries, but it's the same asymmetry.

**Restore paths force `netFetching: false` clobbering a live fetch?** — `useVideoCardThumb.ts:1283/1290/1297/1367/1139`. **FALSIFIED.** The forced-false sites fire from a job's own settle (`busy`/`retryable`/`failed` all come from the in-flight fetch itself) or from scrub-end (which aborts that fetch); the slot guard guarantees one fetch per card, so no concurrent live fetch exists to clobber.

## 9. Frontend tests — do they pin the fixes?

**F1 (VideoScrub.test.tsx:460).** **VERIFIED pins.** Hang-fetch → leave → release → re-hover asserts `calls === 1`; a store-after-guard regression makes the re-hover refetch (calls=2) and fail. Also implicitly covers the display-restore race (asserts `dataUrl` null after end before release).

**F2' (:527).** **VERIFIED pins the stream floor** — 61 direct `fetchTierC` drives, defer must occur exactly at the 61st (60 × 512KB = 30MB exactly); the `sawDefer` assertion is a real vacuous-pass guard (blob-only mutant fails it). **NIT-3:** the cache-sourced path (charge = blob.size) is claimed in the title/comment but never asserted — a mutant that always floors would still pass. One extra call with `x-thumb-source: 'cache'` asserting no defer would close it. Timing: fake timers freeze the 60s window; `__clearTierCGatesForTests()` per iteration is correctly scoped (pacing only, spends persist).

**F4 (:568).** **VERIFIED pins hydration + persistence + once-per-session** (disk buckets display with `fetchCalls === 0`, network bucket 2 fetches and persists with `bucketIdx: 2`, re-hover re-IPCs nothing). Gap: the hydration-**rejection** branch (vault locked → network fallback) is untested.

**netFetching (:496).** **VERIFIED pins the happy path** — lit while hung, off at settle, off for cached re-hover. Does not pin the defer-retry line-off bug (P2-1) or the queued-job drain — consistent with that bug shipping.

No timing-fragility concerns beyond the norm: `waitFor` + `advanceTimersByTimeAsync` with `shouldAdvanceTime: true`; the suite runs clean at 33/33 in 5.3s.

## 10. Rust tests — real edge coverage?

`video_thumb.rs:1117-1167`.

- `scrub_bucket_filenames_are_distinct_from_static` — **VERIFIED solid** for positives/home/round-trip/static-exclusion/durations.json. **NIT-2 (CONCERN):** negative peer ids are never run through `is_scrub_bucket_filename`/`scrub_bucket_index_from_name` — only through the purge-prefix test. Hand-analysis says negatives are safe (§5), but the exact function the question targets is unpinned; add `assert_eq!(scrub_bucket_index_from_name("-456_42_b13.jpg"), Some(13))`.
- `vault_purge_prefix_covers_bucket_files` — **VERIFIED**: iterates `[1, 100, -456]` and pins the `starts_with` coupling, including negative-id prefix `-456_`.
- `prune_counts_buckets_toward_the_same_bounds` — **VERIFIED adequate**: order-agnostic count assertion (2 remain of 3 at cap 2) pins that buckets count toward the shared bound; mtime-granularity ambiguity is moot because the assertion doesn't depend on eviction order.
- Untested: `cmd_get_scrub_buckets`'s prefix-scan as a unit (needs AppHandle — the pure helpers it composes are tested). Acceptable.

---

## Verified-good (adversarially attacked, held)

- F1 keying, cancelled-no-store, double-guarded display restore (incl. cross-instance via shared aborter).
- `X-Thumb-Source` CORS exposure (same list/mechanism as the live-proven `X-Video-Duration`).
- Hydration race trio: no interval leak on quick-leave, network fallback on rejection, no double interval on rapid re-hover.
- `touch_mtime` genuinely updates mtime on Windows (empirically replicated).
- All three new-command registration sites + TOMLs consistent; vault gating uniform across all five thumb commands.
- Filename scheme collision-free incl. negatives, `home`, digit-boundary prefixes; no legacy bucket files possible.
- Full gates green at HEAD (33/33 · 18/18 · tsc 0).

## P2/P3/NIT index

| # | Sev | Finding | Location |
|---|---|---|---|
| P2-1 | P2 | Defer-retry enqueues raw `attempt` — wire fetches run with progress line off; comment claims the opposite | useVideoCardThumb.ts:1275 (vs comment 1310-1312) |
| P2-2 | P2 | F3 video-stream clamp one-shot; `/duration` at mount pre-populates cache so duration-less cards never get the precise bound; tail-502 persists when video < 0.98·container | server.rs:7815-7845, 7710-7717 |
| P2-3 | P2 | Failed `/thumb` attempts (502/504) pull up to 5MB through /stream but charge the budget zero | useVideoCardThumb.ts:566-576 |
| P3-1 | P3 | 512KB floor under-counts real per-frame wire up to ~10× (log: 2-3MB/frame) — budget binds but doesn't cap real wire | useVideoCardThumb.ts:585-589 |
| P3-2 | P3 | Hydration immediate-return during in-flight IPC → second hover may fetch a bucket disk supplies ms later | useVideoCardThumb.ts:823-825 |
| P3-3 | P3 | Shared 20MB/1000-file LRU ≈ only ~21-34 cards of buckets; heavy scrub evicts static thumbs | video_thumb.rs (pool design) |
| P3-4 | P3 | Pre-existing, adjacent: `/duration` probes (2MB each ×3 ladder) are uncharged wire pulls | server.rs:7646+ |
| NIT-1 | NIT | `ScrubDisplayState.pending` is now write-only (spinner was its only consumer); doc comment stale | useVideoCardThumb.ts:986-988 |
| NIT-2 | NIT | No negative-peer-id case through `is_scrub_bucket_filename`/`scrub_bucket_index_from_name` | video_thumb.rs tests |
| NIT-3 | NIT | F2' test never asserts the cache-sourced (blob-size) charge path | VideoScrub.test.tsx:527 |
| NIT-4 | NIT | Queued scrub jobs survive scrub-end (drain later with microtask-level netFetching true→false; batched → invisible). Also `Retry-After` is absent from the CORS-exposed list (pre-existing; default cooldown equals the server's 1s so no behavior delta) | useVideoCardThumb.ts:1226-1228; server.rs:35-50 |

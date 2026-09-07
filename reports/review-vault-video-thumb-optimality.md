# Video-Grid-Thumbnails Spec — Design-Decision Optimality Review

**Spec reviewed:** `docs/specs/2026-09-07-video-grid-thumbnails-design.md` (DRAFT, dev branch)
**Date:** 2026-09-07 · **Method:** per-decision alternative enumeration vs locked §0 choices; every claim re-verified against live source (file:line) or the repo's own verified research (`docs/hover-preview-research-report.md`). Web research used for platform-convention checks (YouTube/Plex/Jellyfin/Drive thumbnail + duration-badge patterns, Telegram thumbnail generation docs).
**Scope:** READ-ONLY review; no source files touched.

---

## Summary table

| # | Decision | Verdict |
|---|---|---|
| D1 | Hybrid source (Telegram thumbs → ffmpeg /thumb) | **KEEP** (+ optional follow-up phase) |
| D2 | Backend ffmpeg /thumb for scrub frames | **KEEP** |
| D3 | Mouse-scrub hover model (buckets, throttle) | **CONDITIONAL** — spec's bucket math is self-contradictory |
| D4 | Disk persistence `{folder_key}_{message_id}.jpg` | **CONDITIONAL** — key must derive from the file, not the active view |
| D5 | IntersectionObserver + module-level queue | **CONDITIONAL** — add listing-time stripped-thumb extraction |
| D6 | Frontend yield-gate (playingFile/downloadQueue) | **KEEP** — because the backend semaphore is the real invariant |
| D7 | Top-bar info overlay for video cards | **CONDITIONAL** — duration belongs bottom-right |
| D8 | Constants (10s gate, q6, 228px, tier-1 size cap) | **CONDITIONAL** — three KEEP, one SWITCH (≤90px cap is wrong) |
| D9 | Spec gaps | Additions recommended (ranked list) |

---

### D1: Hybrid thumbnail source (Telegram thumbs → ffmpeg /thumb fallback) — VERDICT: KEEP

**Alternatives evaluated:**

**(a) Upload-time `.thumbnail()` attachment.** Verified: `InputMessage::thumbnail(Uploaded)` exists in grammers (`grammers-client/src/types/input_message.rs:283`; confirmed in the local cargo checkout `d07f96f`). All four upload sites today send `thumb: None` — `fs.rs:828` (`upload_file_inner`), `fs.rs:1212` (remote URL upload), `upload_drop.rs:266`, `public_channels.rs:1107`. Crucially, `upload_file_inner` always has the file **locally on disk** before upload (`fs.rs:708-741`, `ProgressReader::new(path)`; split uploads pipe through the same shared inner fn, `split_upload.rs:1872`), so an ffmpeg extraction at upload time costs ~100ms of local decode + a few-KB extra upload — negligible against a multi-GB upload. Every NoBuf-uploaded video would carry a server-side thumb from day one, making tier-1 always hit for self-uploaded content.
- **But:** it is additive, not substitutive — adopted folders, public channels, and foreign uploads still need the fetch path, so the hybrid must be built anyway.
- **Unknown that gates the value:** whether Telegram already server-generates thumbs for `force_file:false` documents (spec §1: "LIKELY but UNVERIFIED"). Telegram's own docs say "thumbnail generation for the file is supported server-side" (core.telegram.org/bots/api), and Telethon issue #1435 documents that client-attached thumbnails are the *reliable* path for videos in practice.
- **Recommendation:** do NOT add as a phase of this PR (scope). Add as a small follow-up phase gated on a 5-minute live verification: upload one video via NoBuf, inspect `Document.thumbs` in the response. If Telegram already generates them, skip entirely — zero benefit. If not, it's ~20 lines in `upload_file_inner` and converts the most common upload path to always-hit tier-1.

**(b) ffmpeg-only.** Every card = one ffmpeg spawn + 1-5MB GOP download over the rate-limited pipe (semaphore(2) + 250ms global throttle, FLOOD_PREMIUM_WAIT history per spec §1). 40 visible cards ≈ 40-200MB on first folder view. Strictly worse whenever Telegram thumbs exist (few KB, and stripped variants are zero-network). Reject.

**(c) WebCodecs client-side extraction.** This class of approach is already disproven in this repo: the client-side `MpegtsThumbnailPipeline` caused 8+ FLOOD_PREMIUM_WAIT events per hover session (hover-preview-research-report.md §3, logs 125-c/125-t); scaling it to N grid cards multiplies the damage. The surviving client-side pipeline (`TransmuxerThumbnailPipeline`, MKV via mediabunny+WebCodecs) only works on cached data (`OffsetCustomSource` is `cached_only=true`, report §4). Reject for grid use.

**Library-fraction consideration:** NoBuf personal drives skew heavily self-uploaded, but adopted folders and public channels (foreign content) are first-class features — the hybrid is the only design that serves both without the ffmpeg cost on the common path. **KEEP.**

---

### D2: Backend ffmpeg /thumb for card scrub frames — VERDICT: KEEP

**vs reusing the fmp4 keyframe/segment endpoints:**

- **The fmp4 endpoints are TS-only.** `/fmp4/init` reads the first 5MB and extracts PAT/PMT via `TsDemuxer` (hover report §4); `useMSEPlayer.ts:5291-5294` states it explicitly: "the backend fMP4 demuxer CANNOT parse Matroska (/fmp4/init 500s)". A grid must cover mp4/mkv/ts/avi/mov/webm — only ffmpeg demuxes all of them. Verified `/thumb` works fully uncached: it inputs the local cache file when complete, else the Range-seekable `/stream` URL (`server.rs:7658-7672`), fetching only moov + the GOP around t.
- **Per-frame cost is bounded and acceptable.** One ffmpeg spawn per frame (~100-350ms incl. decode, hover report §5c) — but frontend throttle (300ms, cap 2) + backend per-message 429 serialization (`server.rs:7638-7656`, `InflightGuard`) mean scrubbing can never spawn more than ~3/s.
- **Reusing the player's `Fmp4ThumbnailPipeline` per card is a non-starter:** each instance creates a hidden `<video>` + `MediaSource` + `SourceBuffer` (`useThumbnailExtractor.ts:1402-1452`) — 40 visible cards = 40 MSE stacks + 40 decode pipelines. The spec's `<img src>` swap is orders of magnitude lighter.
- Future note: for TS-heavy folders where the file is already cached, `/fmp4/segment` avoids the ffmpeg spawn — a legitimate micro-optimization later, but it can't be the default cross-container path.

**KEEP** — /thumb is the only universal, uncached-capable, client-cheap option.

---

### D3: Mouse-scrub hover model (40 buckets, nearest+exact, cap 2, 300ms) — VERDICT: CONDITIONAL (keep the model; the spec's bucket math is wrong as written)

**Alternatives evaluated:**

**(a) Preview-scrub via `<video>` + currentTime on the card.** Infeasible for NoBuf's content mix: `FormatDetector.ts:39-59` routes ts/m2ts/mts → mpegts.js (MSE), mkv/webm → client transmuxer, HEVC → `/remux`; and non-faststarted MP4s are a known handled problem class in this repo (`docs/non-faststarted_MP4s_implementation.md`). A plain `<video>` element works only for faststarted mp4 — a minority of Telegram library content (large movies are overwhelmingly mkv/ts). Plus per-card video elements carry decode + memory cost the img-swap design avoids. Reject.

**(b) YouTube-style storyboard/sprite.** One fetch serves all buckets (YouTube/Mux/Netflix gold standard, hover report §5a) — but generation reads the whole file via `/stream` (`sprite.rs:76-109`, ffmpeg over the stream URL) = exactly the 522MB-to-EOF FLOOD_PREMIUM_WAIT pattern the spec §2.3 correctly rejects. For **fully-cached** files, however, sprite generation is local-disk-only and cheap — a legitimate future enhancement (revive the dead sprite path for cached videos only). Not v1.

**The numbers:**

- **"40 buckets max" is FALSE as specified.** `bucketSec = clamp(duration/40, 0.75s, 4s)` yields exactly 40 buckets only for 30-160s videos. A 2h movie clamps bucketSec at 4s → **1800 buckets**, not 40. The 4s-granularity *behavior* is actually good (YouTube storyboard density is 2-10s per frame), but the spec text contradicts its own formula — an implementer reading "40 buckets max" will add a wrong cap and coarsen long-video scrubbing. Fix the spec text; keep the formula (drop only the misleading claim, or drop the 4s clamp if 40 really is the intent).
- **Bucket density for short videos is right:** cards are 140-280px wide (`FileExplorer.tsx:50-54`); 40 buckets = 3.5-7px per bucket ≈ mouse precision. No value in finer.
- **300ms min interval is right:** per-frame production cost is 100-350ms (hover report §5c) and Telegram's global API throttle is 250ms — initiating faster just queues. At 300ms + cap 2, sustained scrubbing tops out ≈ 3 fetches/s, which the semaphore absorbs when idle and the yield-gate pauses during playback.
- **Nearest-bucket instant + exact upgrade** is the correct two-tier UX (matches Cloudflare Stream's on-demand model, the closest analog per hover report §5a).

**CONDITIONAL:** keep the model; correct the bucket-math description before implementation.

---

### D4: Disk persistence `{folder_key}_{message_id}.jpg` in `thumbnails/video/` — VERDICT: CONDITIONAL (scheme right; key must derive from the file, not the active view)

**What's correct and verified:**

- **The separate `video/` subdir is required, not optional.** `cmd_get_thumbnail` scans `thumbnails/` non-recursively with `starts_with("{message_id}.")` (`preview.rs:223-241`). A subdir is invisible to that scan → no cross-contamination. Conversely, if video thumbs were dropped directly into `thumbnails/` as `{message_id}.jpg`, the image lookup could return a video's thumbnail for a colliding id. The spec got this right.
- **The folder_key prefix is necessary:** message_id is unique per *peer*, not globally; two folders (channels) can both contain message 500. Prefix disambiguates. ✓
- **Direct path construction beats the existing `starts_with` scan pattern** (O(1) vs O(n) dir scan per lookup — the existing image path is the anti-pattern, don't copy it).
- **Hash-of-both alternative:** opaque filenames, zero benefit at ≤20MB scale, hurts debuggability. Reject.

**The flaw:** `folder_key` derives from `activeFolderId`, which is **wrong in search view**. `Dashboard.tsx:128-130, 342-353` sets `activeFolderId = null` for search → key `"home"`. But `cmd_search_global` (`fs.rs:1934+`) returns files from *many* peers; two different videos with the same message id from different peers both key `home_{id}.jpg` → **the wrong thumbnail is displayed for one of them**. Spec edge case 16b only covers two cards for the *same* message, not this. Same class of bug the skill history warns about ("activeFolderId must sync for ALL view types").

**Fix (cheap — the data already exists):** `FileMetadata.folder_id` is populated per-file even in search results (`fs.rs:1984-1988` maps `m.peer_id` → channel/user/chat id), and the frontend spreads the whole object (`Dashboard.tsx:475`), so `file.folder_id` is present at runtime — the spec's `useVideoCardThumb` should key on `file.folder_id ?? activeFolderId` instead of the view-context `activeFolderId`. (If typed access is wanted, add `folder_id?: number | null` to `TelegramFile`, types.ts:1-9.) Belt-and-braces: fall back to `hash(message_id, file.size)` when both are absent.

**Two minors the spec glosses:** (1) "evict oldest" is only true LRU if reads touch mtime — say so; (2) tier-2 JPEGs arrive in the *frontend* over HTTP — persisting them needs a small save command (or route tier-2 through Rust), which the spec never specifies.

**CONDITIONAL:** keep the dir + prefix scheme; re-key from the file's own source.

---

### D5: IntersectionObserver + module-level queue — VERDICT: CONDITIONAL (keep the scheduler; kill the N× get_messages_by_id burst)

**Alternatives evaluated:**

- **react-query:** gives per-key cache/dedup but its concurrency model has no viewport-priority scheduling, and the codebase already has the module-queue pattern (frameBuffer). Reject.
- **Per-card self-scheduling:** no global cap → N simultaneous tier-1 fetches on folder open. Reject.
- **Backend batch command (`cmd_get_thumbs_batch`):** viable — `get_messages_by_id` accepts `&[i32]` (verified: `server.rs:941`, `fs.rs:1339`, `preview.rs:67,251`), so N ids resolve in ONE API call. This matters more than the spec acknowledges: `commands/mod.rs:125-137` documents `get_messages_by_id` as **UNCACHED and unthrottled, "contributes to FLOOD_PREMIUM_WAIT"** — the spec's per-card tier-1 command fires one such call per visible video on first view (100-video folder = 100 unthrottled API calls). `media_cache` (mod.rs:137) only helps repeat views.

**The better option the spec never considered:** `cmd_get_files` **already holds every Message object** — `iter_messages` (`fs.rs:1897-1928`) returns full media incl. inline `PhotoStrippedSize` bytes. Extracting and persisting stripped thumbs **at listing time** (write-behind tokio task) = **zero additional API calls** for the entire zero-network tier, and the listing can also expose `thumb_available: bool` in `FileMetadata` so thumbless videos skip tier-1 entirely (straight to /thumb). This dominates both the per-card command and the batch command for the stripped tier. The per-card lazy path remains correct for the network tier (Size/Progressive thumbs) and tier-2, where visibility-gating still saves bandwidth.

**IntersectionObserver itself is right:** the grid is virtualized (`useVirtualizer`, overscan 2, `FileExplorer.tsx:264-275`) — only ~visible+2 rows mount, so IO generation aligns exactly with what's rendered, and unmount-on-scroll naturally drains the queue (spec's "in-flight completes + caches" is the correct choice there).

**CONDITIONAL:** keep IO + module queue; add listing-time stripped-thumb extraction + `thumb_available` flag (or, minimum, the batch command) so first folder view doesn't burst unthrottled API calls.

---

### D6: Yield-gate via playingFile/downloadQueue state — VERDICT: KEEP

**vs backend-side gate (active_downloads count):**

The decisive fact: **the frontend gate is not the safety mechanism — the backend semaphore is.** Every `/thumb` ffmpeg pull goes through `/stream`, which pulls Telegram under semaphore(2) + 250ms global throttle (spec §1, verified architecture). Thumbnail generation therefore *cannot* cause FLOOD_PREMIUM_WAIT regardless of what the frontend believes. The frontend gate is a politeness/UX layer: "don't compete with active playback."

A backend gate (`active_downloads` map, `stream_cache.rs:310`; `streaming_active`, `:302`; `is_streaming`, `:1265`) would be more *complete* — it would also catch proactive prebuffer outliving the player, REST-API-triggered downloads (`api_routes.rs`), and vault-sync fetches, all of which bypass `playingFile`/`downloadQueue`. But it requires a new poll command or event stream, adds coupling, and buys only *latency avoidance* (worst case without it: scrub frames queue behind a prebuffer — slower hover, no disaster). That's over-engineering for v1 given the semaphore backstop.

**KEEP**, with one doc note: the spec should state explicitly that the gate is best-effort UX and the semaphore is the invariant, so a future contributor doesn't "harden" the wrong layer.

---

### D7: Top-bar info overlay for video cards — VERDICT: CONDITIONAL (defensible, but duration belongs bottom-right)

**The convention is overwhelming:** duration badge bottom-right of the thumbnail — YouTube (duration badge "always" bottom-right per thumbnail-design guides), Google Drive, Plex/Jellyfin posters, and Telegram's own video bubbles. Name goes below the card (Drive) or in a bottom overlay (NoBuf today: `FileCard.tsx:159-163`, with the bottom gradient already present at `:117`).

**Why the spec chose top — and it's a real constraint:** the bottom edge is occupied. The cache progress bar sits at `bottom-0` with its percentage label at `bottom-1 right-2` (`FileCard.tsx:143-157`), and the scrub overlay lives on the image. Top bar avoids all three collisions and doesn't fight the top-left checkmark (`:133`) / top-right hover actions (`:166`) which are z-10.

**The cost:** mixed grids (a folder with videos AND images) will show videos top-labeled and images bottom-labeled in the same view — inconsistent scan pattern, directly caused by the user's "don't touch image cards" constraint.

**Recommendation:** keep name+size at the bottom for video cards (consistency with images; the existing gradient + overlay already render there), and move ONLY the duration to a small bottom-right badge sitting just above the 3px cache bar — next to where the cache-percentage label already lives. That is the standard layout and reuses an occupied corner instead of inventing a new one. If the top-bar is kept anyway, it's not *wrong* — just nonstandard; ensure it stays under the z-10 controls.

---

### D8: Constants (10s gate, JPEG quality, 228px, tier-1 size cap) — VERDICT: CONDITIONAL (three KEEP, one SWITCH)

- **10s scrub gate — KEEP.** Below 10s there are too few distinct frames to scrub meaningfully; with the 0.75s bucket floor a 10s video gets 13 buckets. The static thumbnail still generates below the gate (correct — the gate is scrub-only).
- **JPEG quality `-q:v 6` (`server.rs:7699`) — KEEP.** mjpeg q6 at 228px ≈ 10-30KB per frame — right size for both network and the 20MB disk budget; matches the existing seekbar-preview output exactly.
- **228px width — KEEP (with eyes open).** Matches `THUMBNAIL_WIDTH` (`useThumbnailExtractor.ts:27`) and `/thumb`'s hard-coded width (`server.rs:7683`, no size param) — reuse with zero backend change. Trade-offs: spacious-density cards are 280px wide (`FileExplorer.tsx:53`) → 1.23x upscale (mild softness), and HiDPI Windows scaling (150-200%) undersamples further. Acceptable for v1; a `w=` query param on /thumb is the cheap future fix. Tier-1 Telegram thumbs (≤400px per the D8 cap fix below, 'm' ≈ 320px) are at or above card display size, so no quality mismatch between tiers at 140-280px card widths.
- **Tier-1 "largest PhotoSize::Size ≤ ~90px" (spec §2.2.3) — SWITCH.** This cap is backwards. Telegram video documents typically carry an 'm' PhotoSize around 320px; a ≤90px filter would *skip* it, find nothing, and drop to tier-2 ffmpeg — the expensive path — for exactly the videos that HAVE good thumbs. The download cost difference between a 90px and a 320px JPEG is a few KB (both trivial vs the 250ms-throttled pipe). Use: **largest Size/Progressive variant ≤ ~400px** (prefer closest to 320). This is the single most impactful constant fix in the spec.

---

### D9: What the spec misses entirely — additions recommended (ranked)

1. **Listing-time thumb extraction + `thumb_available` flag** (see D5) — the biggest efficiency win available: zero new API calls for the entire stripped tier, and thumbless videos skip a wasted tier-1 round-trip.
2. **Fade-in policy.** Spec is silent; an `<img>` popping in un-transitioned flickers against the purple icon. A 150-200ms opacity transition on first ready is one line — FileCard already uses framer-motion (`FileCard.tsx:1,89`).
3. **Tier-2 persistence mechanics.** Tier-2 JPEGs arrive in the frontend via HTTP; the spec says "disk-cache write-behind" but never says *who writes* — needs a small `cmd_cache_video_thumb(message_id, key, bytes)` or routing tier-2 through Rust. Unspecified = will be improvised during implementation.
4. **Read-touch for LRU.** "Evict oldest" is only LRU if cache hits update mtime. One sentence in §2.4.
5. **Audio future-proofing.** Telegram audio documents carry cover-art thumbs; the tier-1 command would work unchanged for them. Spec excludes audio (fine) but naming it `cmd_get_video_thumb` hard-codes the exclusion — name it media-thumb or leave a TODO.
6. **EXIF/rotation:** non-issue worth one spec line — ffmpeg auto-applies rotation metadata, Telegram server thumbs are pre-rotated, and `img.onerror → tier-2` already covers the rare bad stripped byte payload (spec 5b).
7. **Sprite-for-cached-files** (see D3b): legitimate future path; keep `sprite.rs` dead but don't delete it.
8. **Skip:** blurhash-style placeholders (stripped thumbs already are instant placeholders), next-folder prefetch (premature), animated hover for short videos (heavy, gated out anyway).

---

## Three most impactful recommendations

1. **Switch the tier-1 size cap from ≤90px to largest ≤400px (D8).** As written, the common case (videos with a 320px 'm' thumb) falls through to the expensive ffmpeg tier — the cap inverts the design's own cost model.
2. **Extract stripped thumbs at listing time in `cmd_get_files` + expose `thumb_available` (D5).** Eliminates the per-card `get_messages_by_id` burst — an UNCACHED, unthrottled API call per visible video (mod.rs:125-137) — the exact call pattern that historically caused FLOOD_PREMIUM_WAIT.
3. **Re-key the disk cache from per-file source, not `activeFolderId` (D4).** Search view (activeFolderId=null → "home") merges multi-peer results under one prefix; same message id from two peers collides and shows the wrong thumbnail — a correctness bug, not a tuning issue.

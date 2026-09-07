# Video Grid Thumbnails + Card Hover Scrub-Preview — Design Spec

Date: 2026-09-07 · Status: REV-2 (post 4-way adversarial review) · Branch: dev
Review reports: `reports/review-vault-video-thumb-{rust,frontend,edge,optimality}.md`

## 0. Scope (user-locked decisions, review-corrected)

| Decision | Choice |
|---|---|
| Thumbnail location | File grid cards only (FileCard in FileExplorer) |
| Click behavior | Unchanged — opens FastStreamPlayer (Dashboard.tsx:782→789) |
| Hover preview | Mouse-scrub: card width = video timeline, frames fetched as you scrub |
| Views covered | Main file browser grid (list mode FileListItem untouched). Search/public/chat share FileCard — in scope ONLY via `file.folder_id` threading (rev-2: else wrong thumbnails, see §2.5) |
| Thumbnail source | Hybrid: listing-time stripped-thumb extraction (zero API calls) → per-card Telegram thumb tier (few KB) → ffmpeg /thumb fallback (GOP-range download) |
| Info UI | User chose TOP bar: type icon + name left, duration + size right, translucent strip. Rev-2: renders in BOTH icon and thumb states; `pl-9 pr-20` clears the z-10 checkmark (top-left) and hover actions (top-right). Convention note: platforms put duration bottom-right (review D7) — top-bar kept per user choice, collision fixed instead |
| Duration gate | No scrub-preview for videos < 10s (static thumbnail still generates) |
| Yield to playback | ONE unified /thumb consumer pool (≤2 app-wide, generation + scrub combined); on playback start, in-flight tier-2/scrub fetches are AbortController-cancelled (not just paused); frontend gate is best-effort UX — the backend semaphore+300ms throttle is the invariant (review D6) |
| Persistence | Disk cache across restarts — in `app_cache_dir/video-thumbs/` (NOT `app_data_dir/thumbnails/`: that dir is wiped on every startup AND exit, lib.rs:385-395, 686-692 — rev-2 P0) |
| Scrub throttling | Bounded: bucket COUNT capped (nBuckets = min(48, ceil(duration/bucketSec)), bucketSec = clamp(duration/40, 0.75s, 4s)) — "40 buckets max" was arithmetically false for >160s videos (rev-2 P0); nearest-bucket instant → exact upgrade; 300ms min interval (matches backend MIN_API_CALL_INTERVAL_MS=300, server.rs:432); per-card bucket store capped 64 FIFO; restore-to-static on mouseleave + dragend + pointerdown |
| Generation trigger | Virtualizer mount/unmount (@tanstack/react-virtual, FileExplorer.tsx:5,264-270,415 — overscan 2 rows pre-generates, a feature). NO IntersectionObserver (redundant under virtualization). Generation is fire-and-forget into a deduped module queue (StrictMode-safe); only scrub fetches get AbortController |
| Generation pacing | Inter-generation delay 1.5s after any tier-2 (ffmpeg) result; rolling budget ≤30MB/min for tier-2 traffic; tier-1 (stripped/KB) is cheap enough to run un-paced through the 2-slot pool |

## 1. Current state (VERIFIED, file:line — corrected by review)

**Frontend:**
- FileCard.tsx:25-28 — thumbnail effect image-only (`isImageFile`); videos show purple FileVideo icon (FileCard.tsx:126, FileTypeIcon.tsx:19-23)
- Grid VIRTUALIZED: FileExplorer.tsx:5, gridVirtualizer overscan 2 (:268), only `getVirtualItems()` rows mount (:415), rows `contain: layout style paint` (:433) — unmount-on-scroll is why all caches/queues must be module-level
- FileCard.tsx:137 checkmark `absolute top-2 left-2 z-10`; :166 actions `top-2 right-2 z-10`; :159-163 bottom info overlay; :106 `aspectRatio 4/3` + object-cover; :93 draggable (dragend fires on source — WebView2 suppresses mouseleave during drag, webview2-html5-drag-pitfalls)
- FileCard props carry NO playback/queue state (FileCard.tsx:9-22) — yield-gate needs a new signal path (§2.5)
- main.tsx:6 — `<React.StrictMode>`: dev double-mount (mount→cleanup→mount)
- `documents-changed` is emitted by UPLOAD pipelines only (fs.rs:863-869, 1245-1249; upload_drop.rs:292-297); `cmd_delete_file` emits nothing (fs.rs:1280-1295) — deletion invalidation flows through react-query only
- `getStreamInfo()` — exported module-level cached getter ALREADY EXISTS (useDropStreamUpload.ts:20-28); returns `{base_url, token, alive}` (streaming.rs:583-600)
- `TelegramFile` type drops `folder_id` (types.ts:1-9) but the runtime object carries it from FileMetadata (fs.rs:1925, 1984-1988) — search results span multiple peers with `activeFolderId=null` → "home" (Dashboard.tsx:128-130, 342-353)
- Real module-level precedents: `cachedStreamInfo`/`liveDrops` (useDropStreamUpload.ts:20,41-42), one-listener registry (useSplitUpload.ts:347-350). The player's frameBuffer is NOT module-level (per-hook useRef, useThumbnailExtractor.ts:1881) — do not cite it as precedent
- Click chain: FileCard.tsx:65 → Dashboard.tsx:753 → 765 → 782 → 789 → MediaPlayer → FastStreamPlayer
- Split parts named `Movie.part01.mkv` (split_upload.rs:2509) — standalone messages, own thumbs naturally

**Backend:**
- `/thumb/{folder}/{message}?token=..&time=S&duration=D` (server.rs:7604) — **query param is `time`, NOT `t`** (Fmp4Query.time, server.rs:2019, consumed :7628; the `?t=` doc comment at :6334 is stale). Width hardcoded 228 (:7683). `-ss` before `-i`, single mjpeg frame q6, HDR tonemap via thumb_hdr_map, per-message 429+Retry-After (:7638-7647, keyed message_id only — cross-peer collision = spurious 429, absorbed by retry), 15s timeout kill_on_drop, Cache-Control 3600
- /thumb's /stream input uses `source_id=thumbnail` (isolates coordinator cancels, stream_cache.rs:825-880) but `max_bytes: None` (:7615-7619) — should append `&max_bytes=` to bound MKV tail reads (§2.2)
- /stream's Telegram fallback: semaphore acquire + throttle per chunk (server.rs:1772-1773); MIN_API_CALL_INTERVAL_MS = **300ms** (:432), not 250; scope = upload.GetFile loops only — `get_messages_by_id` is unthrottled (server.rs:918-919 says so explicitly)
- `TelegramState.media_cache: RwLock<HashMap<(i64,i32),(Media,u64)>>` (commands/mod.rs:137), key `(folder_key, message_id)`, folder_key = folder_id.unwrap_or(i64::MIN) (server.rs:916) — exists to eliminate unthrottled get_messages_by_id FLOOD contributions
- grammers DownloadIter does NOT auto-refresh stale file_reference (client/files.rs:103 TODO) — media_cache hits carry stale refs
- `app_data_dir/thumbnails/` is UNCONDITIONALLY WIPED on startup (lib.rs:385-395) AND on graceful exit (lib.rs:686-692) — because image thumbs are unbounded. `app_cache_dir/previews/` is the pruned-not-wiped precedent (preview.rs:9-10,12-39)
- Today's image thumbs: `app_data_dir/thumbnails/{message_id}.{ext}` — NO folder key (preview.rs:278), scan `starts_with("{id}.")` (:226) → pre-existing cross-peer collision bug (same class server.rs:903-907 fixed for streaming)
- Vault: `cmd_get_files` has NO vault gate (only cmd_search_global does, fs.rs:1951,1989); frontend conceals via filterHidden (VaultContext.tsx:55) + restore-bounce (Dashboard.tsx:246-299) + lock query-wipe (VaultContext.tsx:91-96); `hidden_ids_if_locked` (vault.rs:227) is the backend gate helper; /stream AND /thumb are both vault-blind (parity — both require token + navigation)
- `cmd_get_files` (fs.rs:1883) iter_messages returns FULL Message objects incl. inline stripped-thumb bytes — listing-time extraction needs zero extra API calls
- `FileMetadata` (models.rs:20) already carries folder_id + duration through to the frontend runtime object
- Tauri 2 ACL: every command needs its `allow-cmd-*` entry in `capabilities/default.json` (rev-2: "no change needed" was WRONG — invoke would be rejected at runtime)

**Telegram-side (scout-verified + rev-2):**
- `Document.thumbs: Option<Vec<PhotoSize>>` (generated_types.rs:10603); grammers `Media::Document.thumbs()` (media.rs:298-316); import path `grammers_client::types::photo_sizes::PhotoSize` (no root re-export)
- Stripped thumbs decode via PUBLIC trait `grammers_client::types::Downloadable::to_data()` → `Some(Vec<u8>)` JPEG (photo_sizes.rs:154-163; `StrippedSize::data()` itself is private — do not name it). Malformed payload returns `Some(vec![])` — must branch on emptiness, not Err (files.rs:95-99,168-172)
- `iter_download(&photo_size)`: Stripped/Cached/Path short-circuit to PreDownloaded (zero network, files.rs:158-177); Size/Progressive issue upload.getFile with `InputDocumentFileLocation{thumb_size}` (photo_sizes.rs:188-206)
- Document thumb set for videos ≈ `[Stripped("i"), Size("m", ~320×320)]` — a ≤90px filter matches nothing; target the "m" rung (largest ≤400px, prefer ≈320) (rev-2: inverted-cap bug)
- NoBuf uploads never attach thumbs (fs.rs:828,1212; upload_drop.rs:266; public_channels.rs:1107 — all `.document()`, thumb:None); Telegram probes videos server-side (force_file:false, fs.rs:824-828 comment) so server thumbs LIKELY for NoBuf uploads — unverified without live API
- `InputMessage::thumbnail(Uploaded)` exists (input_message.rs:267-288) — upload-time attachment is a viable FOLLOW-UP phase, not this PR (optimality D1)

## 2. Architecture

### 2.1 Data flow

```
cmd_get_files listing (fs.rs) ── NEW: for each video doc, extract Stripped thumb
  bytes inline (zero API calls) → write-behind tokio task → video-thumbs/ disk
  + FileMetadata.thumb_available: bool (false → frontend skips tier-1 entirely)
       │
FileCard mounts (virtualizer) → hook checks mem LRU[key] → disk (via cmd) → queue
  → unified pool (≤2 /thumb consumers app-wide; yields+aborts on playback)
    Tier A (listing-time): already on disk → done
    Tier B (per-card, thumb_available && disk miss): cmd_get_video_thumb —
      media_cache first (file_reference refresh on expiry) → iter_download
      (semaphore + throttle per chunk) — few KB
    Tier C (no thumbs / all failed): GET /thumb?time=...&max_bytes=5MB
       (ffmpeg GOP frame; 429/503/504/400 mapped per §3)
  → dataURL → <img> fade-in (150ms) → disk write via cmd_cache_video_thumb
       │
Hover (≥10s duration): bucket = quantized(mouseX); nearest cached bucket instant
  (dimmed 40% while exact pending) → exact upgrade via /thumb (same unified pool,
  300ms floor, latest-wins abort); restore-to-static on leave/drag/click
```

### 2.2 Backend changes (Phase 1)

**(a) Listing-time stripped extraction in `cmd_get_files`** (fs.rs, inside the existing media match): for `Media::Document` with video mime/ext, read `doc.thumbs()` inline — Stripped/Cached variant → `to_data()` JPEG bytes → spawn write-behind task to disk cache. Add `thumb_available: bool` to FileMetadata (true when any thumb variant exists — even if decode later fails, tier-C covers it). Zero additional API calls. Paginated listing already touches every message object.

**(b) New command `cmd_get_video_thumb`** (NEW MODULE `commands/video_thumb.rs` — spec-letter deviation from "preview.rs": that file is already 300+ lines and thumbnail extraction is a distinct concern; all 4 registration sites updated. Reviewer-approved deviation):
```rust
#[tauri::command]
pub async fn cmd_get_video_thumb(message_id: i32, folder_id: Option<i64>, app_handle, state, bw_state)
    -> Result<VideoThumbResult, String>
// { data_url: Option<String>, source: "cache"|"stripped"|"network"|"none" }
// ("cache" added post-review: the disk-hit tier needs its own label for
// Phase-2 debugging. Vault-gate error string is EXACTLY "Vault locked".)
```
1. VAULT GATE (rev-2): reject when `folder_id` ∈ `vault::hidden_ids_if_locked(...)` → Err("vault locked")
2. Disk cache read: `app_cache_dir/video-thumbs/{folder_key}_{message_id}.jpg` (key from the FILE's folder, §2.4) → hit = return
3. `media_cache` lookup `(folder_key, message_id)` → miss: `get_messages_by_id` (1 call, write back). On FILE_REFERENCE_EXPIRED error during download: re-fetch message once, overwrite cache entry, retry once (grammers won't refresh — files.rs:103)
4. `thumbs()` → Stripped/Cached: `to_data()`; branch on `!bytes.is_empty()` (malformed = `Some(vec![])`, not Err). Zero network.
5. Else largest Size/Progressive ≤400px (prefer ≈320 "m"): `bw_state.can_transfer(size)` gate → `iter_download(&photo_size)` with **semaphore acquire + throttle_api_calls per chunk** (the server.rs:1772-1773 pattern; do NOT copy preview.rs's bare download_media — it's a known violator)
6. No usable thumb → `{ data_url: None, source: "none" }` → frontend tier C
7. Write disk cache (atomic temp+rename) before returning

**(c) New command `cmd_cache_video_thumb(message_id, folder_id, jpeg_b64)`** — tier-C /thumb JPEGs arrive in the FRONTEND over HTTP; this persists them (rev-2 gap: spec previously never said who writes tier-2 to disk). Same vault gate + path scheme + LRU prune.

**(d) `/thumb` endpoint hardening** (server.rs): append `&max_bytes=5242880` to its /stream input URL (plumbing exists end-to-end, StreamQuery.max_bytes server.rs:375-377 — bounds MKV Cue-tail reads); fix the stale `?t=` doc comment (:6334). Optional width param `&w=` (228 default, cards up to ~316px spacious → request 320).

**(e) Vault lock wipe**: in the vault lock command path, delete `video-thumbs/{folder_key}_*` for hidden folder keys (backend knows ids at lock time; a JPEG frame is content — strictly worse than the filename-leak threat model vault.rs guards, fs.rs:1948-1950).

**(f) Registration (4 sites, rev-2)**: preview.rs definitions; commands/mod.rs pub use; lib.rs generate_handler; **capabilities/default.json += `allow-cmd-get-video-thumb` + `allow-cmd-cache-video-thumb`** + commit autogenerated tomls. Without the capabilities entry invokes are rejected at runtime (Tauri 2 ACL).

**(g) cmd_clean_cache**: add `app_cache_dir/video-thumbs/` wipe (user-initiated clean covers the new dir).

### 2.3 Why NOT sprite sheets / client-side pipelines (unchanged, review-confirmed)

sprite.rs reads the whole file via /stream (FLOOD pattern, optimality D3b confirms dead-but-keep for a future cached-only path). Client-side extraction (MpegtsThumbnailPipeline class) caused 8+ FLOOD_PREMIUM_WAIT per hover session (hover report §3). fmp4 endpoints are TS-only (useMSEPlayer.ts:5291-94: "backend fMP4 demuxer CANNOT parse Matroska") — /thumb's ffmpeg demuxes all containers.

### 2.4 Disk cache (rev-2)

- Path: `app_cache_dir/video-thumbs/{folder_key}_{message_id}.jpg` — app_CACHE_dir (pruned-not-wiped class, like previews/), NOT app_data_dir/thumbnails (wiped every startup+exit — rev-2 P0)
- **Key derives from the FILE's source peer**: `file.folder_id ?? activeFolderId ?? "home"` (optimality D4 + frontend P1: search view merges peers under activeFolderId=null → same message_id from two peers would collide and show the WRONG thumbnail). Add `folder_id?: number | null` to TelegramFile (types.ts) — runtime already carries it
- This also fixes the pre-existing image-thumb collision class (preview.rs:278 keys by message_id alone) for the video path; image path left as-is (pre-existing debt, not this PR)
- Writes: tier-A (listing-time, Rust side, direct), tier-B/C via cmd (b) / cmd (c). Atomic temp+rename
- Reads update mtime (LRU touch) — evict-oldest is then true LRU
- Prune: LRU at 20MB / 1000 files (thumbs 2-30KB each), prune_preview_cache shape (preview.rs:12-39)
- Scrub frames NOT persisted (memory only, §2.5)

### 2.5 Frontend: `useVideoCardThumb` hook + FileCard changes (rev-2)

**Keying invariant (frontend P0): EVERY cache/queue/dedupe key is the composite `{folderKey}:{messageId}` where folderKey = `file.folder_id ?? activeFolderId ?? 'home'`** — memory LRU (cap 200), `none`-result session cache, queue dedupe, per-card bucket store. Bare messageId collides across peers.

- **Generation**: fire-and-forget into the deduped module queue on mount; unmount only DETACHES the subscriber (StrictMode-safe: double mount = one queued generation per key; no abort of generation). Cleanup aborts only per-card SCRUB fetches
- **Unified consumer pool**: ONE pool of ≤2 /thumb consumers app-wide (generation tier-C + scrub combined — edge P1: 2+2=4 concurrent ffmpeg starves player cold-start). Pool slots release on fetch settle; queue dispatch checks pool before starting
- **Playback gate**: module-level signal `setPlaybackBusy(busy: boolean)` — Dashboard effect flips it (`playingFile !== null || downloadQueue.some(pending|downloading)`); on busy→true, the pool AbortController-cancels in-flight tier-C/scrub fetches (not just pause-dequeue); on busy→false, queue resumes. Zero re-renders, no prop drilling (frontend P1: no data path exists today)
- **Pacing** (edge P1): after any tier-C completion, next tier-C dispatch waits 1.5s; rolling window budget ≤30MB/min for tier-C (estimate bytes from response sizes; over budget → pause tier-C queue, tier-A/B unaffected)
- **streamInfo**: reuse exported `getStreamInfo()` (useDropStreamUpload.ts:20-28); check `alive` once — `alive:false` → tier-C disabled for session + single console.warn (no per-card retry storm)
- **documents-changed**: ONE module-level Tauri listener (useSplitUpload.ts:347-350 precedent), uploads-only (deletes emit nothing — stale entries harmless: ids not reused, card unmounts); invalidate LRU entries for the event's folder_id
- Tier-C defaults: `time` param (NOT `t`); t = clamp(0.1×duration, 1s, max(duration−0.5, 0)); duration missing → t=1 (edge P2: t=10 without duration param bypasses backend clamp → 502 on sub-10s videos); always pass `duration` when known (enables backend clamp :7631-7634); `max_bytes=5242880`
- **Scrub**: enabled when duration ≥ 10s AND duration present. `nBuckets = min(48, ceil(duration / bucketSec))`, `bucketSec = clamp(duration/40, 0.75s, 4s)` — COUNT capped (edge P0: clamping bucketSec alone gives 1800 buckets on a 2h movie = unbounded fetch cost). Quantize t to bucket index; setState only when the index CHANGES (mousemove otherwise re-renders at input-device frequency); nearest cached bucket renders instantly at 40% dim + blur while exact pending (edge NIT: never present a wrong-position frame un-dimmed); exact fetch = latest-wins single-slot per card (prior aborted), 300ms global scrub-initiation floor, unified pool slot
- **Per-card bucket store**: cap 64 buckets FIFO (frontend P2 — else long scrub sessions accumulate unbounded dataURLs; player precedent MAX_BUFFER_SIZE eviction, useThumbnailExtractor.ts:703-705)
- **Restore-to-static** (frontend P1): on mouseleave AND onDragEnd (piggyback existing prop FileCard.tsx:99-101 — WebView2 fires no mouseleave during native drag) AND pointerdown (click-to-play intent), display reverts to the static thumbnail
- **Failure marks are per fetch-kind** (edge P2): `static-failed` vs `scrub-cooldown(30s)` are separate; a 429 while the card's own static generation is in flight = WAIT (the sibling populates the disk cache), never fail; 503 (client offline) = retryable, not failed-for-session (disconnects are normal app events)

### 2.6 FileCard UI (surgical, rev-2)

1. Video cards: `<img>` fades in (150ms opacity, framer-motion already loaded FileCard.tsx:1) when ready; purple icon until then. Video branch never sets `thumbnailLoading` (spinner stays image-only)
2. **Top bar (user choice) renders in BOTH icon and thumb states** (frontend P2 — else generating cards lose the filename entirely): translucent dark strip at top, `pl-9 pr-20 px-3 pt-2 pb-1.5` horizontal padding clears the z-10 checkmark (top-2 left-2) and hover actions (top-2 right-2); small FileTypeIcon + name (truncate) left; duration (mm:ss) + size right. Bottom overlay + its gradient (FileCard.tsx:117,159-163) removed for VIDEO cards only; image cards untouched
3. Scrub display = img src swap only (no overlay element — edge 15's "scrub layer" language deleted; the real collision was the top bar, fixed above)
4. object-cover center-crop kept (grid layout unchanged); portrait 9:16 crops ~25% top/bottom — documented, accepted for v1 (frontend P2: full-AR handling = blurred backdrop variant, future)
5. Selection checkmark, cache-progress bar, hover actions, drag — untouched

### 2.7 Bandwidth accounting (documented decision, edge P2)

Tier-B KBs: gated via `can_transfer` + counted via `add_down`. Tier-C /stream bytes: NOT counted toward the daily limit — consistent with ALL /stream playback traffic (add_down call sites are commands/* only, never server.rs). Asymmetry accepted and documented: playback is the dominant uncounted class already; tier-C adds a bounded, paced, budget-capped increment (≤30MB/min). If the user wants tier-C counted later, record server-side in /thumb after ffmpeg completes (bytes = content-length served).

### 2.8 Testing strategy

Unit (vitest, pure logic, nobuf-vitest-testing conventions):
- Bucket math: nBuckets cap, bucketSec clamp, mouse-x→t quantization, 10s gate, duration-missing defaults (t=1)
- Composite keying: same messageId different folderKeys → distinct entries (the P0 collision regression test)
- Unified pool: ≤2 concurrent across generation+scrub combined; playback-busy cancels in-flight; resume on idle; 1.5s post-tier-C pacing; 30MB/min budget window
- StrictMode simulation: double mount → ONE queued generation (fire-and-forget dedupe); scrub abort on unmount
- Restore-to-static state machine: mouseleave/dragend/pointerdown → static
- Failure marks: per-kind; 429-wait-vs-fail; 503-retryable
- LRU: eviction order, read-touch, invalidation on documents-changed(folder_id)

Rust unit tests (preview.rs / fs.rs tests mods):
- Stripped-to-JPEG branch: `to_data()` empty-vec ≠ error; thumb_available derivation
- Size selection: given mock variants → picks largest ≤400 (regression: the ≤90 inversion)
- folder_key derivation incl. i64::MIN home sentinel; disk path; atomic write
- media_cache: hit/miss/expiry-refresh-retry flow (mock)
- Vault gate: hidden+locked folder → Err

Manual QA table (§5 phase gates):
1. Mixed folder → video cards fade in thumbs progressively (tier-A/B), no spinner on videos
2. ≥10s video hover → scrub follows mouse; frames dim-then-sharpen; leave/drag/click restores static
3. Play a video mid-generation → in-flight tier-C aborted (backend log shows cancelled /thumb), generation resumes after close; playback never starves (cold-start < 10s)
4. Restart app → video thumbs INSTANT from disk (the rev-2 P0 acceptance test)
5. thumb_available=false video (seeded) → straight to tier-C; backend log [THUMB] with max_bytes clamp
6. <10s video → no scrub, static only
7. Rapid full-card sweep on 2h movie → ≤48 buckets, ≤2 concurrent, 300ms+ spacing, budget holds (backend log)
8. Search a term matching videos from 2 different folders → each card shows ITS OWN thumb (composite-key acceptance)
9. Vault: hide folder with cached video thumbs → lock → video-thumbs entries for that folder gone from disk
10. Clean cache (settings) → video-thumbs dir emptied
11. HDR video first-view → thumb renders (flat until first play — documented, accepted); after playing once, regenerated thumb tonemapped
12. Sub-10s video with missing duration → static thumb at t=1, no 502 loop

### 2.9 Phase plan (phase-gated workflow: implement → fresh-eyes review → fix+test-pin → commit)

- **Phase 1 (Rust)**: cmd_get_files stripped extraction + thumb_available; cmd_get_video_thumb (vault gate, media_cache+refresh, semaphore+throttle, size selection); cmd_cache_video_thumb; /thumb max_bytes+w+doc-comment; vault-lock wipe; clean-cache update; 4-site registration; Rust unit tests
- **Phase 2 (frontend core)**: useVideoCardThumb (composite keys, module queue, unified pool, playback signal, pacing/budget, streamInfo reuse, one listener); FileCard img fade-in + video branch; vitest suite
- **Phase 3 (scrub)**: bucket math, dim-then-exact, restore-to-static, per-kind failure marks; vitest suite
- **Phase 4 (UI)**: top bar both-states + padding collision fix, duration/size format, bottom-overlay removal for videos
- **Phase 5**: full gates (tsc, vitest run, cargo test --no-default-features) + QA table with user

## 3. Edge cases (explicit, rev-2 merged)

| # | Case | Handling |
|---|---|---|
| 1 | Video has no Telegram thumbs | thumb_available=false (listing) → tier C directly |
| 2 | /thumb 429 (same-message serialization; note set is keyed message_id-only → cross-peer false-429 possible) | Scrub-during-own-generation = WAIT; otherwise retry once after Retry-After; per-kind failure mark |
| 3 | /thumb 504 (15s timeout) | static-failed or scrub-cooldown(30s), per kind |
| 4 | /thumb 502 (no frame) / 400 (zero-size) / any unlisted non-2xx | catch-all: failed-for-session, console.debug |
| 5 | Corrupt thumb JPEG (img onError) | Evict cache entry, one retry, then tier-C |
| 5b | Stripped decode returns `Some(vec![])` | Branch on emptiness (not Err) → next tier |
| 6 | Duration missing | No scrub; tier-C t=1 + no duration param (backend clamp needs it) |
| 7 | Duration < 10s | No scrub; static still generates |
| 8 | Massive folder (500 videos) | Virtualizer mounts ~20-40; unified pool 2; pacing+budget; progressive fill |
| 8b | Rapid folder switching | In-flight completes+ caches; remount re-queues; StrictMode-safe dedupe |
| 9 | Playback starts mid-generation | Pool ABORTS in-flight tier-C/scrub (not just dequeue-pause); resumes idle |
| 10 | Bandwidth limit hit | Tier-B gated by can_transfer → tier-C (documented uncounted class, §2.7) |
| 11 | Message deleted mid-generation | get_messages_by_id empty → Err → failed-for-session |
| 11b | FILE_REFERENCE_EXPIRED (stale media_cache) | Re-fetch message once, overwrite cache, retry download once, then tier-C |
| 12 | Split parts (Movie.part01.mkv) | Standalone messages — natural per-part thumbs |
| 13 | Public-channel / search / chat videos | Same FileCard; folderKey from file.folder_id (P1 fix — activeFolderId is wrong peer in search) |
| 13b | Vault locked | cmd gates on hidden_ids_if_locked; /thumb parity with /stream (token+navigation gated); lock wipes hidden folders' video-thumbs from disk |
| 14 | m4v/flv/wmv/mpg/mpeg/3gp/ogv extension gap; .ogg-is-audio | Out of scope (pre-existing classification debt, flagged); wasted-fetch risk noted for .ogg |
| 14b | HEVC 10-bit / HDR | tier-A/B JPEGs codec-independent; tier-C ffmpeg decodes anything; HDR thumb flat until first play (thumb_hdr_map populated by /remux only) — documented, accepted |
| 15 | Selection/hover-actions overlap | Top-bar pl-9 pr-20 clears both z-10 corners; QA row 2 |
| 16 | App quit mid-write | Atomic temp+rename; half-file evicted via onError on next read |
| 16b | Same message in folder + search views | Composite key {folderKey}:{messageId} — no collision, no cross-dedupe |
| 17 | cmd_clean_cache | Wipes video-thumbs dir (added) |
| 18 | Partially-cached video, hover in uncached region | /stream poll path adds ≤5s before bootstrap (server.rs:1692-96) — inside the 15s /thumb budget; tier-C latency 6-12s worst case, QA row bound; NOT fixed in v1 (keyframe-at reuse is TS-only) |
| 19 | Offline start / disconnect (503) | Retryable (not failed-for-session); reconnect re-queues |
| 20 | Vertical 9:16 video | object-cover center crop ~25% — accepted v1, documented |

## 4. Out of scope (explicit)

- FileListItem (list mode), player poster frame, PreviewModal video support, audio thumbs (command named video_thumb but tier-B logic is media-generic — TODO note), sprite-for-cached-files (future; keep dead code), extension-set unification, upload-time `.thumbnail()` attachment (follow-up phase, gated on one live-API check: upload a video, inspect Document.thumbs — if Telegram server-generates, skip entirely)

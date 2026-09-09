# Q5 findings: Telegram `video_thumbs` (MPEG-4 thumbnail track) for hover previews

Research date: 2026-09-09. Angle: can the server-side `Document.video_thumbs` track replace tier-C ffmpeg hover previews? All `generated_types.rs` / `generated_enums.rs` line refs are from `app/src-tauri/target/debug/build/grammers-tl-types-8135d7bcfd033bc3/out/` (same content in `…-b3d992d2561586c0`); vendored grammers source is `~/.cargo/git/checkouts/grammers-2861ac880138ee45/d07f96f/` — matches the pin `grammers-client = { git = "...", rev = "d07f96f" }` (app/src-tauri/Cargo.toml:23-26).

## 1. Schema facts (VERIFIED file:line)

**`Document.video_thumbs` exists in the generated TL types the app compiles against:**
- `generated_types.rs:10592` — TL def: `document#8fd4c4d8 flags:# … thumbs:flags.0?Vector<PhotoSize> video_thumbs:flags.1?Vector<VideoSize> dc_id:int attributes:Vector<DocumentAttribute> = Document`
- `generated_types.rs:10604` — `pub video_thumbs: Option<Vec<crate::enums::VideoSize>>` (public field on `tl::types::Document`; deserialized when flag bit 1 set, :10644-10646)
- Schema source of truth: `grammers-tl-types/tl/api.tl:519` in the d07f96f checkout.

**`VideoSize` struct shape (`generated_types.rs:58755` TL def; struct at :58758-58765):**
```rust
pub struct VideoSize {
    pub r#type: String,          // type string, e.g. "mp4" (value is server-chosen)
    pub w: i32,                  // Video width
    pub h: i32,                  // Video height
    pub size: i32,               // File size IN BYTES of the thumbnail track
    pub video_start_ts: Option<f64>,  // flags.0
}
```
- Enum variants (`generated_enums.rs:22091-22095`): `VideoSize::{Size, EmojiMarkup, StickerMarkup}` — only `Size` is the mpeg4 descriptor; the two `*Markup` variants are emoji/sticker profile-pic constructs and must be filtered.
- Official constructor doc (core.telegram.org/constructor/videoSize, fetched today): describes `videoSize` as *"An animated profile picture in MPEG4 format"*; `video_start_ts` = *"Timestamp that should be shown as static preview to the user (seconds)"*. Note the doc frames it around profile pictures — see §5.

**Fetch location type:**
- `generated_types.rs:16476-16484` — `inputDocumentFileLocation#bad07584 id:long access_hash:long file_reference:bytes thumb_size:string = InputFileLocation` (api.tl:65).
- **Official confirmation that VideoSize.type is a legal thumb_size** (core.telegram.org/api/files, fetched today): *"If downloading the thumbnail of a document …, thumb_size should be taken from the type field of the desired PhotoSize **/ VideoSize** of the photo; otherwise, provide an empty string."* — i.e. `thumb_size = video_size.r#type` (do NOT hardcode `"mp4"`; read the string from the document).
- `upload.getFile` constraints (same page): non-precise offset/limit must be divisible by 4KB, 1MB divisible by limit, part within one 1MB chunk — grammers' `DownloadIter` already satisfies these (`files.rs:31-33` MIN/MAX_CHUNK_SIZE = 4KB/512KB).

**Related but distinct:** `photo#fb197a65 … video_sizes:flags.1?Vector<VideoSize>` (generated_types.rs:37623/37634) is the profile-photo/story variant — not applicable to drive documents.

## 2. grammers-client does NOT map it (verified)

- `grep -rn "video_thumbs\|VideoSize"` over `grammers-client/src/` → **zero matches**.
- `Document::thumbs()` maps only the JPEG ladder: `types/media.rs:298-313` iterates `document.thumbs` (PhotoSize) only.
- `Downloadable for Document` (media.rs:410-425) uses `thumb_size: String::new()` (the full file).
- Precedent for a thumb-sized document location: `photo_sizes.rs:188-204` — `Size::to_raw_input_location()` builds `InputDocumentFileLocation { …, thumb_size: self.photo_type.clone() }` when `from_document` (vs `InputPhotoFileLocation` for photos). This is exactly the shape a video-thumb downloader needs.

## 3. Fetch-path feasibility — YES, cheap (~30-60 LOC)

1. **Raw TL is already in hand.** The listing paths destructure the raw document today: `commands/normal_chats.rs:673` (`if let Some(grammers_tl_types::enums::Document::Document(doc)) = &d.document`), `commands/fs.rs:1959-1963` (`has_thumbs_on_doc(&doc)`), and `video_thumb.rs:404-435` already maintains raw-TL twin helpers. `doc.video_thumbs` is one `.as_ref()` away at every such site.
2. **The download call is the existing tier-B machinery.** `client.iter_download(&target)` (video_thumb.rs:629) works on anything implementing `Downloadable` (`types/downloadable.rs:13-17`); `iter_download` consumes `to_raw_input_location()` (client/files.rs:158-176). A ~15-line local struct `VideoThumbTarget(tl::types::Document, String)` implementing `Downloadable` → returns `InputDocumentFileLocation { id, access_hash, file_reference, thumb_size: <VideoSize.type> }` gets, for free:
   - FILE_MIGRATE (303) DC redirection + `AUTH_KEY_UNREGISTERED` re-auth: handled inside `DownloadIter::next` (client/files.rs:123-131) — a bare `client.invoke(upload::GetFile…)` (client/net.rs:90) would NOT get the migrate loop;
   - the app's semaphore + 300ms throttle + bandwidth-gate pattern (video_thumb.rs:619-633);
   - the FILE_REFERENCE-expiry refetch-and-retry loop precedent (video_thumb.rs:645-683) — the file_reference comes from the same message, so the same staleness risk and same fix apply.
3. **Size is known before download** (`VideoSize.size`), so a budget gate (e.g. skip tracks >256KB) is trivial — same `bw_state.can_transfer` pattern as video_thumb.rs:624.
4. **Cache** in the existing `video-thumbs/` LRU pool under a distinct suffix (the `_b{idx}` scrub-bucket precedent, video_thumb.rs:69-88) — one file per message, not per frame.

## 4. Decode feasibility — YES, fully local

- The track is a self-contained MP4 (that is the whole point of the "mp4" type). Once cached on disk, `ffmpeg -ss <t'> -i track.mp4 -frames:v 1` extracts a frame at **zero Telegram cost**. The app already ships/resolves ffmpeg (4-tier resolution, `ffmpeg_util.rs:1-24`, `ffmpeg-sidecar = "2.5"` in Cargo.toml:51) and already runs local frame extraction for cached files.
- Timestamp mapping: hover bucket time `t` (frontend `scrubBucketTime`, useVideoCardThumb.ts:136-138) → track time `t'` requires knowing (a) the track's coverage/duration and (b) `video_start_ts` semantics (offset of the track relative to the original, or just the poster-frame hint). Neither is documented for document thumbs (§5, §7) — the math is trivial once (a)/(b) are measured, but they are LIVE unknowns.
- Marginal cost per extra frame: local CPU only. Compare tier C: minimum 512KB wire charged per stream-sourced frame (`THUMB_WIRE_FLOOR_STREAM_SRC`, useVideoCardThumb.ts:44-49), with real big-MKV seeks costing 250KB-2MB tail reads each (digest line 31); 48 buckets/card ⇒ **≥24MB wire per hovered card today vs a one-time ~10-60KB (size-gateable) track**.

## 5. Who gets video_thumbs — the decisive UNKNOWN (code says: don't assume)

What IS provable:
- The TL changelog (fetched from core.telegram.org today): layer **114 – "Video thumbs for GIFs"**; layer 116 – "Group Stats, Profile Videos" (the profile-photo `video_sizes` use). The constructor doc describes videoSize as an *animated profile picture* format. I.e. the documented origin of `Document.video_thumbs` is **GIF/animated-document previews** (the low-res rendition shown while a GIF loads), not general video art.
- The field is `flags.1?` — optional; absence is the norm for arbitrary documents. No schema comment promises generation for any class of upload.
- NoBuf uploads: `InputMessage::document()` sends `force_file:false`, `thumb:None`, attributes = `[Filename]` only (grammers input_message.rs:231-251). Whatever `DocumentAttributeVideo`/thumbs appear were added server-side. The app's own comments record that **self-uploaded videos come back WITHOUT `DocumentAttributeVideo`** (fs.rs:1959-1961 "self-uploaded videos (no DocumentAttributeVideo)"; video_thumb.rs:112-113) — the fs.rs:833-836 note only says `.document()` *avoids forcing* the strip that `.file()`'s `force_file:true` causes; it does not make the server process the file as playable video.
- Inference (strong, not proof): no `DocumentAttributeVideo` ⇒ the server did not process the upload as a playable/streaming video ⇒ the same processing pipeline that would mint a JPEG ladder or an mpeg4 thumb track likely didn't run. For 1.3-1.9GB MKV/TS self-uploads, server-side full-timeline mpeg4 preview generation is implausible.

What is NOT provable from code: whether NoBuf self-uploads (mkv/ts/mp4), third-party mobile uploads, or adopted-channel videos carry `video_thumbs` in practice. That is a 20-minute live audit (§7).

## 6. Risk list

1. **Presence risk (primary):** `video_thumbs` may be absent on the exact content that storms (self-uploaded big MKV/TS). Then this ships as dead code for the primary use case. Counter-evidence in §5 is strong but indirect.
2. **Coverage risk:** even when present, the track may be a short snippet (GIF-load preview) rather than a full-timeline rendition — hover scrub at arbitrary positions would then be unservable from it (only a small animated segment + poster frame).
3. **`video_start_ts` semantics risk:** documented only for profile videos ("timestamp shown as static preview"); for document thumbs it could be an offset into the original, a poster hint, or absent. Wrong math = frames at wrong positions.
4. **Variant filtering:** must handle `EmojiMarkup`/`StickerMarkup` enum variants (they appear in `Photo.video_sizes`, not expected on documents, but the code must not panic/unwrap).
5. **file_reference staleness:** identical to tier B today; the existing retry pattern covers it.
6. **FLOOD_PREMIUM_WAIT:** one extra small download per document on hover — same profile as tier B, bounded by `VideoSize.size` gate; negligible if cached.
7. **Windows/locks:** one atomic file per message (`write_thumb_atomic` precedent) — no new lock class.

## 7. Live-API-check list (all cheap, one script over a real folder)

1. Self-uploaded MKV/TS via `.document()` (force_file=false, no client thumb): is `video_thumbs` present? (expected: **no** — this is the go/no-go for the primary use case)
2. Self-uploaded MP4 (H.264/AAC) via the same path: present?
3. Third-party mobile-uploaded playable videos saved into NoBuf folders / adopted channels: present? record `type` string (expect `"mp4"`), `w/h/size`, `video_start_ts`.
4. Positive control: a GIF/animated document — expect `video_thumbs` with type `"mp4"`.
5. For any present track: fetch it, `ffprobe` duration/fps/frame-count — full-timeline rendition vs snippet (decides scrub viability, §6.2).
6. `video_start_ts` observed values vs original duration — infer offset semantics.
7. Confirm `upload.getFile` accepts `thumb_size=<VideoSize.type>` without LOCATION_INVALID (docs say it's legal; one real call confirms).

## 8. Cost/benefit vs tiers A/B (per hover frame)

| Path | Wire cost | Frames | Notes |
|---|---|---|---|
| Tier A (stripped inline) | 0 | 1 static | already runs at listing (fs.rs:1909-1931) |
| Tier B ('m' JPEG) | few KB one-time | 1 static | already implemented (video_thumb.rs:607-691) |
| Tier C (/thumb ffmpeg range) | ≥512KB/frame, 250KB-2MB+ per seek on big MKV; ≥24MB per 48-bucket card | any | the storm's fuel |
| **video_thumbs track** | **~10-60KB one-time (size-gated), 0/frame after** | as many as the track contains | only if present; coverage unknown |

If present, the track strictly dominates tier C for that document (~2-3 orders of magnitude wire reduction) and beats tier B for scrub (B is 1 frame). If absent, it contributes nothing — tiers A/B/C must all survive regardless, so this can only be an **additional conditional tier (call it B.5), never a replacement** of C.

## 9. Verdict

**Technically feasible end-to-end; do NOT build before the live audit.** Schema and fetch path are proven and cheap (~30-60 LOC on existing tier-B rails, full FILE_MIGRATE/auth handling inherited). Decode is proven and free. But the pivotal premise — that Telegram generates `video_thumbs` for the videos NoBuf actually shows (own MKV/TS uploads) — is unverified with strong contrary signal (no `DocumentAttributeVideo` on those same documents ⇒ server didn't process them as playable video; layer-114 scope is GIF previews; constructor docs frame VideoSize as profile-picture format). Recommendation: run the §7 audit first (one session, no product code); if present on a meaningful share of real folder content AND full-timeline, implement as tier B.5 with A/B/C intact. This is orthogonal to — and lower priority than — the Q7 coalescing fixes, which address the storm regardless of thumb source.

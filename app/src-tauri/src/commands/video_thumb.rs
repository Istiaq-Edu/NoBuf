//! Video grid-thumbnail backend (spec: docs/specs/2026-09-07-video-grid-thumbnails-design.md).
//!
//! Three-tier thumbnail source for video FileCards:
//!   Tier A — listing-time: `cmd_get_files` extracts inline `PhotoStrippedSize`
//!            bytes (zero network) and writes them to the disk cache.
//!   Tier B — on-demand: `cmd_get_video_thumb` serves the disk cache, else
//!            fetches the document's small `PhotoSize` thumb via iter_download
//!            (semaphore + rate-limited, media_cache'd).
//!   Tier C — fallback: the frontend hits the existing ffmpeg `/thumb` HTTP
//!            endpoint (any container, uncached-capable) and persists the JPEG
//!            via `cmd_cache_video_thumb`.
//!
//! Disk cache lives in `app_cache_dir()/video-thumbs/` — NOT
//! `app_data_dir()/thumbnails/`, which is wiped on every startup AND exit
//! (lib.rs [STARTUP-CLEANUP] + RunEvent::Exit) making persistence impossible
//! there. `previews/` is the pruned-not-wiped precedent.

use tauri::State;
use tauri::Manager;
use grammers_client::types::Media;
use grammers_client::types::Downloadable;
use base64::{Engine as _, engine::general_purpose};
use crate::TelegramState;
use crate::bandwidth::BandwidthManager;
use crate::commands::utils::resolve_peer;
use crate::commands::vault;
use std::collections::HashMap;
use std::sync::Mutex as StdMutex;

/// LRU bounds for the video-thumb disk cache (prune_preview_cache shape).
const VIDEO_THUMB_MAX_FILES: usize = 1000;
const VIDEO_THUMB_MAX_TOTAL_BYTES: u64 = 20 * 1024 * 1024;

/// Largest network thumb we will download (Telegram's document thumb ladder
/// tops out at the ~320px "m" rung; the ~800px "x" rung belongs to photos).
/// Spec D8: the earlier ≤90px cap skipped the "m" rung entirely.
const MAX_THUMB_WIDTH: i32 = 400;

// ---------------------------------------------------------------------------
// Pure helpers (headless-testable)
// ---------------------------------------------------------------------------

/// Disk-cache directory. `app_cache_dir` (survives restarts), NOT
/// `app_data_dir/thumbnails` (wiped on startup+exit by lib.rs).
pub fn video_thumb_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e: tauri::Error| e.to_string())?
        .join("video-thumbs");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Disk-cache filename: `{folder_key}_{message_id}.jpg`. folder_key is the
/// FILE's source peer id ("home" sentinel for None) — message_id is unique
/// only per peer, so the prefix is what prevents cross-peer collisions
/// (search view merges multiple peers under one listing).
pub fn video_thumb_filename(folder_id: Option<i64>, message_id: i32) -> String {
    let folder_key = folder_id
        .map(|id| id.to_string())
        .unwrap_or_else(|| "home".to_string());
    format!("{}_{}.jpg", folder_key, message_id)
}

/// Disk-cache filename for a scrub-bucket frame (F4): `{folder_key}_{message_id}_b{idx}.jpg`.
/// Same directory + LRU pool as static thumbs; the `_b{idx}` suffix keeps the
/// two classes distinct and the `{peer}_` purge prefix covers both (starts_with).
pub fn scrub_bucket_filename(folder_id: Option<i64>, message_id: i32, bucket_idx: u32) -> String {
    let folder_key = folder_id
        .map(|id| id.to_string())
        .unwrap_or_else(|| "home".to_string());
    format!("{}_{}_b{}.jpg", folder_key, message_id, bucket_idx)
}

/// Full disk path for a scrub-bucket frame.
pub fn scrub_bucket_path(
    app: &tauri::AppHandle,
    folder_id: Option<i64>,
    message_id: i32,
    bucket_idx: u32,
) -> Result<std::path::PathBuf, String> {
    Ok(video_thumb_dir(app)?.join(scrub_bucket_filename(folder_id, message_id, bucket_idx)))
}

/// True when a cache filename is a scrub-bucket frame (vs static thumb /
/// durations.json). Pure — pinned by tests.
pub fn is_scrub_bucket_filename(name: &str) -> bool {
    // Must end in _b{digits}.jpg — static is {folder}_{msg}.jpg (no _b), so the
    // separator pattern cannot collide: msg ids are digits only.
    if let Some(stem) = name.strip_suffix(".jpg") {
        if let Some(bpos) = stem.rfind("_b") {
            let digits = &stem[bpos + 2..];
            return !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit());
        }
    }
    false
}

/// Extract the bucket index from a scrub-bucket filename. None when not a
/// bucket filename. Pure — pinned by tests.
pub fn scrub_bucket_index_from_name(name: &str) -> Option<u32> {
    if !is_scrub_bucket_filename(name) {
        return None;
    }
    let stem = name.strip_suffix(".jpg")?;
    let bpos = stem.rfind("_b")?;
    stem[bpos + 2..].parse().ok()
}

// ─── Persisted duration store ─────────────────────────────────────────────
// Discovered durations (self-uploaded videos lack DocumentAttributeVideo,
// so the Telegram listing reports null) survive restarts via a sidecar
// JSON in the same app_cache_dir. Keyed "{folder_key}:{message_id}" —
// message ids are unique per peer only (the same collision class the
// thumb filenames guard against; the old server.rs in-memory map keyed
// bare message_id and could cross-contaminate peers).

/// In-memory mirror of durations.json: composite key → seconds.
static DURATION_CACHE: std::sync::OnceLock<StdMutex<HashMap<String, f64>>> = std::sync::OnceLock::new();
/// Process-global AppHandle for the actix server thread (no Tauri context
/// there) — set once at startup, same pattern as upload_drop::UploadDeps.
static DURATION_APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

/// Set the global AppHandle used by server.rs duration persistence (call
/// once at startup, before the streaming server starts).
pub fn set_duration_app_handle(app: tauri::AppHandle) {
    let _ = DURATION_APP.set(app);
}

fn duration_app() -> Option<&'static tauri::AppHandle> {
    DURATION_APP.get()
}

fn duration_cache() -> &'static StdMutex<HashMap<String, f64>> {
    DURATION_CACHE.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn duration_key(folder_id: Option<i64>, message_id: i32) -> String {
    let folder_key = folder_id
        .map(|id| id.to_string())
        .unwrap_or_else(|| "home".to_string());
    format!("{}:{}", folder_key, message_id)
}

/// P2-2 fix (review): the video STREAM's own duration (tighter than the
/// container's — MKV format duration includes trailing audio/tags). Stored
/// as a `v:`-prefixed entry in the same durations.json map: no schema break,
/// old files read fine (their v: entries are simply absent), and the flat
/// f64 map stays f64 (no nested serde change).
fn video_duration_key(folder_id: Option<i64>, message_id: i32) -> String {
    format!("v:{}", duration_key(folder_id, message_id))
}

fn durations_json_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    // FIX (2026-09-11): durations are METADATA, not content — they must
    // survive cache wipes (user "Clean Cache", logout hygiene) and the
    // thumb-dir LRU/prune machinery. They previously lived INSIDE
    // video-thumbs/, so every wipe destroyed days of learned durations.
    // New home: app_data_dir/durations.json (beside settings). A legacy
    // file inside video-thumbs/ is migrated on first access.
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e: tauri::Error| e.to_string())?;
    let new_path = data_dir.join("durations.json");
    let legacy = video_thumb_dir(app).ok().map(|d| d.join("durations.json"));
    if let Some(legacy) = legacy {
        if legacy.exists() {
            if !new_path.exists() {
                // One-time migration: move, don't copy — the legacy location
                // must die so future wipes can't resurrect the split state.
                if std::fs::rename(&legacy, &new_path).is_err() {
                    if let Ok(bytes) = std::fs::read(&legacy) {
                        let _ = std::fs::write(&new_path, bytes);
                    }
                }
            } else if let (Ok(new_meta), Ok(old_meta)) = (new_path.metadata(), legacy.metadata()) {
                // A legacy file NEWER than the migrated one means an old
                // binary wrote it after the migration copied (observed
                // live: running app.exe kept writing the legacy path while
                // the rebuilt binary hadn't restarted yet). Merge: keep the
                // legacy's entries where they're the only source of truth
                // (per-key, legacy wins — it has the fresher writes).
                let newer_legacy = old_meta.modified().map(|t| t > new_meta.modified().unwrap_or(t)).unwrap_or(false);
                if newer_legacy {
                    if let (Ok(new_text), Ok(old_text)) = (std::fs::read_to_string(&new_path), std::fs::read_to_string(&legacy)) {
                        let mut merged: std::collections::HashMap<String, f64> = serde_json::from_str(&new_text).unwrap_or_default();
                        if let Ok(old_map) = serde_json::from_str::<std::collections::HashMap<String, f64>>(&old_text) {
                            for (k, v) in old_map {
                                merged.insert(k, v);
                            }
                        }
                        if let Ok(text) = serde_json::to_string(&merged) {
                            let _ = std::fs::write(&new_path, text);
                        }
                    }
                }
            }
            // Sweep the legacy file on every access until it's gone (the
            // initial remove can fail transiently on Windows when a reader
            // holds the handle). Harmless when already absent.
            if new_path.exists() {
                let _ = std::fs::remove_file(&legacy);
            }
        }
    }
    Ok(new_path)
}

/// Load durations.json into the in-memory map (once per process; missing
/// or malformed file = empty map, never an error).
pub fn load_durations(app: &tauri::AppHandle) {
    let Ok(path) = durations_json_path(app) else { return };
    let Ok(text) = std::fs::read_to_string(&path) else { return };
    let Ok(map) = serde_json::from_str::<HashMap<String, f64>>(&text) else {
        let _ = std::fs::remove_file(&path); // corrupt — start fresh
        return;
    };
    let mut cache = duration_cache().lock().unwrap();
    if cache.is_empty() {
        *cache = map;
    }
}

/// Look up a cached duration (None when unknown or not yet loaded).
pub fn cached_duration(folder_id: Option<i64>, message_id: i32) -> Option<f64> {
    duration_cache()
        .lock()
        .ok()
        .and_then(|m| m.get(&duration_key(folder_id, message_id)).copied())
}

/// Look up the cached VIDEO-STREAM duration (None when unknown). P2-2: lets
/// the /thumb tail clamp keep the precise per-stream bound on every request,
/// not just the cache-miss probe that first discovered it.
pub fn cached_video_duration(folder_id: Option<i64>, message_id: i32) -> Option<f64> {
    duration_cache()
        .lock()
        .ok()
        .and_then(|m| m.get(&video_duration_key(folder_id, message_id)).copied())
}

/// Record the video-stream duration (best-effort, same atomic write).
pub fn store_video_duration_global(folder_id: Option<i64>, message_id: i32, seconds: f64) {
    let key = video_duration_key(folder_id, message_id);
    {
        let mut cache = duration_cache().lock().unwrap();
        if cache.get(&key).copied() == Some(seconds) {
            return;
        }
        cache.insert(key, seconds);
    }
    if let Some(app) = duration_app() {
        let Ok(dir) = video_thumb_dir(app) else { return };
        persist_durations(&dir);
    }
}

/// Record a discovered duration and persist (best-effort, atomic write).
pub fn store_duration(app: &tauri::AppHandle, folder_id: Option<i64>, message_id: i32, seconds: f64) {
    let key = duration_key(folder_id, message_id);
    {
        let mut cache = duration_cache().lock().unwrap();
        if cache.get(&key).copied() == Some(seconds) {
            return; // already recorded — skip the disk write
        }
        cache.insert(key, seconds);
    }
    let Ok(dir) = video_thumb_dir(app) else { return };
    persist_durations(&dir);
}

/// Write the duration snapshot to `dir/durations.json` (atomic tmp+rename;
/// testable without an AppHandle).
fn persist_durations(dir: &std::path::Path) {
    let map: HashMap<String, f64> = duration_cache().lock().unwrap().clone();
    let tmp = dir.join("durations.json.tmp");
    if let Ok(text) = serde_json::to_string(&map) {
        if std::fs::write(&tmp, text).is_ok() {
            let dest = dir.join("durations.json");
            let _ = std::fs::remove_file(&dest);
            let _ = std::fs::rename(&tmp, &dest);
        }
    }
}

/// Server-thread variant: persist via the global AppHandle (no Tauri
/// context in the actix handlers). No-op when the handle was never set.
pub fn store_duration_global(folder_id: Option<i64>, message_id: i32, seconds: f64) {
    if let Some(app) = duration_app() {
        store_duration(app, folder_id, message_id, seconds);
    } else {
        // Still update the in-memory map — the session cache works even
        // when persistence is unavailable.
        duration_cache()
            .lock()
            .unwrap()
            .insert(duration_key(folder_id, message_id), seconds);
    }
}

/// Full cache path for a message.
pub fn video_thumb_path(
    app: &tauri::AppHandle,
    folder_id: Option<i64>,
    message_id: i32,
) -> Result<std::path::PathBuf, String> {
    Ok(video_thumb_dir(app)?.join(video_thumb_filename(folder_id, message_id)))
}

/// The `folder_key` used by `TelegramState.media_cache` — same convention as
/// server.rs `resolve_media_from_path` (i64::MIN sentinel for None).
pub fn media_cache_folder_key(folder_id: Option<i64>) -> i64 {
    folder_id.unwrap_or(i64::MIN)
}

/// Candidate list for the network thumb tier: `(thumb_index, width, height,
/// size)` for every `Size`/`Progressive` variant (the downloadable rungs).
/// Index refers to the position in the FULL `thumbs()` vec — stripped/cached
/// variants occupy slots too, so candidates cannot be indexed independently.
pub fn network_thumb_candidates(
    thumbs: &[grammers_client::types::photo_sizes::PhotoSize],
) -> Vec<(usize, i32, i32, i32)> {
    thumbs
        .iter()
        .enumerate()
        .filter_map(|(i, s)| match s {
            grammers_client::types::photo_sizes::PhotoSize::Size(sz) => {
                Some((i, sz.width, sz.height, sz.size))
            }
            grammers_client::types::photo_sizes::PhotoSize::Progressive(sz) => {
                // Total size = largest part (enum method; ProgressiveSize has
                // no direct size accessor).
                Some((i, sz.width, sz.height, s.size() as i32))
            }
            _ => None,
        })
        .collect()
}

/// Pick the thumb variant to download: the widest rung not wider than
/// MAX_THUMB_WIDTH (the ~320px "m" rung), falling back to the smallest when
/// everything is over the cap. Returns the index INTO THE THUMBS VEC.
/// Pure for unit tests.
pub fn pick_network_thumb(candidates: &[(usize, i32, i32, i32)]) -> Option<usize> {
    let mut best: Option<usize> = None;
    let mut best_w = i32::MIN;
    for &(idx, w, _, _) in candidates {
        if w <= MAX_THUMB_WIDTH && w > best_w {
            best = Some(idx);
            best_w = w;
        }
    }
    if best.is_some() {
        return best;
    }
    // No rung under the cap (unexpected for documents) — take the narrowest.
    candidates
        .iter()
        .min_by_key(|&&(_, w, _, _)| w)
        .map(|&(idx, _, _, _)| idx)
}

/// Atomic write (temp + rename) so an app quit mid-write can never leave a
/// half-written JPEG in the cache. On Windows, `rename` fails if the
/// destination exists (os error 183) — remove first so concurrent writers
/// for the same key (tier-A listing spawn racing tier-B/C serve) converge
/// instead of silently discarding on one platform.
pub fn write_thumb_atomic(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("jpg.tmp");
    std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    // Windows: rename-onto-existing fails; remove first (last writer wins,
    // matching POSIX replace semantics — content is always a valid thumbnail
    // for the same message).
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(())
}

/// Touch a cache file's mtime (LRU read-touch) without rewriting content:
/// open for write + set_len(same length) is a metadata-only update.
fn touch_mtime(path: &std::path::Path) {
    if let Ok(file) = std::fs::OpenOptions::new().write(true).open(path) {
        if let Ok(meta) = file.metadata() {
            let _ = file.set_len(meta.len());
        }
    }
}

/// LRU prune core (oldest mtime first), parameterized for tests.
/// Cache reads touch mtime (see cmd_get_video_thumb) so this is true LRU.
/// `.jpg.tmp` stragglers (crash between write and rename) are swept too.
pub fn prune_video_thumb_cache_with(
    cache_dir: &std::path::Path,
    max_files: usize,
    max_total_bytes: u64,
) {
    let read_dir = match std::fs::read_dir(cache_dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    // Sweep orphaned temp files first: they're never valid cache entries,
    // don't count toward bounds, and would otherwise linger forever.
    let mut files: Vec<(std::path::PathBuf, std::time::SystemTime, u64)> = Vec::new();
    for entry in read_dir.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if ext == "tmp" {
            let _ = std::fs::remove_file(&path);
            continue;
        }
        if ext != "jpg" {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            let modified = meta
                .modified()
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            files.push((path, modified, meta.len()));
        }
    }
    files.sort_by_key(|(_, modified, _)| *modified);
    let mut total_bytes: u64 = files.iter().map(|(_, _, len)| *len).sum();
    while files.len() > max_files || total_bytes > max_total_bytes {
        if let Some((path, _, len)) = files.first().cloned() {
            let _ = std::fs::remove_file(&path);
            total_bytes = total_bytes.saturating_sub(len);
            files.remove(0);
        } else {
            break;
        }
    }
}

pub fn prune_video_thumb_cache(cache_dir: &std::path::Path) {
    prune_video_thumb_cache_with(cache_dir, VIDEO_THUMB_MAX_FILES, VIDEO_THUMB_MAX_TOTAL_BYTES);
}

/// Extract inline (zero-network) thumb bytes from a media document: the
/// `Stripped`/`Cached` variants carry their payload inline. Returns `None`
/// when no inline variant exists (caller falls to the network tier).
/// Malformed stripped payloads decode to empty bytes (grammers' `to_data()`
/// guard) — treated as absent, not as an error. Non-JPEG payloads (the
/// `Path` variant's SVG sticker outline) are rejected by the shared
/// `is_jpeg` magic check, same as the tier-C ingest path.
pub fn extract_inline_thumb(media: &Media) -> Option<Vec<u8>> {
    let Media::Document(doc) = media else { return None };
    for size in doc.thumbs() {
        if let Some(bytes) = size.to_data() {
            if !bytes.is_empty() && is_jpeg(&bytes) {
                return Some(bytes);
            }
        }
    }
    None
}

/// JPEG magic check (FF D8) — shared by all three ingest paths so a corrupt
/// or non-JPEG payload can never poison the cache.
fn is_jpeg(bytes: &[u8]) -> bool {
    bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8
}

/// True when the document has a thumb tier B can actually serve — at least
/// one Stripped/Cached (inline) or Size/Progressive (downloadable) variant.
/// `PhotoSize::Empty` means "thumbnail unavailable" (grammers
/// photo_sizes.rs) and must NOT count, else thumb_available=true sends the
/// frontend to a tier B that deterministically returns none.
pub fn has_any_thumb(media: &Media) -> bool {
    let Media::Document(doc) = media else { return false };
    doc.thumbs().iter().any(|s| {
        matches!(
            s,
            grammers_client::types::photo_sizes::PhotoSize::Stripped(_)
                | grammers_client::types::photo_sizes::PhotoSize::Cached(_)
                | grammers_client::types::photo_sizes::PhotoSize::Size(_)
                | grammers_client::types::photo_sizes::PhotoSize::Progressive(_)
        )
    })
}

/// Raw-TL twin of `has_any_thumb` for listing paths that pattern-match
/// `tl::enums::MessageMedia` directly (public_channels.rs, normal_chats.rs)
/// instead of going through grammers' `Media` wrapper.
pub fn has_any_thumb_raw(media: &grammers_tl_types::enums::MessageMedia) -> bool {
    match media {
        grammers_tl_types::enums::MessageMedia::Document(md) => md
            .document
            .as_ref()
            .map(|d| match d {
                grammers_tl_types::enums::Document::Document(doc) => {
                    has_thumbs_on_doc(doc)
                }
                _ => false,
            })
            .unwrap_or(false),
        _ => false,
    }
}

/// The thumbs-presence predicate on a raw `tl::types::Document` — shared by
/// `has_any_thumb_raw` and the `cmd_search_global` push site (which already
/// holds a destructured `&Document`), so the predicate cannot drift between
/// listing surfaces. Mirrors `has_any_thumb`'s variant filter: Empty and
/// Path don't count (unavailable / not image bytes).
pub fn has_thumbs_on_doc(doc: &grammers_tl_types::types::Document) -> bool {
    doc.thumbs
        .as_ref()
        .map(|t| {
            t.iter().any(|s| {
                matches!(
                    s,
                    grammers_tl_types::enums::PhotoSize::Size(_)
                        | grammers_tl_types::enums::PhotoSize::PhotoStrippedSize(_)
                        | grammers_tl_types::enums::PhotoSize::PhotoCachedSize(_)
                        | grammers_tl_types::enums::PhotoSize::Progressive(_)
                )
            })
        })
        .unwrap_or(false)
}

/// Extract the document's raw size from a grammers message (the high-level
/// wrapper reports 0). Shared by the fetch + file_reference-refresh paths.
fn raw_document_size(msg: &grammers_client::types::Message) -> u64 {
    match &msg.raw {
        grammers_tl_types::enums::Message::Message(m) => match &m.media {
            Some(grammers_tl_types::enums::MessageMedia::Document(md)) => md
                .document
                .as_ref()
                .and_then(|d| match d {
                    grammers_tl_types::enums::Document::Document(doc) => {
                        Some(doc.size as u64)
                    }
                    _ => None,
                })
                .unwrap_or(0),
            _ => 0,
        },
        _ => 0,
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[derive(serde::Serialize)]
pub struct VideoThumbResult {
    pub data_url: Option<String>,
    pub source: &'static str, // "cache" | "stripped" | "network" | "none"
}

/// Pure vault-gate predicate (mirror of `vault::search_result_keeps`):
/// true when the target folder/peer is vault-hidden while locked. Extracted
/// so the security-relevant gate is unit-testable headlessly.
pub fn vault_denied_ids(
    hidden: &Option<(Vec<i64>, Vec<i64>, Vec<i64>)>,
    folder_id: Option<i64>,
) -> bool {
    let Some((folders, publics, chats)) = hidden else {
        return false;
    };
    match folder_id {
        Some(id) => folders.contains(&id) || publics.contains(&id) || chats.contains(&id),
        None => false,
    }
}

/// Vault gate shared by both commands: reject when the target folder is
/// vault-hidden while locked (a JPEG frame is content — worse than the
/// filename leak `search_result_keeps` exists to prevent).
fn vault_denied(app: &tauri::AppHandle, folder_id: Option<i64>) -> bool {
    let unlocked = vault::is_unlocked_public(app);
    let hidden = vault::hidden_ids_if_locked(app, unlocked);
    vault_denied_ids(&hidden, folder_id)
}

fn jpeg_data_url(bytes: &[u8]) -> String {
    let b64 = general_purpose::STANDARD.encode(bytes);
    format!("data:image/jpeg;base64,{}", b64)
}

/// Serve a video card thumbnail: disk cache → inline stripped bytes (via
/// media_cache'd message) → network `PhotoSize` download (semaphore + rate
/// limited). Never downloads the video itself.
///
/// `disk_only`: the listing already told the caller there are no Telegram
/// thumb variants (`thumb_available=false`) — serve from the disk cache
/// (where tier-C frames live) and return `none` on a miss instead of
/// burning a guaranteed-miss Telegram round-trip (media resolve + inline
/// extract + thumb pick all deterministically miss).
#[tauri::command]
pub async fn cmd_get_video_thumb(
    message_id: i32,
    folder_id: Option<i64>,
    disk_only: Option<bool>,
    app_handle: tauri::AppHandle,
    state: State<'_, TelegramState>,
    bw_state: State<'_, BandwidthManager>,
) -> Result<VideoThumbResult, String> {
    if vault_denied(&app_handle, folder_id) {
        return Err("Vault locked".to_string());
    }

    // Tier 0: disk cache (touch mtime for true LRU; evict corrupt/empty).
    let cache_path = video_thumb_path(&app_handle, folder_id, message_id)?;
    if cache_path.exists() {
        match std::fs::read(&cache_path) {
            Ok(bytes) if !bytes.is_empty() && bytes.len() > 3 => {
                touch_mtime(&cache_path);
                return Ok(VideoThumbResult {
                    data_url: Some(jpeg_data_url(&bytes)),
                    source: "cache",
                });
            }
            _ => {
                let _ = std::fs::remove_file(&cache_path);
            }
        }
    }

    let client_opt = { state.client.lock().await.clone() };
    let Some(client) = client_opt else {
        return Ok(VideoThumbResult { data_url: None, source: "none" });
    };

    // disk_only: thumb_available=false from the listing — the Telegram tiers
    // below (media resolve → inline extract → thumb pick) are guaranteed
    // misses; skip the round-trip (see doc comment).
    if disk_only.unwrap_or(false) {
        return Ok(VideoThumbResult { data_url: None, source: "none" });
    }

    // Resolve media via media_cache first — a per-card get_messages_by_id
    // burst is an unthrottled FLOOD_PREMIUM_WAIT vector (server.rs comment).
    let folder_key = media_cache_folder_key(folder_id);
    let mut media_opt: Option<Media> = {
        let cache = state.media_cache.read().await;
        cache.get(&(folder_key, message_id)).map(|(m, _)| m.clone())
    };

    if media_opt.is_none() {
        let peer = resolve_peer(&client, folder_id, &state.peer_cache).await?;
        let messages = client
            .get_messages_by_id(&peer, &[message_id])
            .await
            .map_err(|e| e.to_string())?;
        let msg = messages
            .into_iter()
            .flatten()
            .next()
            .ok_or_else(|| "File not found".to_string())?;
        let Some(media) = msg.media() else {
            return Ok(VideoThumbResult { data_url: None, source: "none" });
        };
        let size = raw_document_size(&msg);
        state
            .media_cache
            .write()
            .await
            .insert((folder_key, message_id), (media.clone(), size));
        media_opt = Some(media);
    }

    let serve = |bytes: &[u8], source: &'static str| -> VideoThumbResult {
        let _ = write_thumb_atomic(&cache_path, bytes);
        // Every write path must be able to trigger eviction (spec §2.4
        // pruned-not-wiped invariant) — tier-B writes prune too.
        if let Some(dir) = cache_path.parent() {
            prune_video_thumb_cache(dir);
        }
        VideoThumbResult {
            data_url: Some(jpeg_data_url(bytes)),
            source,
        }
    };

    // Tier 1: inline stripped/cached bytes — zero network.
    if let Some(jpeg) = media_opt.as_ref().and_then(extract_inline_thumb) {
        return Ok(serve(&jpeg, "stripped"));
    }

    // Tier 2: download the document's small PhotoSize thumb (upload.getFile
    // with thumb_size set — a few KB). Semaphore + throttle per chunk (the
    // server.rs invariant; preview.rs's bare download_media calls are known
    // violators we must not copy).
    let pick_target = |media: &Media| -> Option<grammers_client::types::photo_sizes::PhotoSize> {
        let Media::Document(doc) = media else { return None };
        let thumbs = doc.thumbs();
        let candidates = network_thumb_candidates(&thumbs);
        let idx = pick_network_thumb(&candidates)?;
        thumbs.into_iter().nth(idx)
    };

    let media = media_opt.unwrap();
    let Some(target) = pick_target(&media) else {
        return Ok(VideoThumbResult { data_url: None, source: "none" });
    };

    let thumb_size_bytes = target.size() as u64;
    if bw_state.can_transfer(thumb_size_bytes).is_err() {
        // Bandwidth cap hit — do not spend the daily budget on card art.
        return Ok(VideoThumbResult { data_url: None, source: "none" });
    }

    let mut iter = client.iter_download(&target);
    let mut jpeg: Vec<u8> = Vec::new();
    let mut refetch_attempted = false;
    loop {
        let chunk_result = {
            let _permit = state.download_semaphore.acquire().await.unwrap();
            crate::server::throttle_api_calls(&state.rate_limiter).await;
            iter.next().await
        };
        match chunk_result {
            Ok(Some(chunk)) => {
                jpeg.extend_from_slice(&chunk);
                tokio::task::yield_now().await;
            }
            Ok(None) => break,
            Err(e) => {
                let err_str = e.to_string();
                // Stale file_reference from a media_cache hit — grammers does
                // NOT auto-refresh (client/files.rs TODO). Re-fetch the
                // message once, overwrite the cache entry, retry once.
                if err_str.contains("FILE_REFERENCE") && !refetch_attempted {
                    refetch_attempted = true;
                    let peer = resolve_peer(&client, folder_id, &state.peer_cache).await?;
                    let messages = client
                        .get_messages_by_id(&peer, &[message_id])
                        .await
                        .map_err(|e2| e2.to_string())?;
                    let Some(msg) = messages.into_iter().flatten().next() else {
                        return Err(format!("Thumb download failed: {}", err_str));
                    };
                    let Some(fresh_media) = msg.media() else {
                        return Err(format!("Thumb download failed: {}", err_str));
                    };
                    let size = raw_document_size(&msg);
                    state
                        .media_cache
                        .write()
                        .await
                        .insert((folder_key, message_id), (fresh_media.clone(), size));
                    // Fresh message may now carry inline bytes.
                    if let Some(fresh_jpeg) = extract_inline_thumb(&fresh_media) {
                        return Ok(serve(&fresh_jpeg, "stripped"));
                    }
                    match pick_target(&fresh_media) {
                        Some(fresh_target) => {
                            iter = client.iter_download(&fresh_target);
                            jpeg.clear();
                            continue;
                        }
                        None => {
                            return Ok(VideoThumbResult { data_url: None, source: "none" })
                        }
                    }
                }
                return Err(format!("Thumb download failed: {}", err_str));
            }
        }
    }

    if jpeg.is_empty() {
        return Ok(VideoThumbResult { data_url: None, source: "none" });
    }
    bw_state.add_down(thumb_size_bytes);
    Ok(serve(&jpeg, "network"))
}

/// Persist a frontend-obtained thumbnail JPEG (tier C — the ffmpeg `/thumb`
/// endpoint returns bytes over HTTP; the frontend holds them and ships them
/// here so the disk cache serves future views and restarts).
#[tauri::command]
pub async fn cmd_cache_video_thumb(
    message_id: i32,
    folder_id: Option<i64>,
    jpeg_b64: String,
    app_handle: tauri::AppHandle,
) -> Result<(), String> {
    if vault_denied(&app_handle, folder_id) {
        return Err("Vault locked".to_string());
    }
    let bytes = general_purpose::STANDARD
        .decode(jpeg_b64.as_bytes())
        .map_err(|e| format!("Invalid base64: {}", e))?;
    // Sanity guard: a JPEG starts with FF D8. Reject anything else so a
    // corrupt /thumb body can't poison the cache.
    if bytes.len() < 3 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return Err("Not a JPEG".to_string());
    }
    let cache_path = video_thumb_path(&app_handle, folder_id, message_id)?;
    write_thumb_atomic(&cache_path, &bytes)?;
    if let Ok(dir) = video_thumb_dir(&app_handle) {
        prune_video_thumb_cache(&dir);
    }
    Ok(())
}

/// Batch-load ALL disk-cached scrub buckets for one card (F4 hydration): a
/// single Tauri IPC per card on first hover instead of 48. Returns
/// `{bucket_idx, data_url}` for every present bucket frame; vault-gated;
/// mtime-touched (true LRU). Missing dir/entries are an empty vec, never an
/// error. Static thumbs and durations.json are excluded by filename pattern.
#[tauri::command]
pub async fn cmd_get_scrub_buckets(
    message_id: i32,
    folder_id: Option<i64>,
    app_handle: tauri::AppHandle,
) -> Result<Vec<ScrubBucketEntry>, String> {
    if vault_denied(&app_handle, folder_id) {
        return Err("Vault locked".to_string());
    }
    let dir = video_thumb_dir(&app_handle)?;
    let prefix = format!(
        "{}_{}_b",
        folder_id.map(|id| id.to_string()).unwrap_or_else(|| "home".to_string()),
        message_id
    );
    let mut out: Vec<ScrubBucketEntry> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with(&prefix) {
                continue;
            }
            if !is_scrub_bucket_filename(&name) {
                continue;
            }
            let Some(idx) = scrub_bucket_index_from_name(&name) else { continue };
            let path = entry.path();
            if let Ok(bytes) = std::fs::read(&path) {
                if bytes.len() > 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
                    touch_mtime(&path);
                    out.push(ScrubBucketEntry {
                        bucket_idx: idx,
                        data_url: jpeg_data_url(&bytes),
                    });
                }
            }
        }
    }
    Ok(out)
}

/// Persist one scrub-bucket frame (F4): written by the frontend after a scrub
/// fetch lands (post-storeBucket, best-effort from the caller's side). Same
/// guards as cmd_cache_video_thumb: vault gate, JPEG magic, atomic write,
/// shared LRU prune.
#[tauri::command]
pub async fn cmd_cache_scrub_bucket(
    message_id: i32,
    folder_id: Option<i64>,
    bucket_idx: u32,
    jpeg_b64: String,
    app_handle: tauri::AppHandle,
) -> Result<(), String> {
    if vault_denied(&app_handle, folder_id) {
        return Err("Vault locked".to_string());
    }
    let bytes = general_purpose::STANDARD
        .decode(jpeg_b64.as_bytes())
        .map_err(|e| format!("Invalid base64: {}", e))?;
    if bytes.len() < 3 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return Err("Not a JPEG".to_string());
    }
    let path = scrub_bucket_path(&app_handle, folder_id, message_id, bucket_idx)?;
    write_thumb_atomic(&path, &bytes)?;
    if let Ok(dir) = video_thumb_dir(&app_handle) {
        prune_video_thumb_cache(&dir);
    }
    Ok(())
}

/// One persisted scrub-bucket frame (cmd_get_scrub_buckets item).
#[derive(serde::Serialize)]
pub struct ScrubBucketEntry {
    pub bucket_idx: u32,
    pub data_url: String,
}

/// Purge-prefix for a peer id — derived FROM the filename scheme (single
/// source of truth) so the two can never drift apart: if the filename format
/// ever changes, the vault purge changes with it.
pub fn purge_prefix_for(peer_id: i64) -> String {
    // video_thumb_filename(peer, 0) = "{peer}_0.jpg" → prefix "{peer}_"
    video_thumb_filename(Some(peer_id), 0)
        .trim_end_matches("0.jpg")
        .to_string()
}

/// Delete cached thumbnails for the given peer ids (vault lock hygiene:
/// hidden content must not persist on disk past the lock).
pub fn purge_video_thumbs_for_peers(app: &tauri::AppHandle, peer_ids: &[i64]) {
    let Ok(dir) = video_thumb_dir(app) else { return };
    let prefixes: Vec<String> = peer_ids.iter().map(|id| purge_prefix_for(*id)).collect();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if prefixes.iter().any(|p| name.starts_with(p.as_str())) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filename_includes_folder_key_and_id() {
        assert_eq!(video_thumb_filename(Some(100), 42), "100_42.jpg");
        assert_eq!(video_thumb_filename(None, 42), "home_42.jpg");
        // Cross-peer collision safety: same id, different folders → distinct.
        assert_ne!(
            video_thumb_filename(Some(100), 42),
            video_thumb_filename(Some(200), 42)
        );
    }

    #[test]
    fn media_cache_key_uses_min_sentinel() {
        assert_eq!(media_cache_folder_key(None), i64::MIN);
        assert_eq!(media_cache_folder_key(Some(7)), 7);
    }

    #[test]
    fn pick_returns_thumb_index_not_candidate_index() {
        // Full thumbs vec: [Stripped(slot 0), Size-m(slot 1), Size-x(slot 2)].
        // Candidates (downloadable rungs only): [(1, 320, 320, 12000), (2, 800, 800, 60000)].
        // Must return 1 — indexing into THUMBS, not candidates.
        let candidates = vec![
            (1usize, 320, 320, 12000),
            (2usize, 800, 800, 60000),
        ];
        assert_eq!(pick_network_thumb(&candidates), Some(1));

        // Stripped-only document: no downloadable rungs at all.
        assert_eq!(pick_network_thumb(&[]), None);
    }

    #[test]
    fn pick_prefers_widest_under_cap() {
        let candidates = vec![
            (0usize, 100, 100, 3000), // "s" rung
            (1usize, 320, 320, 12000), // "m" rung
        ];
        assert_eq!(pick_network_thumb(&candidates), Some(1));
    }

    #[test]
    fn pick_falls_to_smallest_when_all_over_cap() {
        let candidates = vec![
            (0usize, 800, 800, 60000),
            (1usize, 1280, 1280, 120000),
        ];
        assert_eq!(pick_network_thumb(&candidates), Some(0));
    }

    #[test]
    fn vault_gate_denies_hidden_when_locked_and_passes_when_unlocked() {
        let hidden = Some((
            vec![100i64],          // folders
            vec![200i64],          // public channels
            vec![300i64],          // chats
        ));
        assert!(vault_denied_ids(&hidden, Some(100)));
        assert!(vault_denied_ids(&hidden, Some(200)));
        assert!(vault_denied_ids(&hidden, Some(300)));
        // Not hidden anywhere.
        assert!(!vault_denied_ids(&hidden, Some(400)));
        // Home scope is never hidden by peer id.
        assert!(!vault_denied_ids(&hidden, None));
        // Unlocked → nothing hidden.
        assert!(!vault_denied_ids(&None, Some(100)));
        // Empty hidden lists → nothing denied.
        let empty = Some((vec![], vec![], vec![]));
        assert!(!vault_denied_ids(&empty, Some(100)));
    }

    #[test]
    fn purge_prefix_matches_filename_scheme() {
        // The vault purge is only as good as the prefix/filename coupling —
        // pin it so a filename-format change fails here instead of silently
        // no-op'ing the security purge.
        for id in [1i64, 100, -456, i64::MAX] {
            let prefix = purge_prefix_for(id);
            assert_eq!(prefix, format!("{}_", id));
            let name = video_thumb_filename(Some(id), 42);
            assert!(
                name.starts_with(&prefix),
                "filename {} must start with purge prefix {}",
                name,
                prefix
            );
        }
    }

    #[test]
    fn extract_inline_thumb_rejects_non_jpeg_payloads() {
        use grammers_tl_types as tl;
        // Path variant: to_data() returns the SVG path string — not image
        // bytes. The shared FF D8 check must reject it.
        let path_thumb = tl::types::PhotoPathSize {
            r#type: "s".to_string(),
            bytes: b"M0 0 L10 10".to_vec(),
        };
        let doc = tl::types::Document {
            id: 1,
            access_hash: 1,
            file_reference: vec![],
            date: 0,
            mime_type: "video/mp4".to_string(),
            size: 100,
            thumbs: Some(vec![tl::enums::PhotoSize::PhotoPathSize(path_thumb)]),
            video_thumbs: None,
            dc_id: 1,
            attributes: vec![],
        };
        let media_doc = tl::types::MessageMediaDocument {
            nopremium: false,
            spoiler: false,
            video: true,
            round: false,
            voice: false,
            document: Some(tl::enums::Document::Document(doc)),
            alt_documents: None,
            video_cover: None,
            video_timestamp: None,
            ttl_seconds: None,
        };
        let media = Media::from_raw(tl::enums::MessageMedia::Document(media_doc))
            .expect("Media::from_raw must accept a document media");
        assert!(
            extract_inline_thumb(&media).is_none(),
            "SVG path payload must be rejected by the JPEG magic check"
        );
    }

    #[test]
    fn has_any_thumb_ignores_empty_variant() {
        use grammers_tl_types as tl;
        // PhotoSizeEmpty means "thumbnail unavailable" — must not count.
        let empty_thumb = tl::types::PhotoSizeEmpty {
            r#type: "s".to_string(),
        };
        let doc = tl::types::Document {
            id: 1,
            access_hash: 1,
            file_reference: vec![],
            date: 0,
            mime_type: "video/mp4".to_string(),
            size: 100,
            thumbs: Some(vec![tl::enums::PhotoSize::Empty(empty_thumb)]),
            video_thumbs: None,
            dc_id: 1,
            attributes: vec![],
        };
        assert!(!has_thumbs_on_doc(&doc), "Empty variant must not count as available");
        let media_doc = tl::types::MessageMediaDocument {
            nopremium: false,
            spoiler: false,
            video: true,
            round: false,
            voice: false,
            document: Some(tl::enums::Document::Document(doc)),
            alt_documents: None,
            video_cover: None,
            video_timestamp: None,
            ttl_seconds: None,
        };
        let media = Media::from_raw(tl::enums::MessageMedia::Document(media_doc))
            .expect("Media::from_raw must accept a document media");
        assert!(!has_any_thumb(&media), "Empty variant must not count as available");
        // A real Size variant counts.
        let sized_doc = tl::types::Document {
            id: 1,
            access_hash: 1,
            file_reference: vec![],
            date: 0,
            mime_type: "video/mp4".to_string(),
            size: 100,
            thumbs: Some(vec![tl::enums::PhotoSize::Size(tl::types::PhotoSize {
                r#type: "m".to_string(),
                w: 320,
                h: 320,
                size: 12000,
            })]),
            video_thumbs: None,
            dc_id: 1,
            attributes: vec![],
        };
        assert!(has_thumbs_on_doc(&sized_doc));
    }

    #[test]
    fn atomic_write_roundtrip() {
        let dir = std::env::temp_dir().join(format!("nobuf_vt_test_{}", std::process::id()));
        let path = dir.join("t.jpg");
        write_thumb_atomic(&path, b"\xff\xd8\xff\xd9").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"\xff\xd8\xff\xd9");
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn prune_enforces_file_count_bound() {
        let dir = std::env::temp_dir().join(format!("nobuf_vt_prune_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        for i in 0..5 {
            std::fs::write(dir.join(format!("{}.jpg", i)), vec![0u8; 64]).unwrap();
        }
        prune_video_thumb_cache_with(&dir, 2, u64::MAX);
        let remaining = std::fs::read_dir(&dir).unwrap().count();
        assert_eq!(remaining, 2, "count bound must evict to exactly max_files");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_enforces_byte_bound() {
        let dir = std::env::temp_dir().join(format!("nobuf_vt_prune_b_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        for i in 0..4 {
            std::fs::write(dir.join(format!("{}.jpg", i)), vec![0u8; 1024]).unwrap();
        }
        // 4KB total, 1500B cap → evictions until total ≤ 1500 = exactly 1 file
        // (1024 ≤ 1500; 2048 > 1500). Pinned exactly — an off-by-one that
        // stops one eviction early must fail.
        prune_video_thumb_cache_with(&dir, usize::MAX, 1500);
        let remaining = std::fs::read_dir(&dir).unwrap().count();
        assert_eq!(remaining, 1, "byte bound must evict to exactly one file");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_sweeps_orphaned_tmp_files() {
        let dir = std::env::temp_dir().join(format!("nobuf_vt_prune_t_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        std::fs::write(dir.join("crash_leftover.jpg.tmp"), b"partial").unwrap();
        std::fs::write(dir.join("keep.jpg"), vec![0u8; 64]).unwrap();
        prune_video_thumb_cache_with(&dir, usize::MAX, u64::MAX);
        assert!(!dir.join("crash_leftover.jpg.tmp").exists(), "tmp stragglers must be swept");
        assert!(dir.join("keep.jpg").exists(), "valid entries must survive");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_ignores_non_jpg_files() {
        let dir = std::env::temp_dir().join(format!("nobuf_vt_prune_n_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        std::fs::write(dir.join("keep.txt"), b"not a thumb").unwrap();
        prune_video_thumb_cache_with(&dir, 0, 0);
        assert!(dir.join("keep.txt").exists(), "non-jpg files must not be evicted");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn duration_store_isolates_peers_and_persists() {
        // Cross-peer isolation: same message id, different folders — the OLD
        // in-memory map (bare message_id) would collide here.
        store_duration_global(Some(100), 451, 463.5);
        store_duration_global(Some(200), 451, 12.25);
        store_duration_global(None, 451, 7.0);

        // P2-2: video-stream duration round-trip — v: entry must not collide
        // with the container entry and must survive persist+reload.
        store_video_duration_global(Some(100), 451, 455.25);
        assert_eq!(cached_duration(Some(100), 451), Some(463.5)); // container intact
        assert_eq!(cached_video_duration(Some(100), 451), Some(455.25));
        assert_eq!(cached_video_duration(Some(200), 451), None); // per-folder isolation
        store_video_duration_global(Some(100), 451, 455.25); // idempotent no-op

        assert_eq!(cached_duration(Some(100), 451), Some(463.5));
        assert_eq!(cached_duration(Some(200), 451), Some(12.25));
        assert_eq!(cached_duration(None, 451), Some(7.0));
        assert_eq!(cached_duration(Some(999), 451), None);

        // Key format: composite {folder}:{message} with the home sentinel.
        let k = duration_key(Some(100), 451);
        assert_eq!(k, "100:451");
        assert_eq!(duration_key(None, 451), "home:451");

        // The persist core round-trips through JSON (no AppHandle needed).
        let dir = std::env::temp_dir().join(format!("dur-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        persist_durations(&dir);
        let text = std::fs::read_to_string(dir.join("durations.json")).unwrap();
        let parsed: std::collections::HashMap<String, f64> = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed.get("100:451"), Some(&463.5));
        assert_eq!(parsed.get("200:451"), Some(&12.25));
        assert_eq!(parsed.get("home:451"), Some(&7.0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scrub_bucket_filenames_are_distinct_from_static() {
        // Bucket: {folder}_{msg}_b{idx}.jpg — static: {folder}_{msg}.jpg.
        assert_eq!(scrub_bucket_filename(Some(100), 42, 7), "100_42_b7.jpg");
        assert_eq!(scrub_bucket_filename(None, 42, 0), "home_42_b0.jpg");
        // Static names are NOT bucket names (no _b suffix) — the batch-get
        // glob and the is_bucket predicate must both exclude them.
        assert!(!is_scrub_bucket_filename("100_42.jpg"));
        assert!(!is_scrub_bucket_filename("home_42.jpg"));
        assert!(!is_scrub_bucket_filename("durations.json"));
        assert!(is_scrub_bucket_filename("100_42_b0.jpg"));
        assert!(is_scrub_bucket_filename("home_42_b47.jpg"));
        // Index round-trip.
        assert_eq!(scrub_bucket_index_from_name("100_42_b7.jpg"), Some(7));
        assert_eq!(scrub_bucket_index_from_name("home_42_b47.jpg"), Some(47));
        assert_eq!(scrub_bucket_index_from_name("100_42.jpg"), None);
    }

    #[test]
    fn vault_purge_prefix_covers_bucket_files() {
        // The vault purge matches by {peer}_ prefix (starts_with) — bucket
        // files share that prefix, so locking the vault must delete them too.
        // Pin the coupling: a filename-format change that breaks bucket
        // coverage under the purge fails here.
        for id in [1i64, 100, -456] {
            let prefix = purge_prefix_for(id);
            let bucket_name = scrub_bucket_filename(Some(id), 42, 13);
            assert!(
                bucket_name.starts_with(&prefix),
                "bucket file {} must be covered by purge prefix {}",
                bucket_name,
                prefix
            );
        }
    }

    #[test]
    fn prune_counts_buckets_toward_the_same_bounds() {
        // Buckets share the static-thumb LRU pool (20MB/1000) — the pruner
        // only looks at *.jpg, so bucket files must be counted/evicted alike.
        let dir = std::env::temp_dir().join(format!("nobuf_vt_prune_bk_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        std::fs::write(dir.join("100_42.jpg"), vec![0u8; 64]).unwrap();      // static
        std::fs::write(dir.join("100_42_b0.jpg"), vec![0u8; 64]).unwrap();   // bucket
        std::fs::write(dir.join("100_42_b1.jpg"), vec![0u8; 64]).unwrap();   // bucket
        // Cap at 2 files → oldest-mtime-first eviction leaves exactly 2.
        prune_video_thumb_cache_with(&dir, 2, u64::MAX);
        let remaining = std::fs::read_dir(&dir).unwrap().count();
        assert_eq!(remaining, 2, "bucket files must count toward the LRU bound");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
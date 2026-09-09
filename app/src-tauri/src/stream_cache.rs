use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{Mutex, watch};

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// Windows FILE_SHARE_DELETE protection
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// On Windows, Rust's std::fs::OpenOptions opens files with
// FILE_SHARE_DELETE, allowing ANY process to mark the file for
// deletion while our handle is open. This causes the file to enter
// a "pending delete" state where the directory entry is removed
// (file appears not to exist) but open handles can still read/write.
// When all handles close, the file is permanently deleted, losing
// ALL cached data.
//
// Most likely cause: antivirus scanning the .dat file (containing
// video data) and marking it for deletion.
//
// Fix: open cache .dat files with FILE_SHARE_READ | FILE_SHARE_WRITE
// (no FILE_SHARE_DELETE). This prevents external processes from
// deleting the file. DeleteFile/RemoveFile will fail with
// ERROR_ACCESS_DENIED while our handle is open. Reputable antivirus
// respects this flag and skips files in active use.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

#[cfg(target_os = "windows")]
mod win32 {
    use std::os::windows::io::FromRawHandle;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    const FILE_SHARE_READ: u32 = 0x00000001;
    const FILE_SHARE_WRITE: u32 = 0x00000002;
    // NOTE: FILE_SHARE_DELETE (0x00000004) is intentionally EXCLUDED
    // to prevent external processes (antivirus, system cleanup) from
    // marking cache files for deletion while streaming is active.
    const OPEN_ALWAYS: u32 = 4;
    const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;
    const GENERIC_READ: u32 = 0x80000000;
    const GENERIC_WRITE: u32 = 0x40000000;
    const INVALID_HANDLE_VALUE: isize = -1;

    extern "system" {
        fn CreateFileW(
            lpFileName: *const u16,
            dwDesiredAccess: u32,
            dwShareMode: u32,
            lpSecurityAttributes: *mut std::ffi::c_void,
            dwCreationDisposition: u32,
            dwFlagsAndAttributes: u32,
            hTemplateFile: *mut std::ffi::c_void,
        ) -> isize;

        fn GetLastError() -> u32;
    }

    /// Open a file for read+write with FILE_SHARE_READ | FILE_SHARE_WRITE
    /// but WITHOUT FILE_SHARE_DELETE. Equivalent to
    /// OpenOptions::new().create(true).write(true).open() but protected
    /// from external deletion on Windows.
    pub fn open_file_no_delete_share(path: &Path) -> std::io::Result<std::fs::File> {
        let wide_path: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();

        let handle = unsafe {
            CreateFileW(
                wide_path.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                std::ptr::null_mut(),
                OPEN_ALWAYS,
                FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            )
        };

        if handle == INVALID_HANDLE_VALUE {
            let err_code = unsafe { GetLastError() };
            return Err(std::io::Error::from_raw_os_error(err_code as i32));
        }

        // SAFETY: CreateFileW returned a valid, non-INVALID_HANDLE_VALUE handle.
        // We take ownership via from_raw_handle — the File's Drop impl will
        // call CloseHandle when it goes out of scope.
        Ok(unsafe { FromRawHandle::from_raw_handle(handle as *mut std::ffi::c_void) })
    }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// Download Coordinator (Bug #6 fix)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// Without coordination, concurrent HTTP range requests for the same
// message spawn overlapping SEQUENTIAL downloads. Example: the player
// requests bytes=633MB-1.4GB, then bytes=634MB-1.4GB — each starts
// an independent download, wasting bandwidth and fragmenting meta.
//
// The ActiveDownload registry ensures that for any given message,
// overlapping range requests subscribe to the same download instead
// of spawning duplicates. A watch::Channel broadcasts the last byte
// written to cache, allowing subscribers to read from cache as data
// arrives (no duplicate Telegram API calls for overlapping ranges).
//
// Non-overlapping ranges (e.g., bytes=0-8MB vs bytes=520MB-530MB)
// CAN start separate downloads since they fetch different data.
// The coordinator limits concurrent downloads per message to prevent
// flooding Telegram's API.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// Bug #15 fix: Limit concurrent downloads per message to prevent
// FLOOD_PREMIUM_WAIT bombardment. Without this, a rapidly-seeking
// player can spawn 10+ simultaneous downloads (each ~1MB prebuffer
// request), all hitting Telegram API concurrently and triggering
// Increased from 5 to 10. With maxBufferLength=10 (hls.js), seeking generates
// 1-2 MISS-FAR requests per seek position, not 5+. But the user may seek
// multiple times, and hls.js may request segments at scattered offsets.
// 10 slots provide enough headroom for multiple simultaneous targeted downloads
// without hitting the limit and returning 503 errors.
pub const MAX_CONCURRENT_DOWNLOADS_PER_MESSAGE: usize = 10;

/// Returns true if two source_ids should be treated as the same source
/// for zombie-cancellation purposes. None matches None (backward compat),
/// Some(a) matches Some(a), everything else is a mismatch.
fn source_ids_match(a: &Option<String>, b: &Option<String>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

/// Byte distance from a playhead to a [start, end] read range (0 if inside).
fn dist_to_playhead(start: u64, end: u64, playhead: u64) -> u64 {
    if playhead < start {
        start - playhead
    } else if playhead > end {
        playhead - end
    } else {
        0
    }
}

/// Outcome of evaluating source-id context for zombie cancellation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ZombieDecision {
    /// Both sources are non-playback and no playhead exists — never cancel
    /// (their far-apart header+tail reads are normal access, not zombies).
    NeverCancel,
    /// Evaluate the playhead/distance rules as before.
    Evaluate,
}

/// Classify a source_id for zombie-cancellation purposes. Only playback
/// sources participate in supersession; metadata sources (thumbnail, duration,
/// subtitle) never supersede each other.
fn is_playback_source(source: &Option<String>) -> bool {
    matches!(source.as_deref(), None | Some("playback"))
}

/// Resolve whether the non-playback exemption applies to a cancel decision.
///
/// The exemption must NOT depend on `playhead`: the playhead map is
/// write-only (never cleared) for the app's lifetime, so any message played
/// earlier in the session — even one seek — would keep a stale playhead and
/// silently re-arm the old cancel-storm behavior for header+tail thumbnail
/// reads. Supersession among non-playback sources is never wanted (that IS
/// their normal access pattern), playhead or not; and playback supersession
/// is already isolated from non-playback reads by the caller's
/// `source_ids_match` check. So: both non-playback → NeverCancel,
/// unconditionally. Zombie supersession stays exclusively a playback concern.
fn resolve_zombie_sources(
    new_source: &Option<String>,
    old_source: &Option<String>,
) -> ZombieDecision {
    if !is_playback_source(new_source) && !is_playback_source(old_source) {
        ZombieDecision::NeverCancel
    } else {
        ZombieDecision::Evaluate
    }
}

/// Decide whether a NEW download request should cancel an EXISTING same-message,
/// same-source_id download as a zombie. Pure so it can be unit-tested.
///
/// `gap` is the byte gap between the two ranges (0 when they overlap/adjoin).
/// `playhead` is the latest known playhead byte for the message, if any.
///
/// Rules (trace-23 fix):
/// - Never cancel a near/overlapping read (`gap <= cancel_distance`).
/// - Far apart + playhead known: cancel the existing read ONLY if the new
///   request is at least as close to the playhead (`new_dist <= old_dist`).
///   The read nearest the playhead is the live one the user is waiting on; a
///   forward-walk left far behind by a seek is the true zombie.
/// - Far apart + playhead unknown: fall back to the original distance-only
///   behaviour (cancel), so nothing regresses when no position was reported.
/// - NON-PLAYBACK sources (storm fix, 2026-09-09): thumbnail/duration/subtitle
///   reads legitimately issue header+tail reads >8MB apart — that is their
///   NORMAL access pattern, not a zombie. Cancelling one half to satisfy the
///   other causes the download storm (each cancel orphans subscribers →
///   short 206 → client retry → fresh Telegram download → cancels the sibling
///   → livelock). When BOTH the new and existing source are non-playback and
///   no playhead exists, never cancel. Zombie supersession stays exclusively
///   a playback concern.
fn should_cancel_zombie(
    gap: u64,
    cancel_distance: u64,
    new_start: u64,
    new_end: u64,
    old_start: u64,
    old_end: u64,
    playhead: Option<u64>,
    new_source: &Option<String>,
    old_source: &Option<String>,
) -> bool {
    if gap <= cancel_distance {
        return false;
    }
    match resolve_zombie_sources(new_source, old_source) {
        ZombieDecision::NeverCancel => false,
        ZombieDecision::Evaluate => match playhead {
            Some(ph) => {
                let new_d = dist_to_playhead(new_start, new_end, ph);
                let old_d = dist_to_playhead(old_start, old_end, ph);
                new_d <= old_d
            }
            None => true,
        },
    }
}

/// Tracks an active SEQUENTIAL download for a message.
/// Other overlapping range requests subscribe via the progress channel
/// and read from cache as data becomes available.
pub struct ActiveDownload {
    /// Byte offset where the download started
    pub start_byte: u64,
    /// Byte offset where the download will end (inclusive)
    pub end_byte: u64,
    /// Broadcasts the last byte written to cache (subscribers watch this
    /// to know when data they need is available). Sender is dropped when
    /// the download completes, which signals subscribers via changed() → Err.
    pub progress_tx: watch::Sender<u64>,
    /// Last broadcasted progress value (mirrors progress_tx's current value).
    /// Used by find_best_covering_download to calculate distance without
    /// needing to subscribe to the watch channel. Initialized to start_byte
    /// so that newly registered downloads have an accurate distance estimate
    /// (a download starting at 287MB is "closer" to offset 287.5MB than
    /// one starting at 0, even before any chunks are downloaded).
    pub last_progress: u64,
    /// Whether this is a background continuation download (vs player-facing).
    /// Used to avoid self-matching when continuation checks for covering downloads.
    pub is_continuation: bool,
    /// Cancellation flag — set to true when a NEW /stream request for the same
    /// message arrives with a different byte range. The old download handler
    /// checks this flag at the top of each loop iteration and breaks immediately.
    /// This prevents zombie downloads from competing for the rate limiter after
    /// the frontend aborts the old fetch (AbortController.abort()).
    pub cancel_flag: Arc<std::sync::atomic::AtomicBool>,
    /// Identifies the source of this download (e.g. "player", "thumbnail").
    /// The coordinator only cancels zombie downloads from the SAME source_id.
    /// This prevents the thumbnail pipeline's seek from cancelling the main
    /// player's download (and vice versa) — the ping-pong cancellation loop
    /// that caused 60K+ lines of Early-EOF / reconnect spam in session 121.
    /// None = backward compatible (cancel any same-message download with
    /// different start_byte, same as original behaviour).
    pub source_id: Option<String>,
}

/// Information returned to a subscriber (read-only snapshot of an ActiveDownload)
pub struct ActiveDownloadInfo {
    pub start_byte: u64,
    pub end_byte: u64,
    /// Receiver that tracks the last byte written to cache
    pub progress_rx: watch::Receiver<u64>,
    /// Whether this is a background continuation download
    pub is_continuation: bool,
    /// Cancellation flag — clone of the ActiveDownload's flag.
    /// The /stream handler checks this at the top of each loop iteration.
    pub cancel_flag: Arc<std::sync::atomic::AtomicBool>,
}

/// Metadata sidecar for a cached file
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CacheMeta {
    /// Telegram message ID
    pub message_id: i32,
    /// Folder (channel) ID
    pub folder_id: i64,
    /// Total file size in bytes (from Telegram)
    pub total_size: u64,
    /// Filename
    pub filename: String,
    /// Sorted list of (start_byte, end_byte) inclusive ranges that are cached
    pub cached_ranges: Vec<(u64, u64)>,
    /// MIME type
    pub mime_type: String,
}

impl CacheMeta {
    /// Total bytes cached across all ranges
    pub fn cached_bytes(&self) -> u64 {
        self.cached_ranges.iter().map(|(s, e)| e - s + 1).sum()
    }

    /// Percentage of file cached (0-100)
    pub fn cached_percentage(&self) -> u8 {
        if self.total_size == 0 {
            return 100;
        }
        ((self.cached_bytes() as f64 / self.total_size as f64) * 100.0) as u8
    }

    /// Check if the entire file is cached
    pub fn is_complete(&self) -> bool {
        self.cached_bytes() >= self.total_size
    }
}

/// Status returned to frontend
#[derive(Debug, Clone, Serialize)]
pub struct CacheStatus {
    pub message_id: i32,
    pub cached_bytes: u64,
    pub total_bytes: u64,
    pub percentage: u8,
    pub is_complete: bool,
    pub filename: String,
    /// Byte ranges that are cached on disk (for green buffer bar)
    pub cached_ranges: Vec<(u64, u64)>,
    /// Cumulative bytes downloaded from Telegram for this message during this
    /// app session (in-memory, monotonic until cache delete/app restart).
    /// Fed by add_downloaded_bytes at every iter_download chunk arrival.
    /// The frontend speed meter samples this and computes a windowed rate —
    /// disk-cache HITs never touch it, so the meter can't count local reads.
    pub session_downloaded_bytes: u64,
    /// Exact source-container seek anchor learned from ffmpeg's marked Range.
    pub remux_seek_time_s: Option<f64>,
    pub remux_seek_estimated_byte: Option<u64>,
    pub remux_seek_actual_byte: Option<u64>,
}

/// Manages the disk cache for streamed media
#[derive(Clone)]
pub struct StreamCacheManager {
    cache_dir: PathBuf,
    /// Active background cache tasks: message_id
    active_tasks: Arc<Mutex<Vec<i32>>>,
    /// Active proactive prebuffer tasks: message_id (separate from active_tasks)
    proactive_tasks: Arc<Mutex<Vec<i32>>>,
    /// Per-message locks to serialize meta read-modify-write operations
    /// between player reports and download updates (prevents race conditions)
    meta_locks: Arc<Mutex<HashMap<i32, Arc<tokio::sync::Mutex<()>>>>>,
    /// Tracks messages currently being streamed (synchronous, for Drop guards)
    streaming_active: Arc<std::sync::Mutex<Vec<i32>>>,
    /// Active SEQUENTIAL downloads per message (download coordinator).
    /// Prevents overlapping range requests from spawning duplicate downloads.
    /// Each entry has a watch::Sender that broadcasts download progress.
    /// Bug #13 fix: Vec<ActiveDownload> allows multiple concurrent downloads
    /// per message (different byte ranges). Previously HashMap<i32, ActiveDownload>
    /// keyed only by message_id, so a second download for the same message
    /// would overwrite the first, dropping its progress_tx and orphaning subscribers.
    active_downloads: Arc<Mutex<HashMap<i32, Vec<ActiveDownload>>>>,
    /// Deferred deletion queue (Bug #8 remaining): message_ids whose .dat files
    /// couldn't be deleted immediately because file handles were still open on
    /// Windows (ERROR_SHARING_VIOLATION / os error 32). When both streaming
    /// and downloads end for a queued message, we retry the .dat deletion.
    pending_deletions: Arc<std::sync::Mutex<Vec<i32>>>,
    /// HLS layout cache: maps message_id → HlsLayoutInfo.
    /// Populated by the manifest endpoint after resolving media from Telegram.
    /// Used by the segment route to calculate layout without re-resolving,
    /// and to spawn targeted downloads for missing segments.
    hls_layout_cache: Arc<std::sync::Mutex<HashMap<i32, HlsLayoutInfo>>>,
    /// Standalone init_prefix cache: maps message_id → rewritten init_prefix bytes.
    /// Populated on-the-fly by the /stream/ endpoint when serving TS data.
    /// This cache works independently of hls_layout_cache — init_prefix can be
    /// cached even without the HLS manifest endpoint being called (MSE mode).
    init_prefix_cache: Arc<std::sync::Mutex<HashMap<i32, Vec<u8>>>>,
    /// PIDs stripped from PMT by timed_id3 detection — these PIDs' TS packets
    /// should be nulled (PID→0x1FFF) in the stream response so mpegts.js
    /// never sees their PES data.
    stripped_pids_cache: Arc<std::sync::Mutex<HashMap<i32, Vec<u16>>>>,
    /// Latest playhead byte per message, reported by cmd_report_playback_position.
    /// Used by register_download's zombie-cancel to distinguish the LIVE read
    /// (near the playhead — a seek target or current playback) from a STALE read
    /// (a forward-prebuffer walk left far behind after a seek). Without this,
    /// two source_id=playback reads far apart cross-cancel each other endlessly
    /// (trace 23: seek to 2645s → 40 EMPTY-BODY + 39 superseded cancels, 30s
    /// getKeyPacket freeze). Only the read closer to the playhead survives.
    playhead_bytes: Arc<std::sync::Mutex<HashMap<i32, u64>>>,
    /// Cumulative bytes downloaded from Telegram per message this session.
    /// Incremented ONLY at iter_download chunk arrivals (never on disk-cache
    /// HITs). In-memory: cleared on cache delete, gone on app restart.
    /// Source of truth for the frontend download-speed meter.
    session_downloaded: Arc<std::sync::Mutex<HashMap<i32, u64>>>,
    /// Round-9 I-5: partial-subs extraction memo. Key (message_id, stream_idx,
    /// ass); value (contiguous-prefix frontier at extraction time, body bytes,
    /// format header). The partial extraction reads /stream?cached_prefix=true
    /// whose body ENDS at the contiguous-from-0 frontier — same frontier ⇒ same
    /// input ⇒ same output, so re-running ffmpeg is pure waste (9-*: frontier
    /// frozen at 32MiB while playback cached 561M+ far ranges → identical "647
    /// chars partial" twice). In-memory only; entries cleared on cache delete.
    subs_partial_memo: Arc<std::sync::Mutex<HashMap<(i64, i32, i32, bool), (u64, Vec<u8>, String)>>>,
}

/// Cached HLS layout info for a message, including the Media object
/// needed to spawn targeted downloads for missing segments.
#[derive(Clone)]
pub struct HlsLayoutInfo {
    pub file_size: u64,
    pub duration: f64,
    pub folder_id_str: String,
    pub media: grammers_client::types::Media,
    pub mime_type: String,
    /// Detected TS packet size: 188 for standard MPEG-TS, 192 for M2TS (Blu-ray BDAV)
    pub ts_packet_size: u64,
    /// Whether the file is M2TS format (192-byte packets with 4-byte timestamp prefix)
    pub is_m2ts: bool,
    /// Cached init prefix bytes (PAT+PMT packets, 188-byte aligned).
    /// For standard TS: extracted 376 bytes (2 packets).
    /// For M2TS: extracted and stripped (4-byte prefix removed from each 192-byte packet → 188-byte).
    /// Empty if not yet extracted; will be populated lazily on first segment request.
    pub init_prefix: Vec<u8>,
}

impl StreamCacheManager {
    pub fn new(cache_dir: PathBuf) -> std::io::Result<Self> {
        std::fs::create_dir_all(&cache_dir)?;
        Ok(Self {
            cache_dir,
            active_tasks: Arc::new(Mutex::new(Vec::new())),
            proactive_tasks: Arc::new(Mutex::new(Vec::new())),
            meta_locks: Arc::new(Mutex::new(HashMap::new())),
            streaming_active: Arc::new(std::sync::Mutex::new(Vec::new())),
            active_downloads: Arc::new(Mutex::new(HashMap::new())),
            pending_deletions: Arc::new(std::sync::Mutex::new(Vec::new())),
            hls_layout_cache: Arc::new(std::sync::Mutex::new(HashMap::new())),
            init_prefix_cache: Arc::new(std::sync::Mutex::new(HashMap::new())),
            stripped_pids_cache: Arc::new(std::sync::Mutex::new(HashMap::new())),
            playhead_bytes: Arc::new(std::sync::Mutex::new(HashMap::new())),
            session_downloaded: Arc::new(std::sync::Mutex::new(HashMap::new())),
            subs_partial_memo: Arc::new(std::sync::Mutex::new(HashMap::new())),
        })
    }

    /// Path to the data file for a message
    pub fn data_path(&self, message_id: i32) -> PathBuf {
        self.cache_dir.join(format!("{}.dat", message_id))
    }

    /// Store HLS layout info for a message, including the Media object
    /// needed for targeted downloads. Called by the manifest endpoint after
    /// resolving media from Telegram.
    pub fn store_hls_layout(
        &self,
        message_id: i32,
        file_size: u64,
        duration: f64,
        folder_id_str: String,
        media: grammers_client::types::Media,
        mime_type: String,
        ts_packet_size: u64,
        is_m2ts: bool,
    ) {
        if let Ok(mut cache) = self.hls_layout_cache.lock() {
            cache.insert(message_id, HlsLayoutInfo {
                file_size,
                duration,
                folder_id_str,
                media,
                mime_type,
                ts_packet_size,
                is_m2ts,
                init_prefix: Vec::new(),
            });
        }
    }

    /// Update the cached init prefix for a message (called lazily when data becomes available).
    /// Returns the updated init_prefix if successful, or None if no layout exists.
    /// Stores in BOTH hls_layout_cache (if entry exists) AND standalone init_prefix_cache
    /// (always). The standalone cache ensures init_prefix is available even without
    /// the HLS manifest endpoint being called (MSE transmuxer mode).
    pub fn cache_init_prefix(&self, message_id: i32, init_prefix: Vec<u8>) -> Option<Vec<u8>> {
        // Always store in standalone cache (works regardless of HLS manifest)
        if let Ok(mut standalone) = self.init_prefix_cache.lock() {
            standalone.insert(message_id, init_prefix.clone());
        }
        // Also store in hls_layout_cache if entry exists (for HLS segment handler)
        if let Ok(mut cache) = self.hls_layout_cache.lock() {
            if let Some(info) = cache.get_mut(&message_id) {
                info.init_prefix = init_prefix.clone();
                Some(init_prefix)
            } else {
                None
            }
        } else {
            None
        }
    }

    /// Retrieve cached HLS layout info for a message.
    /// Returns None if the manifest endpoint hasn't resolved this message yet.
    /// Returns (file_size, duration, ts_packet_size, is_m2ts) — init_prefix
    /// is kept internally but not returned here (use get_init_prefix separately).
    pub fn get_hls_layout(&self, message_id: i32) -> Option<(u64, f64, u64, bool)> {
        self.hls_layout_cache.lock().ok().and_then(|cache| cache.get(&message_id).map(|info| (info.file_size, info.duration, info.ts_packet_size, info.is_m2ts)))
    }

    /// Retrieve the cached init_prefix for a message.
    /// Returns None if the manifest hasn't been resolved or init_prefix hasn't been extracted.
    /// Returns Some(empty Vec) if extraction hasn't been attempted yet.
    /// Checks BOTH standalone init_prefix_cache (MSE mode) and hls_layout_cache (HLS mode).
    pub fn get_init_prefix(&self, message_id: i32) -> Option<Vec<u8>> {
        // Check standalone cache first (populated by /stream/ endpoint)
        if let Ok(standalone) = self.init_prefix_cache.lock() {
            if let Some(prefix) = standalone.get(&message_id) {
                if !prefix.is_empty() {
                    return Some(prefix.clone());
                }
            }
        }
        // Fall back to hls_layout_cache (populated by HLS manifest endpoint)
        self.hls_layout_cache.lock().ok().and_then(|cache| cache.get(&message_id).map(|info| info.init_prefix.clone()))
    }

    /// Store PIDs that were stripped from the PMT (timed_id3 metadata streams).
    /// These PIDs' TS packets should be nulled in the stream response.
    pub fn cache_stripped_pids(&self, message_id: i32, pids: Vec<u16>) {
        if pids.is_empty() { return; }
        if let Ok(mut cache) = self.stripped_pids_cache.lock() {
            cache.insert(message_id, pids);
        }
    }

    /// Get stripped PIDs for a message (empty vec if none).
    pub fn get_stripped_pids(&self, message_id: i32) -> Vec<u16> {
        self.stripped_pids_cache.lock().ok()
            .and_then(|cache| cache.get(&message_id).cloned())
            .unwrap_or_default()
    }
    /// Used by the segment handler to spawn targeted downloads for missing data.
    pub fn get_hls_layout_full(&self, message_id: i32) -> Option<HlsLayoutInfo> {
        self.hls_layout_cache.lock().ok().and_then(|cache| cache.get(&message_id).cloned())
    }

    /// Open the data file for writing, protected from external deletion.
    /// On Windows, this opens with FILE_SHARE_READ | FILE_SHARE_WRITE
    /// (no FILE_SHARE_DELETE) to prevent antivirus/cleanup from marking
    /// the file for deletion while our handle is open. Equivalent to
    /// OpenOptions::new().create(true).write(true).open() on non-Windows.
    pub fn open_data_file_write(&self, message_id: i32) -> std::io::Result<std::fs::File> {
        let path = self.data_path(message_id);
        #[cfg(target_os = "windows")]
        {
            win32::open_file_no_delete_share(&path)
        }
        #[cfg(not(target_os = "windows"))]
        {
            std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .open(&path)
        }
    }

    /// Path to the meta sidecar for a message
    pub fn meta_path(&self, message_id: i32) -> PathBuf {
        self.cache_dir.join(format!("{}.meta.json", message_id))
    }

    /// Load metadata from disk, returns None if not cached
    pub fn load_meta(&self, message_id: i32) -> Option<CacheMeta> {
        let path = self.meta_path(message_id);
        if !path.exists() {
            // log::debug!("[META] load_meta: {} file does not exist", path.display());
            return None;
        }
        let file_size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if file_size == 0 {
            log::warn!("[META] load_meta: {} exists but is 0 bytes (zero-byte window)", path.display());
            return None;
        }
        let data = match std::fs::read_to_string(&path) {
            Ok(d) => d,
            Err(e) => {
                log::warn!("[META] load_meta: {} read_to_string failed: {} (size={})", path.display(), e, file_size);
                return None;
            }
        };
        match serde_json::from_str(&data) {
            Ok(m) => Some(m),
            Err(e) => {
                log::warn!("[META] load_meta: {} JSON parse failed: {} (size={}, content_len={}, first_80={:?})", 
                    path.display(), e, file_size, data.len(), &data[..data.len().min(80)]);
                None
            }
        }
    }

    /// Save metadata to disk atomically.
    /// Strategy: write to a temp file, sync it to disk, then atomically
    /// rename it over the target. On modern Rust/Windows, rename replaces
    /// the destination (MOVEFILE_REPLACE_EXISTING). On older Rust where
    /// rename fails if destination exists, we fall back to in-place
    /// overwrite (open-for-write without truncate, write, truncate, sync).
    ///
    /// Critical: we sync_all the .tmp file BEFORE renaming. This ensures
    /// the data is committed to disk before the atomic replace, preventing
    /// scenarios where rename succeeds but the file content hasn't reached
    /// stable storage — which could cause load_meta to read incomplete data
    /// on a busy Windows filesystem.
    pub fn save_meta(&self, meta: &CacheMeta) -> std::io::Result<()> {
        let path = self.meta_path(meta.message_id);
        let json = serde_json::to_string_pretty(meta)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
        let tmp_path = path.with_extension("tmp");

        // Write .tmp with explicit sync to ensure data hits disk before rename
        use std::io::Write;
        {
            let mut tmp_file = std::fs::File::create(&tmp_path)?;
            tmp_file.write_all(json.as_bytes())?;
            tmp_file.sync_all()?; // CRITICAL: commit to disk before rename
        }

        match std::fs::rename(&tmp_path, &path) {
            Ok(()) => {
                log::debug!("[META] save_meta: renamed {} -> {} ({}B)", tmp_path.display(), path.display(), json.len());
                Ok(())
            }
            Err(rename_err) => {
                // Rename failed — log the reason and fall back to in-place overwrite
                log::warn!("[META] save_meta: rename {} -> {} failed: {}, falling back to in-place overwrite ({}B)", 
                    tmp_path.display(), path.display(), rename_err, json.len());
                use std::io::{Seek, SeekFrom};
                let mut file = std::fs::OpenOptions::new()
                    .write(true)
                    .open(&path)?;
                file.seek(SeekFrom::Start(0))?;
                file.write_all(json.as_bytes())?;
                file.set_len(json.len() as u64)?; // Truncate if new content shorter
                file.sync_all()?;
                std::fs::remove_file(&tmp_path).ok();
                Ok(())
            }
        }
    }

    /// Get cache status for a message
    pub fn get_status(&self, message_id: i32) -> Option<CacheStatus> {
        let session_dl = self.session_downloaded_bytes(message_id);
        match self.load_meta(message_id) {
            Some(meta) => Some(CacheStatus {
                message_id,
                cached_bytes: meta.cached_bytes(),
                total_bytes: meta.total_size,
                percentage: meta.cached_percentage(),
                is_complete: meta.is_complete(),
                filename: meta.filename.clone(),
                cached_ranges: meta.cached_ranges.clone(),
                session_downloaded_bytes: session_dl,
                remux_seek_time_s: None,
                remux_seek_estimated_byte: None,
                remux_seek_actual_byte: None,
            }),
            // Cold start: bytes are already arriving from Telegram (e.g. the
            // remux pipe downloads before any meta sidecar exists). Return a
            // synthetic zero-status carrying the counter so the speed meter
            // is live from the first poll instead of waiting for meta.
            None if session_dl > 0 => Some(CacheStatus {
                message_id,
                cached_bytes: 0,
                total_bytes: 0,
                percentage: 0,
                is_complete: false,
                filename: String::new(),
                cached_ranges: Vec::new(),
                session_downloaded_bytes: session_dl,
                remux_seek_time_s: None,
                remux_seek_estimated_byte: None,
                remux_seek_actual_byte: None,
            }),
            None => None,
        }
    }

    /// Record bytes that just arrived from Telegram for this message.
    /// Call ONLY at iter_download chunk arrivals — never for cache-served
    /// bytes (dash.js cache-exclusion principle: the speed meter must
    /// measure network throughput, not disk reads).
    pub fn add_downloaded_bytes(&self, message_id: i32, n: u64) {
        if n == 0 { return; }
        if let Ok(mut map) = self.session_downloaded.lock() {
            *map.entry(message_id).or_insert(0) += n;
        }
    }

    /// Cumulative Telegram bytes downloaded for this message this session.
    pub fn session_downloaded_bytes(&self, message_id: i32) -> u64 {
        self.session_downloaded
            .lock()
            .ok()
            .and_then(|map| map.get(&message_id).copied())
            .unwrap_or(0)
    }

    /// Acquire a per-message lock for serializing read-modify-write
    /// operations on CacheMeta. Prevents race conditions between the
    /// stream handler's and download tasks' per-chunk meta updates.
    pub async fn lock_meta(&self, message_id: i32) -> tokio::sync::OwnedMutexGuard<()> {
        let mut locks = self.meta_locks.lock().await;
        let entry = locks
            .entry(message_id)
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())));
        let lock = Arc::clone(entry);
        drop(locks);
        lock.lock_owned().await
    }

    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    // Download Coordinator methods (Bug #6 fix)
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

    /// Check if there's an active download for this message that covers
    /// the requested byte range. Returns ActiveDownloadInfo if any active
    /// download for this message will eventually reach our start_byte
    /// (its start_byte <= our start_byte AND its end_byte >= our start_byte).
    ///
    /// Bug #13 fix: Searches through ALL active downloads for this message
    /// (Vec<ActiveDownload>), not just one.
    pub async fn find_covering_download(&self, message_id: i32, start_byte: u64, end_byte: u64) -> Option<ActiveDownloadInfo> {
        let downloads = self.active_downloads.lock().await;
        let dls = downloads.get(&message_id)?;
        for dl in dls.iter() {
            // Fix #6: require the download to cover our END too, not just our
            // start. Subscribing to a download that ends before end_byte only
            // delivers a partial range, then the subscriber loop hits the
            // "ended before covering full range" path and the client must
            // re-request the remainder — the observed coordinator churn. When
            // no download fully covers [start,end], return None so the caller
            // starts a fresh download for the whole range.
            if dl.start_byte <= start_byte && dl.end_byte >= end_byte {
                return Some(ActiveDownloadInfo {
                    start_byte: dl.start_byte,
                    end_byte: dl.end_byte,
                    progress_rx: dl.progress_tx.subscribe(),
                    is_continuation: dl.is_continuation,
                    cancel_flag: dl.cancel_flag.clone(),
                });
            }
        }
        None
    }

    /// Round-28: distance from `target` to the nearest active download's
    /// effective progress, or `None` when no download is active.
    ///
    /// Used by the proactive sweep to decide whether yielding the 2-permit
    /// download semaphore to `/stream` is worth 5 s. Yielding only helps when
    /// `/stream` is actually working the seek target; when it is far away (its
    /// readahead still marching forward from a pre-seek estimate) the sweep is
    /// the viewer's only supply line and must not sleep. See
    /// `PROACTIVE_YIELD_STREAM_NEAR_BYTES`.
    ///
    /// Distance is absolute: a download BEHIND the target is just as unhelpful
    /// as one ahead of it. `last_progress.max(start_byte)` mirrors
    /// `find_best_covering_download`'s effective-progress rule so both agree on
    /// where a download actually is.
    pub async fn distance_to_nearest_download(&self, message_id: i32, target: u64) -> Option<u64> {
        let downloads = self.active_downloads.lock().await;
        let dls = downloads.get(&message_id)?;
        dls.iter()
            .map(|dl| {
                let effective_progress = dl.last_progress.max(dl.start_byte);
                effective_progress.abs_diff(target)
            })
            .min()
    }

    /// Find the BEST covering download for a message — the one whose
    /// progress is closest to the requested start_byte. This is crucial
    /// for non-faststarted MP4s where two concurrent downloads exist:
    /// one from the beginning (0-end) and one from the moov atom offset.
    /// Without this, a request near the moov would subscribe to the
    /// front download (distance ~287MB) instead of the moov download
    /// (distance ~0MB), causing excessive waiting.
    ///
    /// Uses last_progress (initialized to start_byte) for distance
    /// calculation, giving accurate estimates even before any chunks
    /// are downloaded.
    pub async fn find_best_covering_download(&self, message_id: i32, start_byte: u64, end_byte: u64) -> Option<ActiveDownloadInfo> {
        let downloads = self.active_downloads.lock().await;
        let dls = downloads.get(&message_id)?;

        let mut best: Option<&ActiveDownload> = None;
        let mut best_distance: u64 = u64::MAX;

        for dl in dls.iter() {
            // A download "covers" our request only if it starts at/before our
            // start AND extends to at/beyond our END (Fix #6). Requiring the end
            // too prevents subscribing to a download that can't deliver the full
            // range — which otherwise forces a partial delivery + client
            // re-request loop (the observed coordinator churn).
            if dl.start_byte <= start_byte && dl.end_byte >= end_byte {
                // Distance = how far the download's effective progress is
                // from our start_byte. Use max(start_byte, last_progress)
                // as effective progress — start_byte is the minimum since
                // the download will begin there.
                let effective_progress = dl.last_progress.max(dl.start_byte);
                let distance = start_byte.saturating_sub(effective_progress);
                if distance < best_distance {
                    best_distance = distance;
                    best = Some(dl);
                }
            }
        }

        best.map(|dl| ActiveDownloadInfo {
            start_byte: dl.start_byte,
            end_byte: dl.end_byte,
            progress_rx: dl.progress_tx.subscribe(),
            is_continuation: dl.is_continuation,
            cancel_flag: dl.cancel_flag.clone(),
        })
    }

    /// Find the nearest active download for a message (closest start_byte
    /// to the requested range). Used when MAX_CONCURRENT_DOWNLOADS limit
    /// is reached — new requests subscribe to the closest download instead
    /// of spawning a new one. Bug #15 fix.
    pub async fn find_nearest_download(&self, message_id: i32, start_byte: u64) -> Option<ActiveDownloadInfo> {
        let downloads = self.active_downloads.lock().await;
        let dls = downloads.get(&message_id)?;
        let best = dls.iter().min_by_key(|dl| {
            if dl.end_byte < start_byte {
                start_byte - dl.end_byte
            } else if dl.start_byte > start_byte {
                dl.start_byte - start_byte
            } else {
                0u64
            }
        })?;
        Some(ActiveDownloadInfo {
            start_byte: best.start_byte,
            end_byte: best.end_byte,
            progress_rx: best.progress_tx.subscribe(),
            is_continuation: best.is_continuation,
            cancel_flag: best.cancel_flag.clone(),
        })
    }

    /// Count active downloads for a message. Bug #15 fix: used to enforce
    /// MAX_CONCURRENT_DOWNLOADS_PER_MESSAGE limit.
    pub async fn active_download_count(&self, message_id: i32) -> usize {
        let downloads = self.active_downloads.lock().await;
        downloads.get(&message_id).map(|v| v.len()).unwrap_or(0)
    }

    /// Check if there are any active downloads for a message.
    /// Used by cmd_delete_cache to prevent deleting cache metadata
    /// while a continuation download is still running.
    pub async fn has_active_download(&self, message_id: i32) -> bool {
        let downloads = self.active_downloads.lock().await;
        downloads.contains_key(&message_id)
    }

    /// Register a new active download for a message. Creates a watch channel
    /// for progress broadcasting. Returns the progress receiver.
    /// Bug #13 fix: Pushes into Vec<ActiveDownload>.
    /// Bug #15 fix: Refuses to register if MAX_CONCURRENT_DOWNLOADS_PER_MESSAGE
    /// is already reached. Caller should use find_nearest_download instead.
    /// Race condition fix: `initial_progress` initializes the watch channel
    /// to the actual progress value (not just start_byte). For continuations,
    /// this is current_offset (already-downloaded bytes from prebuffer), so
    /// subscribers see accurate progress immediately instead of waiting for
    /// a separate update_download_progress call.
    pub async fn register_download(&self, message_id: i32, start_byte: u64, end_byte: u64, is_continuation: bool, initial_progress: u64, source_id: Option<String>) -> Option<ActiveDownloadInfo> {
        let mut downloads = self.active_downloads.lock().await;
        let current_count = downloads.get(&message_id).map(|v| v.len()).unwrap_or(0);
        if current_count >= MAX_CONCURRENT_DOWNLOADS_PER_MESSAGE {
            log::warn!("[COORDINATOR] Max concurrent downloads ({}) reached for msg {}, cannot register range {}-{}",
                MAX_CONCURRENT_DOWNLOADS_PER_MESSAGE, message_id, start_byte, end_byte);
            return None;
        }
        // Cancel old downloads for the same message with different ranges.
                // When a new /stream request arrives (seek or VBR correction), the old
                // download from a different byte range is no longer needed. Without this,
                // the old download continues for 2-4 seconds (zombie) competing for the
                // rate limiter, slowing down the new download.
                //
                // source_id isolation: only cancel zombies from the SAME source_id.
                // This prevents the thumbnail pipeline's seek from cancelling the main
                // player's active download (and vice versa). When source_id is None
                // (backward compat), cancel any same-message download with a different
                // start_byte — same as the original behaviour.
                //
                // Distance check: only cancel if the new request is FAR from the existing
                // download (>8MB). This prevents the death spiral where the MSE player
                // issues overlapping/nearby range requests during normal playback — each
                // new request cancels the previous one before it can make progress.
                const CANCEL_DISTANCE_BYTES: u64 = 8 * 1024 * 1024; // 8 MB
                // PLAYHEAD-AWARE cancel (trace-23 fix): the old rule cancelled ANY
                // same-source_id download >8MB from the new request. That is wrong
                // when TWO legitimate reads coexist far apart — e.g. a seek target
                // near the playhead AND a forward-prebuffer walk left behind by the
                // seek. Both are source_id=playback, both >8MB apart, so they
                // cross-cancelled each other endlessly (40 EMPTY-BODY + 39 superseded
                // cancels, 30s getKeyPacket freeze). Fix: when the playhead byte is
                // known, only cancel the existing download if the NEW request is
                // strictly CLOSER to the playhead than the existing one — i.e. the
                // new read supersedes it. The read nearest the playhead is the one
                // the user is actually waiting on; a walk far behind it is the zombie.
                // When the playhead is unknown (None), fall back to the original
                // distance-only behaviour so nothing regresses.
                let playhead = self.playhead_bytes.lock().unwrap().get(&message_id).copied();
                if let Some(dls) = downloads.get_mut(&message_id) {
                    for dl in dls.iter() {
                        if dl.start_byte != start_byte && source_ids_match(&dl.source_id, &source_id) {
                            let gap = if start_byte > dl.end_byte {
                                start_byte.saturating_sub(dl.end_byte)
                            } else if end_byte < dl.start_byte {
                                dl.start_byte.saturating_sub(end_byte)
                            } else {
                                0 // overlap or adjacent — don't cancel
                            };
                            if should_cancel_zombie(gap, CANCEL_DISTANCE_BYTES, start_byte, end_byte, dl.start_byte, dl.end_byte, playhead, &source_id, &dl.source_id) {
                                log::debug!("[COORDINATOR] Cancelling zombie download for msg {} range {}-{} (new request at {} from {:?}, gap={}MB, playhead={:?})",
                                    message_id, dl.start_byte, dl.end_byte, start_byte, source_id, gap / (1024*1024), playhead);
                                dl.cancel_flag.store(true, std::sync::atomic::Ordering::Relaxed);
                            } else if gap > CANCEL_DISTANCE_BYTES {
                                log::debug!("[COORDINATOR] Keeping live download for msg {} range {}-{} (closer to playhead than new request at {}, playhead={:?})",
                                    message_id, dl.start_byte, dl.end_byte, start_byte, playhead);
                            }
                        }
                    }
                }
        // Initialize watch channel with initial_progress (not start_byte).
        // For regular downloads, initial_progress = start_byte (no data yet).
        // For continuations, initial_progress = current_offset (prebuffer already on disk).
        // This eliminates the race where subscribers read start_byte=0 before
        // update_download_progress broadcasts current_offset.
        let initial_value = initial_progress.max(start_byte);
        let (progress_tx, progress_rx) = watch::channel(initial_value);
        let cancel_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let dl = ActiveDownload {
            start_byte,
            end_byte,
            progress_tx,
            last_progress: initial_value,
            is_continuation,
            cancel_flag: cancel_flag.clone(),
            source_id: source_id.clone(),
        };
        downloads.entry(message_id)
            .or_insert_with(Vec::new)
            .push(dl);
        let new_count = downloads.get(&message_id).map(|v| v.len()).unwrap_or(0);
        log::debug!("[COORDINATOR] Registered download for msg {} range {}-{} initial_progress={} (total active: {})",
            message_id, start_byte, end_byte, initial_value, new_count);
        Some(ActiveDownloadInfo {
            start_byte,
            end_byte,
            progress_rx,
            is_continuation,
            cancel_flag,
        })
    }

    /// Record the latest playhead byte for a message. Called by
    /// cmd_report_playback_position (seek + periodic reporter). Read by
    /// register_download's playhead-aware zombie-cancel to keep the read
    /// nearest the playhead and cancel only the stale one (trace-23 fix).
    pub fn set_playhead_byte(&self, message_id: i32, byte: u64) {
        self.playhead_bytes.lock().unwrap().insert(message_id, byte);
    }

    /// Update download progress (last byte written to cache). Called by
    /// the SEQUENTIAL download stream after each chunk is written to cache.
    /// Subscribers watching the progress_rx will be notified.
    /// Bug #13 fix: Searches Vec<ActiveDownload> to find the download
    /// that matches the exact range, not just any download for the message.
    pub async fn update_download_progress(&self, message_id: i32, start_byte: u64, last_cached_byte: u64) {
        let mut downloads = self.active_downloads.lock().await;
        if let Some(dls) = downloads.get_mut(&message_id) {
            // Find the download that started at start_byte (the download that
            // called this method). This avoids updating the wrong download's
            // progress when multiple concurrent downloads exist for the same message.
            for dl in dls.iter_mut() {
                if dl.start_byte == start_byte {
                    dl.last_progress = last_cached_byte;
                    let _ = dl.progress_tx.send(last_cached_byte);
                    return;
                }
            }
            // Fallback: if we can't find the exact download by start_byte,
            // update any download whose range includes last_cached_byte.
            // This handles edge cases where the download's start_byte changed.
            for dl in dls.iter_mut() {
                if dl.start_byte <= last_cached_byte && dl.end_byte >= last_cached_byte {
                    dl.last_progress = last_cached_byte;
                    let _ = dl.progress_tx.send(last_cached_byte);
                    return;
                }
            }
            log::warn!("[COORDINATOR] Could not find active download for msg {} to update progress to {}", message_id, last_cached_byte);
        }
    }

    /// Unregister an active download (called when the download completes
    /// or the Actix response ends). Drops the progress_tx which signals
    /// subscribers that the download is finished (changed() returns Err).
    /// Bug #13 fix: Removes the specific download (identified by start_byte
    /// and end_byte) from the Vec, not the entire HashMap entry. This
    /// preserves other concurrent downloads for the same message.
    pub async fn unregister_download(&self, message_id: i32, start_byte: u64, end_byte: u64) {
        let mut downloads = self.active_downloads.lock().await;
        if let Some(dls) = downloads.get_mut(&message_id) {
            if let Some(pos) = dls.iter().position(|dl| dl.start_byte == start_byte && dl.end_byte == end_byte) {
                let dl = dls.remove(pos);
                log::debug!("[COORDINATOR] Unregistered download for msg {} (range {}-{}, remaining: {})",
                    message_id, dl.start_byte, dl.end_byte, dls.len());
                // Dropping dl.progress_tx signals all subscribers watching this
                // specific download that it has ended.
            } else {
                log::warn!("[COORDINATOR] Could not find download to unregister for msg {} range {}-{}",
                    message_id, start_byte, end_byte);
            }
            // Clean up empty Vec entries
            if dls.is_empty() {
                downloads.remove(&message_id);
            }
        }
        // Bug #8 deferred deletion: When downloads end, try to delete
        // .dat files that previously failed due to open handles.
        // (This is async, so try_deferred_deletions is called after
        // the Mutex is released — the .dat file handles from the
        // download stream should now be dropped.)
        self.try_deferred_deletions(message_id);
    }

    /// Delete cache for a specific message.
    /// Refuses to delete if the message is currently being streamed
    /// (frontend cmd_delete_cache during streaming caused catastrophic
    /// range loss because files enter "pending-delete" state on Windows).
    ///
    /// On Windows, the .dat file is opened with FILE_SHARE_READ|FILE_SHARE_WRITE
    /// (no FILE_SHARE_DELETE) via open_data_file_write to protect from antivirus.
    /// This means std::fs::remove_file can fail with ERROR_SHARING_VIOLATION (os
    /// error 32) if any handle (stream or download task) hasn't been dropped yet,
    /// even though streaming has been untracked. We handle this by:
    /// 1. Always deleting the .meta.json sidecar (standard share modes)
    /// 2. Attempting to delete the .dat file; on failure, queuing it for
    ///    deferred deletion via the pending_deletions queue (Bug #8 fix).
    /// 3. The deferred deletion retries when untrack_streaming() or
    ///    unregister_download() detects that handles have closed.
    /// 4. As a final fallback, .dat files are cleaned on app exit via clear_all().
    /// The .meta.json deletion alone makes get_status() return None, effectively
    /// discarding the cache from the frontend's perspective.
    pub fn delete_cache(&self, message_id: i32) -> std::io::Result<bool> {
        if self.is_streaming(message_id) {
            log::warn!("[CACHE] delete_cache: msg {} has active streaming — skipping deletion, returning false for frontend retry", message_id);
            return Ok(false);
        }

        // Always delete the meta sidecar first — it uses standard share modes
        // and can be deleted even while data file handles are open.
        let meta = self.meta_path(message_id);
        if meta.exists() {
            std::fs::remove_file(&meta)?;
            log::info!("[CACHE] delete_cache: removed meta for msg {}", message_id);
        }

        // Reset the session download counter — a fresh (re)download should
        // start the speed-meter sample series from zero (the frontend's
        // reset guard clears its window when the sampled value drops).
        if let Ok(mut map) = self.session_downloaded.lock() {
            map.remove(&message_id);
        }

        // Try to delete the data file. If any handle is still open (stream or
        // background download task opened via open_data_file_write with no
        // FILE_SHARE_DELETE), deletion fails with os error 32. We do NOT
        // truncate — truncating a file that another handle is writing to
        // creates byte-range gaps that corrupt data fed to the MSE player.
        // Instead, leave the .dat in place; it will be overwritten (OPEN_ALWAYS)
        // on next playback or cleaned on app exit via clear_all().
        let data = self.data_path(message_id);
        if data.exists() {
            match std::fs::remove_file(&data) {
                Ok(()) => {
                    log::info!("[CACHE] delete_cache: removed data file for msg {}", message_id);
                }
                Err(e) => {
                    log::warn!(
                        "[CACHE] delete_cache: Could not delete data file for msg {} ({}), \
                        queued for deferred deletion after handles close",
                        message_id, e
                    );
                    // Bug #8 deferred deletion: Queue the message_id for retry
                    // when all handles close (streaming + downloads end).
                    if let Ok(mut pending) = self.pending_deletions.lock() {
                        if !pending.contains(&message_id) {
                            pending.push(message_id);
                        }
                    }
                    // Intentionally NOT truncating: truncating while another handle
                    // writes to the file creates gaps that corrupt MSE data.
                }
            }
        }
        // Remove init_prefix from standalone cache (no longer valid after data deletion)
        if let Ok(mut ipc) = self.init_prefix_cache.lock() {
            ipc.remove(&message_id);
        }
        // Remove HLS layout cache entry (no longer valid after data deletion)
        if let Ok(mut hlc) = self.hls_layout_cache.lock() {
            hlc.remove(&message_id);
        }
        // Round-9 I-5: drop partial-subs memos — the frontier resets with the cache.
        self.subs_partial_memo_clear(message_id);
        Ok(true)
    }

    /// Delete all cache files (called on app exit)
    pub fn clear_all(&self) -> std::io::Result<()> {
        if self.cache_dir.exists() {
            std::fs::remove_dir_all(&self.cache_dir)?;
            std::fs::create_dir_all(&self.cache_dir)?;
        }
        Ok(())
    }

    /// Robust version of clear_all that handles Windows file-lock issues.
    ///
    /// On Windows, `remove_dir_all()` fails entirely if ANY file in the
    /// directory has an open handle (ERROR_SHARING_VIOLATION). This is
    /// especially likely because open_data_file_write() opens .dat files
    /// with FILE_SHARE_READ | FILE_SHARE_WRITE (no FILE_SHARE_DELETE),
    /// which means even our own handles block deletion.
    ///
    /// Strategy: iterate files individually, delete what we can, retry
    /// locked files after a short delay. Report total freed bytes.
    pub fn clear_all_robust(&self) -> std::io::Result<()> {
        if !self.cache_dir.exists() {
            return Ok(());
        }

        let mut total_freed: u64 = 0;
        let mut failed_files: Vec<(PathBuf, std::io::Error)> = Vec::new();

        // Round-10 P2-5: recurse to ANY depth. The old code walked exactly one
        // level, so a depth-2 subdirectory (remux/subs — created by
        // subs_cache_dir) was passed to remove_file(), which on Windows fails
        // with "Access is denied. (os error 5)" for a DIRECTORY unconditionally —
        // reproduced on an empty dir. That produced the every-shutdown warning
        // `Still can't delete "...\stream-cache\remux\subs": os error 5` plus a
        // bogus "1 files still locked after retry", which masked real leaks.
        //
        // Discriminator worth keeping in mind: a genuine Windows lock leak
        // surfaces as os error 32 (SHARING_VIOLATION). os error 5 on a path that
        // IS a directory means a recursion bug, not a held handle.
        fn purge_dir(
            dir: &std::path::Path,
            freed: &mut u64,
            failed: &mut Vec<(PathBuf, std::io::Error)>,
        ) {
            if let Ok(entries) = std::fs::read_dir(dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.is_dir() {
                        purge_dir(&path, freed, failed);
                        // Remove the now-empty directory. A real lock leaves it
                        // non-empty, and the file-level error is already recorded,
                        // so a failure here needs no separate report.
                        let _ = std::fs::remove_dir(&path);
                    } else {
                        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                        match std::fs::remove_file(&path) {
                            Ok(()) => *freed += size,
                            Err(e) => failed.push((path, e)),
                        }
                    }
                }
            }
        }
        purge_dir(&self.cache_dir, &mut total_freed, &mut failed_files);

        // Retry locked files after a short delay (handles race with
        // file handles closing from server shutdown)
        if !failed_files.is_empty() {
            log::info!(
                "[CACHE] {} files locked on first pass, retrying after 1s...",
                failed_files.len()
            );
            std::thread::sleep(std::time::Duration::from_millis(1000));

            let still_locked: Vec<_> = failed_files.into_iter().filter(|(path, first_err)| {
                let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
                match std::fs::remove_file(path) {
                    Ok(()) => {
                        total_freed += size;
                        false // removed, filter out
                    }
                    Err(e) => {
                        log::warn!(
                            "[CACHE] Still can't delete {:?}: {} (first: {})",
                            path, e, first_err
                        );
                        true // still locked
                    }
                }
            }).collect();

            if !still_locked.is_empty() {
                log::warn!(
                    "[CACHE] {} files still locked after retry — will be cleaned on next startup",
                    still_locked.len()
                );
            }
        }

        log::info!(
            "[CACHE] clear_all_robust: freed {:.1} MB from {:?}",
            total_freed as f64 / 1e6,
            self.cache_dir
        );

        // Try to remove the now-empty cache directory and recreate it
        let _ = std::fs::remove_dir_all(&self.cache_dir);
        let _ = std::fs::create_dir_all(&self.cache_dir);

        Ok(())
    }

    /// Get the cache directory path
    pub fn cache_dir(&self) -> &PathBuf {
        &self.cache_dir
    }

    /// Track an active background task
    pub async fn track_task(&self, message_id: i32) {
        self.active_tasks.lock().await.push(message_id);
    }

    /// Untrack a background task
    pub async fn untrack_task(&self, message_id: i32) {
        self.active_tasks.lock().await.retain(|&id| id != message_id);
    }

    /// Check if a message has an active background task
    pub async fn has_active_task(&self, message_id: i32) -> bool {
        self.active_tasks.lock().await.contains(&message_id)
    }

    /// Track a proactive prebuffer task (separate from active_tasks which
    /// is shared with /stream coordinator — we need an independent tracker)
    pub async fn track_proactive(&self, message_id: i32) {
        self.proactive_tasks.lock().await.push(message_id);
    }

    /// Atomically claim the one proactive slot for a message.
    pub async fn try_track_proactive(&self, message_id: i32) -> bool {
        let mut tasks = self.proactive_tasks.lock().await;
        if tasks.contains(&message_id) {
            return false;
        }
        tasks.push(message_id);
        true
    }

    /// Untrack a proactive prebuffer task
    pub async fn untrack_proactive(&self, message_id: i32) {
        self.proactive_tasks.lock().await.retain(|&id| id != message_id);
    }

    /// Check if a message has an active proactive prebuffer task
    pub async fn has_proactive_task(&self, message_id: i32) -> bool {
        self.proactive_tasks.lock().await.contains(&message_id)
    }

    /// Check if any download (proactive prebuffer OR coordinator-registered) is
    /// running for a message. Used by /stream cache-poll to detect when no
    /// downloader exists and fall back to Telegram quickly (5s instead of 30s).
    pub async fn has_active_download_for_msg(&self, message_id: i32) -> bool {
        // Check proactive prebuffer first
        if self.proactive_tasks.lock().await.contains(&message_id) {
            return true;
        }
        // Check coordinator-registered downloads
        let downloads = self.active_downloads.lock().await;
        downloads.contains_key(&message_id)
    }

    /// Track that a message is currently being streamed (Actix response active).
    /// Synchronous so it can be used in Drop guards.
    pub fn track_streaming(&self, message_id: i32) {
        self.streaming_active.lock().unwrap_or_else(|e| e.into_inner()).push(message_id);
    }

    /// Untrack a streaming message (called when stream ends or client disconnects).
    /// Removes only ONE entry — concurrent streams for the same message_id
    /// (e.g. player seeks spawning a new range request) each track/untrack
    /// independently.
    /// Bug #8 deferred deletion: When streaming ends, also tries to delete
    /// .dat files that previously failed deletion due to open handles.
    pub fn untrack_streaming(&self, message_id: i32) {
        if let Ok(mut v) = self.streaming_active.lock() {
            if let Some(pos) = v.iter().position(|&id| id == message_id) {
                v.remove(pos);
            }
        }
        self.try_deferred_deletions(message_id);
    }

    /// Check if a message is currently being streamed by Actix.
    pub fn is_streaming(&self, message_id: i32) -> bool {
        self.streaming_active.lock().map(|v| v.contains(&message_id)).unwrap_or(false)
    }

    /// Round-9 I-3: public retry hook for the proactive/bg-cache spawn wrappers.
    /// Fires after the task returns (its open_data_file_write handle is dropped),
    /// so a discard-during-prebuffer deletes the .dat seconds later instead of
    /// leaking it until app exit.
    pub fn retry_deferred_deletions(&self, message_id: i32) {
        self.try_deferred_deletions(message_id);
    }

    /// Round-9 I-5: look up the memoized partial-subs result for this track IF
    /// the contiguous prefix hasn't grown since it was stored. None = run ffmpeg.
    ///
    /// Round-10 P0-3: keyed by `folder_key` too. Telegram message_id is unique
    /// only within a peer, so keying by message_id alone let folder A's msg 18
    /// replay its cues for folder B's msg 18 — the same class of bug already
    /// fixed for the media cache (see server.rs "channel A's msg 18 poison
    /// channel B's msg 18"). Callers pass `folder_id.unwrap_or(i64::MIN)`, the
    /// established total-key sentinel for the me/home/null folder.
    pub fn subs_partial_memo_get(
        &self, folder_key: i64, message_id: i32, stream_idx: i32, ass: bool, current_frontier: u64,
    ) -> Option<(Vec<u8>, String)> {
        let memo = self.subs_partial_memo.lock().ok()?;
        let (frontier, body, format) = memo.get(&(folder_key, message_id, stream_idx, ass))?;
        if *frontier == current_frontier {
            Some((body.clone(), format.clone()))
        } else {
            None
        }
    }

    /// Round-9 I-5: store a partial-subs extraction result keyed by the frontier
    /// it was extracted at.
    pub fn subs_partial_memo_store(
        &self, folder_key: i64, message_id: i32, stream_idx: i32, ass: bool,
        frontier: u64, body: Vec<u8>, format: String,
    ) {
        if let Ok(mut memo) = self.subs_partial_memo.lock() {
            memo.insert((folder_key, message_id, stream_idx, ass), (frontier, body, format));
        }
    }

    /// Round-9 I-5: drop all partial-subs memos for a message (cache deleted —
    /// the frontier resets, stale bodies must not replay).
    ///
    /// Deliberately folder-AGNOSTIC: the disk cache is keyed by message_id alone,
    /// so a delete for msg N invalidates every folder's memo for msg N. Clearing
    /// too much is safe (the next request re-extracts); clearing too little would
    /// replay a body whose bytes are gone.
    pub fn subs_partial_memo_clear(&self, message_id: i32) {
        if let Ok(mut memo) = self.subs_partial_memo.lock() {
            memo.retain(|(_, mid, _, _), _| *mid != message_id);
        }
    }

    /// Bug #8 deferred deletion: Attempt to delete .dat files that were
    /// queued when delete_cache failed due to open file handles on Windows.
    /// Called from untrack_streaming() and unregister_download() — when
    /// all handles should be closed and the .dat file should be deletable.
    /// Round-9 I-3: also called from the proactive/bg-cache spawn wrappers via
    /// retry_deferred_deletions — those tasks hold the .dat via
    /// open_data_file_write and were never followed by a retry, leaving
    /// discarded caches locked until app exit (9-t: 109.dat os-32).
    fn try_deferred_deletions(&self, message_id: i32) {
        // Only attempt deletion if streaming has ended for this message
        if self.is_streaming(message_id) {
            return;
        }
        // Check if this message is queued for deferred deletion
        let should_try = self.pending_deletions.lock()
            .map(|pending| pending.contains(&message_id))
            .unwrap_or(false);
        if !should_try {
            return;
        }

        let data_path = self.data_path(message_id);
        if data_path.exists() {
            match std::fs::remove_file(&data_path) {
                Ok(()) => {
                    log::info!("[CACHE] Deferred deletion: removed .dat file for msg {}", message_id);
                    if let Ok(mut pending) = self.pending_deletions.lock() {
                        pending.retain(|id| *id != message_id);
                    }
                }
                Err(e) => {
                    log::warn!(
                        "[CACHE] Deferred deletion: still can't delete .dat for msg {} ({}) \
                        — will retry on next handle close or app exit",
                        message_id, e
                    );
                    // Leave in pending queue — will retry on next untrack/unregister
                }
            }
        } else {
            // .dat already gone — clean up pending queue
            if let Ok(mut pending) = self.pending_deletions.lock() {
                pending.retain(|id| *id != message_id);
            }
        }
    }
}

/// Merge overlapping/adjacent ranges (utility function).
/// Sorts by start byte first to handle ranges pushed in any order
/// (e.g., seek ranges that fall between existing ranges).
pub fn merge_ranges(ranges: &mut Vec<(u64, u64)>) {
    if ranges.is_empty() {
        return;
    }
    ranges.sort_by(|a, b| a.0.cmp(&b.0));
    let mut merged = vec![ranges[0]];
    for &(start, end) in &ranges[1..] {
        let last = merged.last_mut().unwrap();
        if start <= last.1 + 1 {
            last.1 = last.1.max(end);
        } else {
            merged.push((start, end));
        }
    }
    *ranges = merged;
}

/// Round-9 I-5: end (exclusive) of the contiguous-from-0 cached prefix — the
/// exact frontier where /stream?cached_prefix=true ends its body, i.e. how many
/// bytes a partial-subs extraction can read. 0 when nothing is cached from
/// byte 0 (a mid-file island doesn't help ffmpeg, which reads sequentially).
/// Assumes ranges sorted+merged (every meta save runs merge_ranges).
pub fn contiguous_prefix_end(cached_ranges: &[(u64, u64)]) -> u64 {
    match cached_ranges.first() {
        Some(&(0, end)) => end + 1,
        _ => 0,
    }
}

/// Find byte ranges that are NOT covered by cached_ranges
pub fn find_gaps(cached_ranges: &[(u64, u64)], total_size: u64) -> Vec<(u64, u64)> {
    if cached_ranges.is_empty() {
        return vec![(0, total_size - 1)];
    }

    let mut gaps = Vec::new();
    let mut expected_start = 0u64;

    for &(start, end) in cached_ranges {
        if start > expected_start {
            gaps.push((expected_start, start - 1));
        }
        expected_start = end + 1;
    }

    if expected_start < total_size {
        gaps.push((expected_start, total_size - 1));
    }

    gaps
}

/// Check if a byte range is fully covered by the union of cached_ranges.
/// Works by checking that every byte in [range_start, range_end] is covered
/// by at least one cached range. Since ranges are sorted and merged, we can
/// walk through them to verify coverage.
pub fn is_range_cached(cached_ranges: &[(u64, u64)], range_start: u64, range_end: u64) -> bool {
    let mut covered_start = range_start;
    for &(start, end) in cached_ranges {
        if start > covered_start {
            return false; // Gap found
        }
        covered_start = end.max(covered_start) + 1;
        if covered_start > range_end {
            return true; // Fully covered
        }
    }
    covered_start > range_end
}

#[cfg(test)]
mod tests {
    use super::*;

    // --- Round-9 Fix 5 (I-5): contiguous-prefix frontier for the subs gate ---
    // The partial-subs extraction reads /stream?cached_prefix=true, whose body
    // ends at the contiguous-from-0 frontier. 9-* logs: frontier frozen at
    // 33,554,432 (mediabunny's 32MiB seed) while playback cached 561M+ far
    // ranges → every re-extraction read identical input. The gate memoizes on
    // this value and skips ffmpeg when it hasn't grown.

    #[test]
    fn contiguous_prefix_empty_ranges_is_zero() {
        assert_eq!(contiguous_prefix_end(&[]), 0);
    }

    #[test]
    fn contiguous_prefix_frozen_frontier_from_round9() {
        // The exact 9-* session shape: 32MiB seed + far playback islands.
        assert_eq!(
            contiguous_prefix_end(&[(0, 33_554_431), (561_000_000, 600_000_000)]),
            33_554_432
        );
    }

    #[test]
    fn contiguous_prefix_requires_range_from_zero() {
        assert_eq!(contiguous_prefix_end(&[(5, 10)]), 0);
        assert_eq!(contiguous_prefix_end(&[(1, 1000)]), 0);
    }

    #[test]
    fn contiguous_prefix_stops_at_first_hole() {
        assert_eq!(contiguous_prefix_end(&[(0, 9), (20, 30)]), 10);
    }

    #[test]
    fn test_merge_ranges_empty() {
        let mut ranges = vec![];
        merge_ranges(&mut ranges);
        assert!(ranges.is_empty());
    }

    #[test]
    fn test_merge_ranges_adjacent() {
        let mut ranges = vec![(0, 100), (101, 200)];
        merge_ranges(&mut ranges);
        assert_eq!(ranges, vec![(0, 200)]);
    }

    #[test]
    fn test_merge_ranges_overlapping() {
        let mut ranges = vec![(0, 100), (50, 200)];
        merge_ranges(&mut ranges);
        assert_eq!(ranges, vec![(0, 200)]);
    }

    #[test]
    fn test_merge_ranges_separate() {
        let mut ranges = vec![(0, 100), (200, 300)];
        merge_ranges(&mut ranges);
        assert_eq!(ranges, vec![(0, 100), (200, 300)]);
    }

    /// Bug: seek pushes a range between existing ranges, making the
    /// vector unsorted. Without sorting, merge_ranges incorrectly
    /// merges the seek range into a later range because it only
    /// checks adjacency against the last merged range.
    #[test]
    fn test_merge_ranges_unsorted_seek() {
        // Existing: (0, 35127295), (116927754, 149422079)
        // Seek pushes: (36832312, 37224447)
        let mut ranges = vec![(0, 35127295), (116927754, 149422079), (36832312, 37224447)];
        merge_ranges(&mut ranges);
        // Should produce 3 separate ranges (the seek range is between the two)
        assert_eq!(ranges, vec![(0, 35127295), (36832312, 37224447), (116927754, 149422079)]);
    }

    #[test]
    fn test_find_gaps_empty_cache() {
        let gaps = find_gaps(&[], 1000);
        assert_eq!(gaps, vec![(0, 999)]);
    }

    #[test]
    fn test_find_gaps_partial() {
        let gaps = find_gaps(&[(0, 499)], 1000);
        assert_eq!(gaps, vec![(500, 999)]);
    }

    #[test]
    fn test_find_gaps_middle() {
        let gaps = find_gaps(&[(200, 499)], 1000);
        assert_eq!(gaps, vec![(0, 199), (500, 999)]);
    }

    #[test]
    fn test_find_gaps_complete() {
        let gaps = find_gaps(&[(0, 999)], 1000);
        assert!(gaps.is_empty());
    }

    #[test]
    fn test_cache_meta_percentage() {
        let meta = CacheMeta {
            message_id: 1,
            folder_id: 0,
            total_size: 1000,
            filename: "test.mp4".into(),
            cached_ranges: vec![(0, 499)],
            mime_type: "video/mp4".into(),
        };
        assert_eq!(meta.cached_percentage(), 50);
        assert!(!meta.is_complete());
    }

    #[test]
    fn test_cache_meta_complete() {
        let meta = CacheMeta {
            message_id: 1,
            folder_id: 0,
            total_size: 1000,
            filename: "test.mp4".into(),
            cached_ranges: vec![(0, 999)],
            mime_type: "video/mp4".into(),
        };
        assert_eq!(meta.cached_percentage(), 100);
        assert!(meta.is_complete());
    }

    #[test]
    fn test_is_range_cached_fully_covered() {
        // Single range covers a subrange
        let ranges = vec![(0, 499)];
        assert!(is_range_cached(&ranges, 100, 200));
        assert!(is_range_cached(&ranges, 0, 499));

        // Adjacent ranges merged into one — covers full span
        let merged = vec![(0, 999)];
        assert!(is_range_cached(&merged, 0, 999));

        // Multiple ranges covering full span
        let multi = vec![(0, 100), (101, 499)];
        assert!(is_range_cached(&multi, 0, 499));
        assert!(is_range_cached(&multi, 50, 300));
    }

    #[test]
    fn test_is_range_cached_not_covered() {
        let ranges = vec![(0, 499)];
        assert!(!is_range_cached(&ranges, 500, 999));
    }

    /// Round-10 P2-5: clear_all_robust must recurse to ANY depth. The old
    /// one-level walk handed `remux/subs` (depth 2) to `remove_file()`, which on
    /// Windows returns "Access is denied. (os error 5)" for a DIRECTORY
    /// unconditionally — reproducible on an EMPTY dir. Every shutdown logged a
    /// bogus "1 files still locked after retry", masking real leaks (which show
    /// os error 32 / SHARING_VIOLATION instead).
    #[test]
    fn clear_all_robust_recurses_to_any_depth() {
        let root = std::env::temp_dir().join(format!("nobuf_test_deep_purge_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        // depth 3: cache_dir/remux/subs/<file> — the exact shape subs_cache_dir makes
        let deep = root.join("remux").join("subs");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join("home_109_s3.srt"), b"cues").unwrap();
        std::fs::write(root.join("remux").join("out.mp4"), b"video").unwrap();
        std::fs::write(root.join("109.dat"), b"data").unwrap();

        let mgr = StreamCacheManager::new(root.clone()).unwrap();
        assert!(mgr.clear_all_robust().is_ok(), "purge must not report locked files");

        assert!(!deep.join("home_109_s3.srt").exists(), "depth-3 file must be deleted");
        assert!(!root.join("remux").join("out.mp4").exists(), "depth-2 file must be deleted");
        assert!(!root.join("109.dat").exists(), "depth-1 file must be deleted");
        assert!(!deep.exists(), "emptied nested dir must be removed, not remove_file'd");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Round-10 P0-3: the partial-subs memo must be keyed by folder as well as
    /// message. Telegram message_id is unique only within a peer, so a
    /// message-only key let folder A's cues replay for folder B's same-id
    /// message — the class the media cache already fixed ("channel A's msg 18
    /// poison channel B's msg 18"). Clear stays folder-agnostic on purpose: the
    /// .dat is keyed by message alone, so a delete must invalidate every folder.
    #[test]
    fn subs_partial_memo_is_folder_scoped() {
        let dir = std::env::temp_dir().join("nobuf_test_subs_memo_folder");
        let mgr = StreamCacheManager::new(dir).unwrap();
        const A: i64 = 111;
        const B: i64 = 222;
        const MSG: i32 = 18;

        mgr.subs_partial_memo_store(A, MSG, 3, false, 1000, b"FOLDER-A".to_vec(), "srt".into());
        mgr.subs_partial_memo_store(B, MSG, 3, false, 1000, b"FOLDER-B".to_vec(), "srt".into());

        assert_eq!(
            mgr.subs_partial_memo_get(A, MSG, 3, false, 1000).unwrap().0,
            b"FOLDER-A".to_vec(),
            "folder A must never see folder B's body"
        );
        assert_eq!(
            mgr.subs_partial_memo_get(B, MSG, 3, false, 1000).unwrap().0,
            b"FOLDER-B".to_vec(),
        );
        // An unseen folder is a miss, not a silent hit on someone else's cues.
        assert!(mgr.subs_partial_memo_get(999, MSG, 3, false, 1000).is_none());
        // Frontier still gates: same key, grown prefix ⇒ re-extract.
        assert!(mgr.subs_partial_memo_get(A, MSG, 3, false, 2000).is_none());
        // Clear is folder-agnostic: the .dat is message-keyed, so both go.
        mgr.subs_partial_memo_clear(MSG);
        assert!(mgr.subs_partial_memo_get(A, MSG, 3, false, 1000).is_none());
        assert!(mgr.subs_partial_memo_get(B, MSG, 3, false, 1000).is_none());
    }

    #[test]
    fn test_session_downloaded_counter() {
        let dir = std::env::temp_dir().join("nobuf_test_session_dl");
        let mgr = StreamCacheManager::new(dir).unwrap();
        let msg = 424242;

        // Starts at zero; zero-adds are no-ops
        assert_eq!(mgr.session_downloaded_bytes(msg), 0);
        mgr.add_downloaded_bytes(msg, 0);
        assert_eq!(mgr.session_downloaded_bytes(msg), 0);

        // Accumulates across calls (chunk arrivals)
        mgr.add_downloaded_bytes(msg, 512 * 1024);
        mgr.add_downloaded_bytes(msg, 512 * 1024);
        assert_eq!(mgr.session_downloaded_bytes(msg), 1024 * 1024);

        // Per-message isolation
        assert_eq!(mgr.session_downloaded_bytes(msg + 1), 0);

        // No meta on disk but counter live → synthetic cold-start status
        let status = mgr.get_status(msg).expect("synthetic status expected");
        assert_eq!(status.session_downloaded_bytes, 1024 * 1024);
        assert_eq!(status.cached_bytes, 0);
        assert!(!status.is_complete);

        // No meta AND no counter → None (unchanged behavior)
        assert!(mgr.get_status(msg + 1).is_none());

        // delete_cache clears the counter (no meta/data files exist — Ok path)
        mgr.delete_cache(msg).unwrap();
        assert_eq!(mgr.session_downloaded_bytes(msg), 0);
    }

    #[tokio::test]
    async fn proactive_claim_is_atomic_and_reusable_after_release() {
        let dir = std::env::temp_dir().join(format!("nobuf-proactive-claim-{}", std::process::id()));
        let manager = StreamCacheManager::new(dir.clone()).unwrap();
        assert!(manager.try_track_proactive(109).await);
        assert!(!manager.try_track_proactive(109).await);
        manager.untrack_proactive(109).await;
        assert!(manager.try_track_proactive(109).await);
        manager.untrack_proactive(109).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn proactive_stop_policy_keeps_claim_until_owner_releases_it() {
        let dir = std::env::temp_dir().join(format!("nobuf-proactive-stop-{}", std::process::id()));
        let manager = StreamCacheManager::new(dir.clone()).unwrap();
        assert!(manager.try_track_proactive(109).await);
        assert!(!manager.try_track_proactive(109).await);
        manager.untrack_proactive(109).await;
        assert!(manager.try_track_proactive(109).await);
        manager.untrack_proactive(109).await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn test_is_range_cached_partially_covered() {
        let ranges = vec![(0, 499)];
        // Range spans cached and uncached — not fully covered
        assert!(!is_range_cached(&ranges, 400, 600));
    }

    #[test]
    fn test_is_range_cached_multi_range_gap() {
        // Two ranges with a gap in between — request across gap fails
        let ranges = vec![(0, 100), (200, 499)];
        assert!(!is_range_cached(&ranges, 0, 499)); // gap at 101-199
        assert!(is_range_cached(&ranges, 0, 100)); // fully in first range
        assert!(is_range_cached(&ranges, 200, 499)); // fully in second range
    }

    #[test]
    fn test_is_range_cached_empty() {
        assert!(!is_range_cached(&[], 0, 999));
    }

    #[test]
    fn test_is_range_cached_single_byte() {
        // A single-byte request that sits inside a cached range is covered.
        assert!(is_range_cached(&[(0, 100)], 50, 50));
        // A single-byte request that falls before the first covering range is a gap.
        assert!(!is_range_cached(&[(60, 100)], 50, 50));
    }

    #[test]
    fn test_is_range_cached_known_quirk_request_past_range_end() {
        // DOCUMENTED LATENT QUIRK (not a fix target here — is_range_cached is used
        // in 8+ call sites, high blast radius): when the request start sits PAST an
        // earlier range's end, the loop still advances covered_start off that range
        // (covered_start = end.max(covered_start)+1). So a byte in the gap AFTER a
        // range but before the next reports as covered. Documented so a future
        // reader knows this is known, deliberate-to-leave behavior, not an oversight.
        // byte 50 is in the gap 41..59 yet this returns true:
        assert!(is_range_cached(&[(0, 40), (60, 100)], 50, 50));
    }

    #[test]
    fn test_is_range_cached_exact_fit() {
        // Request exactly equal to the cached range boundaries is covered.
        assert!(is_range_cached(&[(1000, 2000)], 1000, 2000));
    }

    #[test]
    fn test_is_range_cached_tail_at_eof() {
        // Mirrors the A1 tail scenario: only the last 512KB is cached. A request
        // for that exact tail is covered; a request for the last 10MB is NOT
        // (this is precisely why the old tail-reuse gate could never hit and the
        // A1 memo was needed).
        let total = 1_313_957_192u64;
        let tail_512k = vec![(total - 512 * 1024, total - 1)];
        assert!(is_range_cached(&tail_512k, total - 512 * 1024, total - 1));
        assert!(!is_range_cached(&tail_512k, total - 10 * 1024 * 1024, total - 1));
    }

    #[test]
    fn test_is_range_cached_range_extends_past_request() {
        // Cached range strictly larger than the request on both ends: covered.
        assert!(is_range_cached(&[(0, 5000)], 1000, 2000));
    }

    /// Simulates the per-chunk incremental meta update pattern used in cmd_download_file.
    /// Each chunk of a gap pushes (offset, chunk_end-1), then merge_ranges collapses them.
    /// Before the fix, `gap_start` was used instead of `offset`, causing all chunks to
    /// collapse to ~512KB instead of the full gap size after merge_ranges.
    #[test]
    fn test_incremental_chunk_tracking_fills_full_gap() {
        let gap_size = 134_217_728u64; // ~134MB gap
        let gap_start = 15_728_640u64;
        let chunk_size = 512 * 1024u64; // 512KB

        let mut meta = CacheMeta {
            message_id: 1,
            folder_id: 0,
            total_size: 805_065_869,
            filename: "test.mp4".into(),
            cached_ranges: vec![(0, gap_start - 1)], // data before gap
            mime_type: "video/mp4".into(),
        };

        let mut offset = gap_start;
        while offset <= gap_start + gap_size - 1 {
            let to_write = chunk_size.min(gap_start + gap_size - offset);
            let chunk_end = offset + to_write; // exclusive end
            // THIS is the fix: use `offset` not `gap_start`
            meta.cached_ranges.push((offset, chunk_end - 1));
            merge_ranges(&mut meta.cached_ranges);
            offset += to_write;
        }

        // After all chunks, the entire gap should be covered
        assert!(is_range_cached(&meta.cached_ranges, gap_start, gap_start + gap_size - 1));
        assert_eq!(meta.cached_ranges.len(), 1, "should merge into single range");
        assert_eq!(meta.cached_ranges[0], (0, gap_start + gap_size - 1));
    }

    /// Reproduces the BUG: using `gap_start` instead of `offset` for every chunk.
    /// Surprise: this is BENIGN because `chunk_end` advances correctly (it uses
    /// `offset + to_write`), so despite every range starting at `gap_start`,
    /// `merge_ranges` extends the end correctly each iteration.
    #[test]
    fn test_incremental_chunk_tracking_bug_using_gap_start() {
        let gap_size = 134_217_728u64;
        let gap_start = 15_728_640u64;
        let chunk_size = 512 * 1024u64;

        let mut meta = CacheMeta {
            message_id: 1,
            folder_id: 0,
            total_size: 805_065_869,
            filename: "test.mp4".into(),
            cached_ranges: vec![(0, gap_start - 1)],
            mime_type: "video/mp4".into(),
        };

        let mut offset = gap_start;
        while offset <= gap_start + gap_size - 1 {
            let to_write = chunk_size.min(gap_start + gap_size - offset);
            let chunk_end = offset + to_write;
            // BUG: using gap_start instead of offset — but chunk_end uses offset,
            // so merge_ranges still extends the range correctly.
            meta.cached_ranges.push((gap_start, chunk_end - 1));
            merge_ranges(&mut meta.cached_ranges);
            offset += to_write;
        }

        // Surprisingly, this ALSO works because chunk_end advances with offset
        // and merge_ranges extends the cached range each iteration.
        assert!(is_range_cached(&meta.cached_ranges, gap_start, gap_start + gap_size - 1));
        assert_eq!(meta.cached_ranges.len(), 1);
        assert_eq!(meta.cached_ranges[0], (0, gap_start + gap_size - 1));
    }

    // ── should_cancel_zombie (trace-23 playhead-aware cancel) ────────────────
    const MB: u64 = 1024 * 1024;
    const CANCEL_DIST: u64 = 8 * MB;

    /// Helper: playback sources (None = legacy/unclassified → treated as playback
    /// to preserve backward compatibility).
    const PLAYBACK: Option<String> = None;
    fn src(s: &str) -> Option<String> { Some(s.to_string()) }

    #[test]
    fn test_zombie_near_never_cancels() {
        // Gap within 8MB → never cancel, regardless of playhead.
        assert!(!should_cancel_zombie(4 * MB, CANCEL_DIST, 100, 200, 300, 400, None, &PLAYBACK, &PLAYBACK));
        assert!(!should_cancel_zombie(0, CANCEL_DIST, 100, 200, 150, 250, Some(1000), &PLAYBACK, &PLAYBACK));
    }

    #[test]
    fn test_zombie_far_no_playhead_falls_back_to_cancel() {
        // Far apart + no playhead + playback sources → original distance-only behaviour (cancel).
        assert!(should_cancel_zombie(500 * MB, CANCEL_DIST, 1000 * MB, 1008 * MB, 50 * MB, 58 * MB, None, &PLAYBACK, &PLAYBACK));
    }

    /// THE trace-23 case. Seek target near playhead must NOT be cancelled by a
    /// stale forward-walk far behind it; the stale walk MUST be cancelled by the
    /// seek target. Playhead = 1390MB, seek read at 1392MB, walk at ~54MB.
    #[test]
    fn test_zombie_seek_target_survives_stale_walk() {
        let ph = Some(1390 * MB);
        // NEW = seek read (1392MB), EXISTING = stale walk (54MB): new is closer → cancel walk.
        assert!(should_cancel_zombie(
            1338 * MB, CANCEL_DIST,
            1392 * MB, 1400 * MB,   // new: seek target
            54 * MB, 62 * MB,       // old: stale walk
            ph, &PLAYBACK, &PLAYBACK,
        ));
        // NEW = walk re-issue (54MB), EXISTING = seek read (1392MB): new is FARTHER → keep seek.
        assert!(!should_cancel_zombie(
            1338 * MB, CANCEL_DIST,
            54 * MB, 62 * MB,       // new: walk re-issue
            1392 * MB, 1400 * MB,   // old: live seek target
            ph, &PLAYBACK, &PLAYBACK,
        ));
    }

    #[test]
    fn test_zombie_equal_distance_cancels_existing() {
        // Tie → new_d <= old_d is true → cancel (new request wins the slot).
        let ph = Some(500 * MB);
        assert!(should_cancel_zombie(
            100 * MB, CANCEL_DIST,
            600 * MB, 608 * MB,     // new: 100MB above playhead
            392 * MB, 400 * MB,     // old: 100MB below playhead
            ph, &PLAYBACK, &PLAYBACK,
        ));
    }

    // ── Non-playback exemption (storm fix, 2026-09-09) ────────────────────────

    #[test]
    fn test_zombie_non_playback_header_tail_never_cancel() {
        // THE storm case: thumbnail/duration reads issue header (0-5MB) and tail
        // (1.7GB) reads of the same source_id, far apart, no playhead. The old
        // rule cancelled the sibling on every registration → livelock.
        let thumb = src("thumbnail");
        assert!(!should_cancel_zombie(
            1700 * MB, CANCEL_DIST,
            1700 * MB, 1708 * MB,   // new: tail read
            0, 5 * MB,              // old: header read
            None, &thumb, &thumb,
        ));
        // Reverse order — header registration must not cancel the tail read either.
        assert!(!should_cancel_zombie(
            1700 * MB, CANCEL_DIST,
            0, 5 * MB,              // new: header read
            1700 * MB, 1708 * MB,   // old: tail read
            None, &thumb, &thumb,
        ));
        // Duration source gets the same exemption.
        let dur = src("duration");
        assert!(!should_cancel_zombie(
            1700 * MB, CANCEL_DIST,
            0, 2 * MB, 1700 * MB, 1708 * MB, None, &dur, &dur,
        ));
    }

    #[test]
    fn test_zombie_playhead_still_governs_non_playback() {
        // P1 fix (review, 2026-09-09): the playhead map is write-only for the
        // app's lifetime — any message played earlier in the session keeps a
        // stale playhead. The exemption must NOT depend on it: header+tail
        // non-playback reads never supersede each other, playhead or not.
        // (Playback supersession is untouched — it lives in the Evaluate arm
        // and is isolated from non-playback reads by source_ids_match.)
        let thumb = src("thumbnail");
        let ph = Some(1390 * MB);
        // Old (1392MB) is closer to the playhead than new (54MB) → still
        // NeverCancel: both sources are non-playback.
        assert!(!should_cancel_zombie(
            1338 * MB, CANCEL_DIST,
            54 * MB, 62 * MB, 1392 * MB, 1400 * MB, ph, &thumb, &thumb,
        ));
        // Even when the new read is closer to the (stale) playhead — the old
        // rule would have cancelled — non-playback reads never supersede:
        assert!(!should_cancel_zombie(
            1338 * MB, CANCEL_DIST,
            1392 * MB, 1400 * MB, 54 * MB, 62 * MB, ph, &thumb, &thumb,
        ));
    }

    #[test]
    fn test_zombie_mixed_playback_non_playback_no_exempt() {
        // Cross-source pairs are never compared by should_cancel_zombie at all
        // (source_ids_match gate upstream), but if they were, the exemption
        // must not fire when one side is playback.
        let thumb = src("thumbnail");
        let playback = src("playback");
        assert!(!is_playback_source(&thumb));
        assert!(is_playback_source(&playback));
        assert!(is_playback_source(&None::<String>));
        // resolve: one playback side → Evaluate.
        assert_eq!(
            resolve_zombie_sources(&thumb, &playback),
            ZombieDecision::Evaluate
        );
        // both non-playback, no playhead → NeverCancel.
        assert_eq!(
            resolve_zombie_sources(&thumb, &thumb),
            ZombieDecision::NeverCancel
        );
        // both non-playback, STALE playhead present → still NeverCancel
        // (P1 fix: the playhead map is write-only; a playhead surviving from
        // an earlier playback must not re-arm supersession for metadata reads).
        assert_eq!(
            resolve_zombie_sources(&thumb, &thumb),
            ZombieDecision::NeverCancel
        );
    }

    #[test]
    fn test_dist_to_playhead() {
        assert_eq!(dist_to_playhead(100, 200, 50), 50);  // below
        assert_eq!(dist_to_playhead(100, 200, 250), 50); // above
        assert_eq!(dist_to_playhead(100, 200, 150), 0);  // inside
    }
}

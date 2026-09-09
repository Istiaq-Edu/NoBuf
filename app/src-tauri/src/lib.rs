pub mod models;
pub mod ffmpeg_util;
pub mod no_window;
pub mod deps;

pub mod commands;
pub mod stream_cache;
pub mod bandwidth;

use tauri::Manager;
use tauri::webview::WebviewWindowBuilder;
use tokio::sync::Mutex;
use std::sync::Arc;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use commands::TelegramState;
use commands::streaming::StreamConfig;
use rand::Rng;

pub mod server;
pub mod api_routes;
pub mod hls;
pub mod download_pool;
pub mod faststart;
pub mod ts_demux;
pub mod fmp4;

/// Single source of truth for the Actix streaming server port.
/// Referenced in lib.rs (server startup) and exposed to the frontend
/// via cmd_get_stream_info so no component ever hardcodes the port.
pub const STREAM_PORT: u16 = 14201;

/// Port for the localhost plugin in production builds.
/// In dev mode, the app already runs from http://localhost:1420 (Vite dev server).
/// In production, tauri-plugin-localhost serves the frontend assets from this port,
/// making the app same-origin with the streaming server on localhost:14201.
/// This avoids WebView2's mixed-content / URL-safety-check block that prevents
/// <video> from loading http://localhost media from https://tauri.localhost.
#[cfg(not(debug_assertions))]
const LOCALHOST_PLUGIN_PORT: u16 = 14200;

/// Generate a random 32-character hex token for streaming server auth
fn generate_stream_token() -> String {
    let mut rng = rand::thread_rng();
    let bytes: Vec<u8> = (0..16).map(|_| rng.gen()).collect();
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

/// Holds the Actix-web server stop handle so we can shut it down
/// from the RunEvent::Exit handler for graceful Ctrl+C termination.
pub struct ActixServerHandle(pub Arc<std::sync::Mutex<Option<actix_web::dev::ServerHandle>>>);

/// Tracks whether the STREAMING server actually bound its port. Bind failures
/// (zombie instance holding the port, Windows excluded-port ranges that shift
/// per boot) previously left the app running server-less with no signal beyond
/// a stderr line — surfaced to the frontend via cmd_get_stream_info.alive.
pub struct StreamServerRunning(pub Arc<std::sync::atomic::AtomicBool>);

/// Tracks whether the API server is currently running (for the frontend status dot)
pub struct ApiServerRunning(pub Arc<std::sync::atomic::AtomicBool>);

/// Holds the API server stop handle separately so we can restart it independently
pub struct ApiServerHandle(pub Arc<std::sync::Mutex<Option<actix_web::dev::ServerHandle>>>);

/// Restart (or stop) the API server based on current settings.
/// Called from Tauri commands when the user changes API settings.
pub fn restart_api_server(app: &tauri::AppHandle) {
    // Stop existing API server if running
    let api_handle_arc = app.state::<ApiServerHandle>().0.clone();
    let old_handle = api_handle_arc.lock().ok().and_then(|mut g| g.take());
    if let Some(handle) = old_handle {
        log::info!("Stopping existing API server...");
        drop(handle.stop(true));
        // Give it a moment to release the port
        std::thread::sleep(std::time::Duration::from_millis(200));
    }

    let settings = commands::api_settings::load_settings(app);
    let running_flag = app.state::<ApiServerRunning>().0.clone();

    if !settings.enabled {
        running_flag.store(false, std::sync::atomic::Ordering::Relaxed);
        log::info!("API server disabled");
        return;
    }

    // Need TelegramState to share with the API server
    let tg_state = Arc::new(app.state::<TelegramState>().inner().clone());
    let api_port = settings.port;
    let key_hash = settings.key_hash.clone();
    let handle_for_thread = api_handle_arc.clone();

    std::thread::spawn(move || {
        let sys = actix_rt::System::new();
        sys.block_on(async move {
            let api_state_data = actix_web::web::Data::new(tg_state);
            let api_state = actix_web::web::Data::new(api_routes::ApiState {
                key_hash,
            });

            log::info!("Starting REST API server on port {}", api_port);

            match actix_web::HttpServer::new(move || {
                let cors = actix_cors::Cors::default()
                        .allowed_origin("http://localhost:1420")
                        .allowed_origin("http://localhost:14200")
                        .allowed_origin("http://nobuf-stream.localhost")
                        .allow_any_method()
                        .allow_any_header();

                actix_web::App::new()
                    .wrap(cors)
                    .app_data(api_state_data.clone())
                    .app_data(api_state.clone())
                    .configure(api_routes::configure_api)
            })
            .workers(crate::server::resolve_streaming_worker_count())
            .bind(("127.0.0.1", api_port)) {
                Ok(bound) => {
                    let server = bound.run();
                    *handle_for_thread.lock().unwrap_or_else(|e| e.into_inner()) = Some(server.handle());
                    running_flag.store(true, std::sync::atomic::Ordering::Relaxed);
                    log::info!("REST API server started on http://127.0.0.1:{}", api_port);
                    server.await.ok();
                }
                Err(e) => {
                    running_flag.store(false, std::sync::atomic::Ordering::Relaxed);
                    log::error!("Failed to start API server on port {}: {}", api_port, e);
                }
            }
        });
    });
}


/// Custom protocol handler for `nobuf-stream://` URL scheme.
/// Proxies requests to the internal Actix streaming server on 127.0.0.1:14201.
/// This bypasses WebView2 URL safety checks that block cross-port localhost
/// media loading from <video> elements in production builds.
fn handle_nobuf_stream_protocol(
    request: http::Request<Vec<u8>>,
) -> http::Response<Vec<u8>> {
    let uri = request.uri();
    let path_and_query = uri.path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/");

    let target_url = format!("http://127.0.0.1:{}{}", STREAM_PORT, path_and_query);
    let method = request.method().as_str();
    // Proxy ALL requests using their original method (GET, HEAD, etc).
    // Previously, non-Range GET requests were proxied as HEAD to avoid buffering
    // the full file body. However, this returns a HEAD-like response (headers but
    // no body) for a GET request, which is invalid - Content-Length indicates the
    // full file size but the body is empty. WebView2/Chromium sees a truncated
    // response and may error out. Since Chromium almost always sends Range requests
    // for <video> src, non-Range GET probes are rare in practice, so buffering
    // the full body for them is acceptable.
    let ureq_resp = ureq::request(method, &target_url)
        .timeout(std::time::Duration::from_secs(120))
        .call();

    match ureq_resp {
        Ok(response) => {
            let status = response.status();
            let mut builder = http::Response::builder().status(status);

            // Forward essential response headers
            for name in response.headers_names() {
                let name_lower = name.to_lowercase();
                if matches!(name_lower.as_str(),
                    "content-type" | "content-length" | "content-range" |
                    "accept-ranges" | "x-cache" | "x-download-mode" |
                    "cache-control" | "connection"
                ) {
                    if let Some(value) = response.header(&name) {
                        builder = builder.header(name.as_str(), value);
                    }
                }
            }

            // Read body for all responses (empty for HEAD, partial for Range,
            // full for non-Range GET). ureq returns no body for HEAD requests.
            let mut body = Vec::new();
            let _ = response.into_reader().read_to_end(&mut body);

            builder.body(body).unwrap_or_else(|_| {
                http::Response::builder()
                    .status(500)
                    .body(b"Internal proxy error".to_vec())
                    .unwrap()
            })
        }
        Err(ureq::Error::Status(status_code, response)) => {
            // Actix returned an error status — forward it
            let mut builder = http::Response::builder().status(status_code);
            if let Some(ct) = response.header("content-type") {
                builder = builder.header("content-type", ct);
            }
            let mut body = Vec::new();
            let _ = response.into_reader().read_to_end(&mut body);
            builder.body(body).unwrap_or_else(|_| {
                http::Response::builder()
                    .status(500)
                    .body(b"Internal proxy error".to_vec())
                    .unwrap()
            })
        }
        Err(e) => {
            log::error!("[nobuf-stream] Proxy error for {} {}: {}", method, path_and_query, e);
            http::Response::builder()
                .status(502)
                .body(format!("Proxy error: {}", e).into_bytes())
                .unwrap()
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(debug_assertions)]
    let default_log_level = "info";
    #[cfg(not(debug_assertions))]
    let default_log_level = "warn";
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or(default_log_level)).init();

    let stream_token = generate_stream_token();

    // Shared handle for stopping the Actix streaming server during shutdown
    let server_handle: Arc<std::sync::Mutex<Option<actix_web::dev::ServerHandle>>> =
        Arc::new(std::sync::Mutex::new(None));
    let server_handle_for_setup = server_handle.clone();

    let app = {
        // Single-instance MUST be the first plugin (its docs: registration order
        // decides when the instance mutex is taken) — ahead of even
        // tauri_plugin_localhost in release builds. A second launch exits here and
        // this callback focuses the existing window — the plugin does NOT do it
        // for you.
        let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }));
        #[cfg(not(debug_assertions))]
        // In production: run the app from http://localhost:14200 (same-origin with
        // the streaming server). In dev mode: not needed — Vite is already localhost.
        let builder = builder.plugin(tauri_plugin_localhost::Builder::new(LOCALHOST_PLUGIN_PORT).build());
        let builder = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .setup(move |app| {
            app.manage(TelegramState {
                client: Arc::new(Mutex::new(None)),
                login_token: Arc::new(Mutex::new(None)),
                password_token: Arc::new(Mutex::new(None)),
                api_id: Arc::new(Mutex::new(None)),
                runner_shutdown: Arc::new(std::sync::Mutex::new(None)),
                runner_count: Arc::new(std::sync::atomic::AtomicU32::new(0)),
                peer_cache: Arc::new(tokio::sync::RwLock::new(HashMap::new())),
                cancelled_transfers: Arc::new(tokio::sync::RwLock::new(HashSet::new())),
                upload_lock: Arc::new(tokio::sync::Mutex::new(())),
                partial_downloads: Arc::new(tokio::sync::Mutex::new(Vec::new())),
                download_semaphore: Arc::new(tokio::sync::Semaphore::new(2)),
                rate_limiter: Arc::new(tokio::sync::Mutex::new(0u64)),
                prebuffer_speed_limit_kb: Arc::new(std::sync::atomic::AtomicU64::new(0)),
                download_speed_limit_kb: Arc::new(std::sync::atomic::AtomicU64::new(0)),
                chunk_size_kb: Arc::new(std::sync::atomic::AtomicU64::new(512)),
                keep_alive_interval_sec: Arc::new(std::sync::atomic::AtomicU64::new(0)),
                download_pool: Arc::new(tokio::sync::Mutex::new(None)),
                player_actively_downloading: Arc::new(std::sync::atomic::AtomicU64::new(0)),
                seek_critical_read_at: Arc::new(std::sync::atomic::AtomicU64::new(0)),
                proactive_targets: Arc::new(tokio::sync::RwLock::new(HashMap::new())),
                proactive_generations: Arc::new(tokio::sync::RwLock::new(HashMap::new())),
                remux_seek_anchors: Arc::new(tokio::sync::RwLock::new(HashMap::new())),
                probed_durations: Arc::new(tokio::sync::RwLock::new(HashMap::new())),
                audio_tracks_json: Arc::new(tokio::sync::RwLock::new(HashMap::new())),
                sub_tracks_json: Arc::new(tokio::sync::RwLock::new(HashMap::new())),
                tail_pts_durations: Arc::new(tokio::sync::RwLock::new(HashMap::new())),
                telegram_durations: Arc::new(tokio::sync::RwLock::new(HashMap::new())),
                media_cache: Arc::new(tokio::sync::RwLock::new(HashMap::new())),
                qr_token: Arc::new(tokio::sync::Mutex::new(None)),
                stored_api_hash: Arc::new(tokio::sync::Mutex::new(None)),
                stored_api_id: Arc::new(std::sync::atomic::AtomicI32::new(0)),
                qr_finalized: Arc::new(std::sync::atomic::AtomicBool::new(false)),                qr_2fa_pending: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                password_dc: Arc::new(tokio::sync::Mutex::new(None)),
                sqlite_session: Arc::new(tokio::sync::Mutex::new(None)),
                qr_scan_watching: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                last_qr_export_ts: Arc::new(std::sync::atomic::AtomicI64::new(0)),
                proactive_keyframe_index: Arc::new(tokio::sync::RwLock::new(HashMap::new())),
            });
            // Split-upload hygiene: flip crash-stale running jobs to
            // interrupted BEFORE any sweep can classify their temps.
            commands::split_upload::normalize_stale_jobs(app.handle());
            // Queued rows survive restart by design — but they must not drain
            // into failures before Telegram auth is live. Kick the promotion
            // runner only after the client answers get_me (poll up to 10 min).
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let state = handle.state::<TelegramState>();
                    for _ in 0..120 {
                        let maybe_client = state.client.lock().await.clone();
                        let ready = match maybe_client {
                            Some(c) => c.get_me().await.is_ok(),
                            None => false,
                        };
                        if ready {
                            commands::split_upload::promote_queued_jobs(handle).await;
                            return;
                        }
                        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                    }
                });
            }
            // Reclaim disk from crash-orphaned drop-staged files before anything else.
            crate::commands::fs::sweep_stale_staged_uploads();

            // Vault video-thumb hygiene (video_thumb spec §2.2e): the vault
            // starts LOCKED at every launch, so thumbnails of hidden scopes
            // cached during an unlocked session must be purged before any
            // listing can serve them.
            {
                let store = commands::vault::load_store(app.handle());
                let mut hidden_peers: Vec<i64> = store.vaulted_folder_ids.clone();
                hidden_peers.extend(store.vaulted_public_channel_ids.iter().copied());
                hidden_peers.extend(store.vaulted_chat_ids.iter().copied());
                commands::video_thumb::purge_video_thumbs_for_peers(app.handle(), &hidden_peers);
            }

            // Load and apply persisted network settings (chunk size, keep-alive, speed limits)
            commands::utils::load_and_apply_network_settings(app.handle(), app.state::<TelegramState>().inner());
            app.manage(bandwidth::BandwidthManager::new(app.handle()));
            let bandwidth_arc = Arc::new(app.state::<bandwidth::BandwidthManager>().inner().clone());
            app.manage(bandwidth_arc);
            // Streaming-server live-bind flag: set true only when the actix bind
            // succeeds (server thread below); read by cmd_get_stream_info().alive.
            let stream_server_running = Arc::new(std::sync::atomic::AtomicBool::new(false));
            app.manage(StreamServerRunning(stream_server_running.clone()));
            app.manage(StreamConfig { token: stream_token.clone(), port: STREAM_PORT, alive: stream_server_running });
            app.manage(ActixServerHandle(server_handle_for_setup.clone()));
            app.manage(ApiServerHandle(Arc::new(std::sync::Mutex::new(None))));
            app.manage(ApiServerRunning(Arc::new(std::sync::atomic::AtomicBool::new(false))));
            app.manage(commands::api_settings::ConfigLock(std::sync::Mutex::new(())));
            app.manage(commands::vault::VaultLock(std::sync::Mutex::new(())));
            app.manage(commands::vault::VaultUnlocked(std::sync::atomic::AtomicBool::new(false)));

            // Initialize stream cache manager
            // Use app_data_dir instead of temp_dir: on Windows, %TEMP% is
            // subject to automatic cleanup by Storage Sense, Disk Cleanup,
            // and antivirus — which can delete .dat and .meta files mid-stream
            // causing catastrophic cached-range loss.
            let cache_dir = app.path().app_data_dir()
                .map_err(|e| format!("app_data_dir: {}", e))
                .unwrap_or_else(|_| std::env::temp_dir().join("nobuf-cache"))
                .join("stream-cache");

            // ── Startup orphan cleanup ──
            // On previous exit, clear_all() may have failed due to open file
            // handles on Windows (ERROR_SHARING_VIOLATION). This leaves GBs of
            // orphaned .dat files on disk. Wipe the cache directory BEFORE
            // creating the StreamCacheManager and starting the server — at
            // startup there are no open handles, so deletion always succeeds.
            if cache_dir.exists() {
                log::info!("[STARTUP-CLEANUP] Removing orphaned stream-cache at {:?}...", cache_dir);
                match std::fs::remove_dir_all(&cache_dir) {
                    Ok(()) => log::info!("[STARTUP-CLEANUP] Successfully removed orphaned stream-cache"),
                    Err(e) => log::warn!("[STARTUP-CLEANUP] Failed to remove stream-cache: {} (will continue)", e),
                }
            }

            // Also clean up any orphaned remux files in %TEMP% from previous sessions
            // where cache_mgr was None (edge case — these are NEVER cleaned otherwise)
            let temp_remux = std::env::temp_dir().join("nobuf_remux");
            if temp_remux.exists() {
                log::info!("[STARTUP-CLEANUP] Removing orphaned temp remux dir at {:?}...", temp_remux);
                match std::fs::remove_dir_all(&temp_remux) {
                    Ok(()) => log::info!("[STARTUP-CLEANUP] Successfully removed temp remux dir"),
                    Err(e) => log::warn!("[STARTUP-CLEANUP] Failed to remove temp remux: {}", e),
                }
            }

            // Clean up orphaned upload-staging temp files (dropped files + zipped
            // folders) from previous sessions. Age-gated via sweep_stale_staged_
            // uploads (48h): a blunt wipe here would destroy the staged sources of
            // jobs still sitting 'queued' in the split queue — they legitimately
            // survive restart and must keep their input bytes.
            crate::commands::fs::sweep_stale_staged_uploads();

            // Clean up thumbnail cache (unbounded — can grow to hundreds of MBs)
            let thumb_dir = app.path().app_data_dir()
                .map_err(|e| format!("app_data_dir: {}", e))
                .unwrap_or_else(|_| std::env::temp_dir().join("nobuf-cache"))
                .join("thumbnails");
            if thumb_dir.exists() {
                log::info!("[STARTUP-CLEANUP] Removing orphaned thumbnail cache at {:?}...", thumb_dir);
                match std::fs::remove_dir_all(&thumb_dir) {
                    Ok(()) => log::info!("[STARTUP-CLEANUP] Successfully removed thumbnail cache"),
                    Err(e) => log::warn!("[STARTUP-CLEANUP] Failed to remove thumbnail cache: {}", e),
                }
            }

            // Clean up preview cache (pruned to 80MB at runtime, but not on exit)
            let preview_dir = app.path().app_cache_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("nobuf-preview"))
                .join("previews");
            if preview_dir.exists() {
                log::info!("[STARTUP-CLEANUP] Removing orphaned preview cache at {:?}...", preview_dir);
                match std::fs::remove_dir_all(&preview_dir) {
                    Ok(()) => log::info!("[STARTUP-CLEANUP] Successfully removed preview cache"),
                    Err(e) => log::warn!("[STARTUP-CLEANUP] Failed to remove preview cache: {}", e),
                }
            }

            let cache_mgr = match stream_cache::StreamCacheManager::new(cache_dir) {
                Ok(cache_mgr) => {
                    app.manage(cache_mgr.clone());
                    log::info!("Stream cache initialized at {:?}", cache_mgr.cache_dir());
                    Some(cache_mgr)
                }
                Err(e) => {
                    log::error!("Failed to initialize stream cache: {}", e);
                    None
                }
            };

            // Start Streaming Server on dedicated thread
            let state = Arc::new(app.state::<TelegramState>().inner().clone());
            let token_for_server = stream_token.clone();
            let handle_for_thread = server_handle_for_setup.clone();
            // Drop-upload route needs the AppHandle (progress events) inside the
            // actix worker threads; the BandwidthManager is swapped out into an
            // Arc so the daily cap counts stream-direct drops alongside every
            // other transfer (the managed copy is a fresh, unused instance).
            let app_handle_for_server = app.handle().clone();
            // Duration persistence needs the AppHandle in the actix workers
            // (same process-global pattern as upload_drop) + the persisted
            // durations.json loaded before the first request reads it.
            commands::video_thumb::set_duration_app_handle(app_handle_for_server.clone());
            commands::video_thumb::load_durations(&app_handle_for_server);
            // BandwidthManager is now Clone (stats behind Arc) — the actix server
            // gets its own handle to the SAME shared stats, so stream-direct drops
            // count toward the daily cap alongside every other transfer.
            let bw_for_server = app.state::<bandwidth::BandwidthManager>().inner().clone();
            // Drop-upload handler deps go into the process-global OnceLock BEFORE
            // the server thread starts — the route registers unconditionally and
            // reads these at request time.
            commands::upload_drop::set_upload_deps(commands::upload_drop::UploadDeps {
                app_handle: Some(app_handle_for_server.clone()),
                bw: Some(std::sync::Arc::new(bw_for_server)),
                upload_lock: Some(app.state::<TelegramState>().upload_lock.clone()),
            });
            // The bind-success flag must be reachable from the server thread.
            let running_flag = app.state::<StreamServerRunning>().0.clone();
            std::thread::spawn(move || {
                let sys = actix_rt::System::new();
                sys.block_on(async move {
                    match server::start_streaming_server(STREAM_PORT, state, token_for_server, cache_mgr).await {
                        Ok(streaming_server) => {
                            // Store the handle so RunEvent::Exit can stop it
                            *handle_for_thread.lock().unwrap_or_else(|e| e.into_inner()) = Some(streaming_server.handle());
                            // Bind succeeded — the frontend may now use stream URLs
                            // and the drop-upload route (cmd_get_stream_info().alive).
                            running_flag.store(true, std::sync::atomic::Ordering::Relaxed);
                            log::info!("Streaming server bound on port {}", STREAM_PORT);
                            // Now await the server â€” blocks until stopped
                            streaming_server.await.ok();
                        }
                        Err(e) => {
                            running_flag.store(false, std::sync::atomic::Ordering::Relaxed);
                            log::error!("Streaming server failed to bind port {}: {} — video playback and direct-drop uploads are unavailable this session", STREAM_PORT, e);
                        }
                    }
                });
            });

            // Start API server if enabled in settings
            restart_api_server(app.handle());

            // Create the main window manually (removed from tauri.conf.json).
            // In production: the localhost plugin serves assets from http://localhost:14200,
            // so the window URL points there. This makes the app same-origin with the
            // streaming server on http://localhost:14201, bypassing WebView2's
            // mixed-content / URL-safety-check that blocks HTTP localhost media
            // from https://tauri.localhost pages.
            // In dev mode: the Vite dev server is already on http://localhost:1420.
            #[cfg(not(debug_assertions))]
            let window_url = tauri::WebviewUrl::External(format!("http://localhost:{}", LOCALHOST_PLUGIN_PORT).parse().unwrap());
            #[cfg(debug_assertions)]
            let window_url = tauri::WebviewUrl::External("http://localhost:1420".parse().unwrap());

            WebviewWindowBuilder::new(app, "main", window_url)
                .title(format!("NoBuf v{}", env!("CARGO_PKG_VERSION")))
                .inner_size(1200.0, 800.0)
                .min_inner_size(360.0, 500.0)
                // WebView2 ships with compositor smooth wheel scrolling DISABLED:
                // every wheel notch teleports instantly instead of gliding, which
                // reads as laggy/chunky scrolling (reproduced on every PC, incl.
                // built exes). --enable-smooth-scrolling restores the glide.
                // additional_browser_args REPLACES wry's defaults, so re-disable
                // the OOUI/SmartScreen features wry passes by default.
                .additional_browser_args("--enable-smooth-scrolling --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection")
                .disable_drag_drop_handler()
                .build()?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::cmd_auth_request_code,
            commands::cmd_auth_sign_in,
            commands::cmd_auth_check_password,
            commands::cmd_get_files,
            commands::cmd_upload_file,
            commands::cmd_upload_limit,
            commands::cmd_file_size,
            commands::cmd_staging_free_space,
            commands::cmd_stage_dropped_file,
            commands::cmd_delete_staged_file,
            commands::cmd_discard_staged_upload,
            commands::cmd_upload_from_url,
            commands::cmd_connect,
            commands::cmd_log,
            commands::cmd_ensure_ffmpeg,
            commands::cmd_check_dependencies,
            commands::cmd_reset_dependency_cache,
            commands::cmd_delete_file,
            commands::cmd_download_file,
            commands::cmd_move_files,
            commands::cmd_create_folder,
            commands::cmd_delete_folder,
            commands::cmd_get_bandwidth,
            commands::cmd_get_preview,
            commands::cmd_logout,
            commands::cmd_scan_folders,
            commands::cmd_search_global,
            commands::cmd_get_channel_username,
            commands::cmd_opensubtitles_validate_key,
            commands::cmd_opensubtitles_search,
            commands::cmd_opensubtitles_download,
            commands::cmd_check_connection,
            commands::cmd_rename_folder,
            commands::cmd_start_auto_sync,
            commands::cmd_is_network_available,
            commands::cmd_detect_vpn,
            commands::cmd_check_latency,
            commands::cmd_test_all_dcs,
            commands::cmd_clean_cache,
            commands::cmd_get_thumbnail,
            commands::cmd_get_video_thumb,
            commands::cmd_cache_video_thumb,
            commands::cmd_get_scrub_buckets,
            commands::cmd_cache_scrub_bucket,
            commands::cmd_get_stream_info,
            commands::streaming::cmd_probe_upload_route,
            commands::cmd_cancel_transfer,
            commands::cmd_auth_qr_login,
            commands::cmd_auth_qr_poll,
            commands::cmd_auth_qr_current,
            commands::cmd_open_telegram_auth,
            commands::cmd_get_api_settings,
            commands::cmd_update_api_settings,
            commands::cmd_regenerate_api_key,
            commands::cmd_generate_sprite_sheet,
            commands::cmd_prepare_split,
            commands::cmd_start_split_job,
            commands::cmd_cancel_split_job,
            commands::cmd_resume_split_job,
            commands::cmd_retry_split_part,
            commands::cmd_list_split_jobs,
            commands::cmd_discard_split_job,
            commands::cmd_get_cache_status,
            commands::cmd_delete_cache,
            commands::cmd_start_background_cache,
            commands::cmd_stop_background_cache,
            commands::cmd_probe_duration,
            commands::cmd_get_cache_total_size,
            commands::cmd_report_playback_position,
            commands::cmd_stop_proactive_prebuffer,
            commands::cmd_set_speed_limits,
            commands::cmd_set_chunk_size,
            commands::cmd_set_keep_alive,
            commands::cmd_save_network_settings,
            commands::cmd_get_network_settings,
            commands::cmd_list_archive_contents,
            commands::cmd_extract_archive_entry,
            commands::cmd_zip_folder,
            commands::cmd_get_groups,
            commands::cmd_create_group,
            commands::cmd_update_group,
            commands::cmd_delete_group,
            commands::cmd_assign_folder_to_group,
            commands::cmd_update_group_order,
            commands::cmd_get_enriched_folders,
            commands::cmd_open_url,
            commands::cmd_resolve_channel_link,
            commands::cmd_join_channel_by_link,
            commands::cmd_list_joined_channels,
            commands::cmd_add_joined_channel,
            commands::cmd_get_public_channels,
            commands::cmd_get_public_channel_files,
            commands::cmd_remove_public_channel,
            commands::cmd_list_chats,
            commands::cmd_pick_chats,
            commands::cmd_add_chat,
            commands::cmd_remove_chat,
            commands::cmd_get_chat_files,
            commands::cmd_assign_chat_to_group,
            commands::cmd_get_enriched_chats,
            commands::cmd_assign_public_channel_to_group,
            commands::cmd_get_enriched_public_channels,
            commands::cmd_forward_to_folder,
            commands::cmd_update_nb_pub_sync,
            commands::cmd_sync_public_channels,
            commands::cmd_adopt_channel,
            commands::cmd_unadopt_channel,
            commands::cmd_get_adopted_folders,
            commands::cmd_delete_channel_permanently,
            commands::cmd_list_owned_channels,
            commands::cmd_vault_get_state,
            commands::cmd_vault_hide,
            commands::cmd_vault_unhide,
            commands::cmd_vault_verify,
            commands::cmd_vault_set_passcode,
            commands::cmd_vault_change_passcode,
            commands::cmd_vault_lock,
            commands::cmd_vault_reset,
            commands::cmd_vault_wipe_ids,
            commands::cmd_vault_prune,
            commands::cmd_vault_set_entry_visible,
            commands::cmd_vault_pull_sync,
            commands::cmd_vault_push_sync,
        ])
        .register_asynchronous_uri_scheme_protocol("nobuf-stream", move |_ctx, request, responder| {
            responder.respond(handle_nobuf_stream_protocol(request));
        })

        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    builder
};

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            log::info!("Application exiting — shutting down background services...");

            // 1. Shutdown the grammers network runner
            let shutdown_arc = app_handle.state::<TelegramState>().runner_shutdown.clone();
            let runner_tx = shutdown_arc.lock().ok().and_then(|mut g| g.take());
            if let Some(tx) = runner_tx {
                log::info!("Signaling network runner shutdown...");
                let _ = tx.send(());
            }

            // 2. Stop the Actix streaming server (graceful)
            let server_arc = app_handle.state::<ActixServerHandle>().0.clone();
            let server_handle = server_arc.lock().ok().and_then(|mut g| g.take());
            if let Some(handle) = server_handle {
                log::info!("Stopping Actix streaming server...");
                drop(handle.stop(true));
                // Give the server time to finish in-flight streaming requests
                // and close all file handles before we clear the cache.
                // On Windows, open handles (from open_data_file_write with
                // FILE_SHARE_READ | FILE_SHARE_WRITE) block remove_dir_all()
                // with ERROR_SHARING_VIOLATION. 500ms is enough for the
                // Actix worker threads to drop StreamingGuard → close file
                // handles. If this still fails, the startup orphan cleanup
                // will catch it on next launch.
                std::thread::sleep(std::time::Duration::from_millis(500));
            }

            // 3. Stop the API server (graceful)
            let api_arc = app_handle.state::<ApiServerHandle>().0.clone();
            let api_handle = api_arc.lock().ok().and_then(|mut g| g.take());
            if let Some(handle) = api_handle {
                log::info!("Stopping API server...");
                drop(handle.stop(true));
            }

            // 4. Clear stream cache (includes remux/ subdirectory)
            // Uses robust per-file deletion with retry — if remove_dir_all fails
            // due to a locked file, we still delete everything else.
            if let Some(cache_mgr) = app_handle.try_state::<stream_cache::StreamCacheManager>() {
                log::info!("Clearing stream cache at {:?}...", cache_mgr.cache_dir());
                if let Err(e) = cache_mgr.clear_all_robust() {
                    log::error!("Failed to clear stream cache (robust): {}", e);
                    // Fallback: try the simple clear_all
                    if let Err(e2) = cache_mgr.clear_all() {
                        log::error!("Failed to clear stream cache (simple): {}", e2);
                    }
                }
            }

            // 5. Clean up orphaned remux files in %TEMP% (from sessions where cache_mgr was None)
            let temp_remux = std::env::temp_dir().join("nobuf_remux");
            if temp_remux.exists() {
                log::info!("Cleaning up temp remux dir at {:?}...", temp_remux);
                let _ = std::fs::remove_dir_all(&temp_remux);
            }

            // 6. Clean up thumbnail cache (unbounded, never pruned)
            if let Ok(data_dir) = app_handle.path().app_data_dir() {
                let thumb_dir = data_dir.join("thumbnails");
                if thumb_dir.exists() {
                    log::info!("Cleaning up thumbnail cache at {:?}...", thumb_dir);
                    let _ = std::fs::remove_dir_all(&thumb_dir);
                }
            }

            // 7. Clean up preview cache
            if let Ok(cache_dir) = app_handle.path().app_cache_dir() {
                let preview_dir = cache_dir.join("previews");
                if preview_dir.exists() {
                    log::info!("Cleaning up preview cache at {:?}...", preview_dir);
                    let _ = std::fs::remove_dir_all(&preview_dir);
                }
            }

            // 8. Clean up partial download files
            let state = app_handle.state::<TelegramState>();
            let partials = state.partial_downloads.clone();
            if let Ok(mut paths) = partials.try_lock() {
                for path in paths.drain(..) {
                    if let Err(e) = std::fs::remove_file(&path) {
                        if e.kind() != std::io::ErrorKind::NotFound {
                            log::warn!("Failed to clean up partial download {}: {}", path, e);
                        }
                    } else {
                        log::info!("Cleaned up partial download: {}", path);
                    }
                }
            };
        }
    });
}



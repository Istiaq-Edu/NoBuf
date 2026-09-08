use grammers_client::Client;
use grammers_client::types::Peer;
use tauri::{State, AppHandle, Manager};
use sqlite::{Connection, Value};
use std::path::PathBuf;
use crate::commands::TelegramState;
use crate::commands::utils::map_error;
use crate::models::{PublicChannel, ChannelPreview, JoinedChannel, ForwardResult, FileMetadata, AdoptedFolder, EnrichedChannel};

/// [NB-PUB] sync payload. New builds write {channels, adopted}; the reader
/// falls back to a plain Vec<PublicChannel> for messages written by old builds.
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct NbPubSync {
    pub channels: Vec<PublicChannel>,
    #[serde(default)]
    pub adopted: Vec<AdoptedFolder>,
}

// ─── SQLite helpers ──────────────────────────────────────────────

fn db_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("nobuf_groups.db"))
}

fn get_connection(app: &AppHandle) -> Result<Connection, String> {
    let path = db_path(app)?;
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    conn.execute("CREATE TABLE IF NOT EXISTS public_channels (
        channel_id   INTEGER PRIMARY KEY,
        name         TEXT NOT NULL,
        username     TEXT,
        access_hash  INTEGER NOT NULL,
        is_private   INTEGER NOT NULL DEFAULT 0,
        added_at     INTEGER NOT NULL,
        is_member    INTEGER NOT NULL DEFAULT 1
    )").map_err(|e| e.to_string())?;
    // Group assignment (D9 parity with folders/chats): dev DBs created before
    // the column — best-effort backfill (normal_chats.rs is_bot pattern).
    let _ = conn.execute("ALTER TABLE public_channels ADD COLUMN group_id INTEGER");
    conn.execute("CREATE TABLE IF NOT EXISTS nb_pub_settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
    )").map_err(|e| e.to_string())?;
    Ok(conn)
}

/// Cross-module accessor: adopted_folders.rs drops adopted channels from
/// public_channels (one channel, one sidebar entry).
pub fn pub_get_connection(app: &AppHandle) -> Result<Connection, String> {
    get_connection(app)
}

fn vi(v: &Value) -> i64 {
    match v { Value::Integer(i) => *i, _ => 0 }
}

fn vs(v: &Value) -> String {
    match v { Value::String(s) => s.clone(), _ => String::new() }
}

fn vb(v: &Value) -> bool {
    match v { Value::Integer(i) => *i != 0, _ => false }
}

fn voi(v: &Value) -> Option<i64> {
    match v { Value::Integer(i) => Some(*i), _ => None }
}

fn row_to_public_channel(row: &[Value]) -> PublicChannel {
    PublicChannel {
        channel_id: vi(&row[0]),
        name: vs(&row[1]),
        username: if vs(&row[2]).is_empty() { None } else { Some(vs(&row[2])) },
        access_hash: vi(&row[3]),
        is_private: vb(&row[4]),
        added_at: vi(&row[5]),
        is_member: vb(&row[6]),
    }
}

// ─── Link parsing ────────────────────────────────────────────────

pub fn parse_channel_link(link: &str) -> Result<(String, String), String> {
    let link = link.trim();
    
    if link.starts_with('@') {
        let username = link[1..].to_string();
        if username.is_empty() {
            return Err("Empty username".to_string());
        }
        return Ok(("username".to_string(), username));
    }
    
    let stripped = if link.starts_with("https://t.me/") {
        &link["https://t.me/".len()..]
    } else if link.starts_with("http://t.me/") {
        &link["http://t.me/".len()..]
    } else if link.starts_with("t.me/") {
        &link["t.me/".len()..]
    } else {
        return Err("Invalid Telegram link. Use t.me/channelname, t.me/+invitehash, or @channelname".to_string());
    };
    
    let path = stripped.split('?').next().unwrap_or(stripped).split('#').next().unwrap_or(stripped);

        if path.starts_with('+') {
        let hash = path[1..].to_string();
        if hash.is_empty() {
            return Err("Empty invite hash".to_string());
        }
        return Ok(("invite_hash".to_string(), hash));
    }

    // Legacy invite format: t.me/joinchat/<hash> — same semantics as t.me/+<hash>.
    if path.starts_with("joinchat/") {
        let hash = path["joinchat/".len()..].to_string();
        if hash.is_empty() {
            return Err("Empty invite hash".to_string());
        }
        return Ok(("invite_hash".to_string(), hash));
    }

    if path.starts_with("c/") {
        return Err("Private channel links (t.me/c/...) require an invite link to join. Ask the channel admin for a t.me/+... invite link.".to_string());
    }
    
    if path.starts_with("s/") {
        let username = path["s/".len()..].to_string();
        if username.is_empty() {
            return Err("Empty username".to_string());
        }
        return Ok(("username".to_string(), username));
    }
    
    let username = path.to_string();
    if username.is_empty() {
        return Err("Empty username".to_string());
    }
    if !username.chars().all(|c| c.is_alphanumeric() || c == '_') {
        return Err("Invalid username format".to_string());
    }
    Ok(("username".to_string(), username))
}

// ─── Peer construction from stored access_hash ───────────────────

fn build_input_peer(channel_id: i64, access_hash: i64) -> grammers_tl_types::enums::InputPeer {
    grammers_tl_types::enums::InputPeer::Channel(
        grammers_tl_types::types::InputPeerChannel {
            channel_id,
            access_hash,
        }
    )
}

fn build_input_channel(channel_id: i64, access_hash: i64) -> grammers_tl_types::enums::InputChannel {
    grammers_tl_types::enums::InputChannel::Channel(
        grammers_tl_types::types::InputChannel {
            channel_id,
            access_hash,
        }
    )
}

// ─── Duration extraction ─────────────────────────────────────────

pub fn extract_duration_from_doc(doc: &grammers_tl_types::enums::Document) -> Option<f64> {
    if let grammers_tl_types::enums::Document::Document(d) = doc {
        for attr in &d.attributes {
            match attr {
                grammers_tl_types::enums::DocumentAttribute::Video(v) => return Some(v.duration),
                grammers_tl_types::enums::DocumentAttribute::Audio(a) => return Some(a.duration as f64),
                _ => {}
            }
        }
    }
    None
}

// ─── Channel link resolution (preview before join) ───────────────

#[tauri::command]
pub async fn cmd_resolve_channel_link(
    link: String,
    state: State<'_, TelegramState>,
) -> Result<ChannelPreview, String> {
    let (kind, value) = parse_channel_link(&link)?;

    let client_opt = { state.client.lock().await.clone() };
    let client = client_opt.ok_or("Not connected to Telegram")?;

    match kind.as_str() {
        "username" => {
            let raw_result = client.invoke(&grammers_tl_types::functions::contacts::ResolveUsername {
                username: value.clone(),
                referer: None,
            }).await.map_err(map_error)?;

            // ResolveUsername returns contacts::ResolvedPeer enum — unwrap to struct
            let result = grammers_tl_types::types::contacts::ResolvedPeer::from(raw_result);

            let mut found_channel: Option<(i64, i64, String)> = None;
            for chat in &result.chats {
                if let grammers_tl_types::enums::Chat::Channel(c) = chat {
                    if c.broadcast {
                        found_channel = Some((
                            c.id,
                            c.access_hash.unwrap_or(0),
                            c.title.clone(),
                        ));
                    }
                }
            }

            let (channel_id, access_hash, title) = found_channel
                .ok_or("No channel found with this username. It may be a group, not a channel.")?;

            // Check if already joined: the resolved peer matches the channel
            // ResolveUsername returns the resolved peer, not membership status.
                        // JoinChannel is idempotent, so always use the join flow.
                        let already_joined = false;

            Ok(ChannelPreview {
                title,
                about: None,
                participants_count: 0,
                is_channel: true,
                is_private: false,
                already_joined,
                channel_id: Some(channel_id),
                access_hash: Some(access_hash),
                username: Some(value),
            })
        }
        "invite_hash" => {
            let result = client.invoke(&grammers_tl_types::functions::messages::CheckChatInvite {
                hash: value,
            }).await.map_err(map_error)?;

            match result {
                grammers_tl_types::enums::ChatInvite::Invite(invite) => {
                    Ok(ChannelPreview {
                        title: invite.title,
                        about: invite.about,
                        participants_count: invite.participants_count,
                        is_channel: invite.channel,
                        is_private: true,
                        already_joined: false,
                        channel_id: None,
                        access_hash: None,
                        username: None,
                    })
                }
                grammers_tl_types::enums::ChatInvite::Already(already) => {
                    if let grammers_tl_types::enums::Chat::Channel(c) = &already.chat {
                        Ok(ChannelPreview {
                            title: c.title.clone(),
                            about: None,
                            participants_count: 0,
                            is_channel: c.broadcast,
                            is_private: true,
                            already_joined: true,
                            channel_id: Some(c.id),
                            access_hash: c.access_hash,
                            username: None,
                        })
                    } else {
                        Err("Already joined but not a channel".to_string())
                    }
                }
                grammers_tl_types::enums::ChatInvite::Peek(peek) => {
                    // Peekable channel (previewable without joining): the
                    // response carries the full Chat, so we can still show a
                    // preview card — with the id/hash needed for a join.
                    if let grammers_tl_types::enums::Chat::Channel(c) = &peek.chat {
                        Ok(ChannelPreview {
                            title: c.title.clone(),
                            about: None,
                            participants_count: 0,
                            is_channel: c.broadcast,
                            is_private: true,
                            already_joined: false,
                            channel_id: Some(c.id),
                            access_hash: c.access_hash,
                            username: None,
                        })
                    } else {
                        Err("This invite points to a group (NoBuf only supports channels).".to_string())
                    }
                }
            }
        }
        _ => Err("Unknown link type".to_string()),
    }
}

// Chats carried by an Updates response. `messages.ImportChatInvite` can answer
// with either `updates` or `updatesCombined` (the server merges update batches
// when the join produces more updates than a single object carries); matching
// only one variant silently dropped the joined channel and made the add step
// fail AFTER the join had already happened.
fn chats_from_updates(updates: &grammers_tl_types::enums::Updates) -> &[grammers_tl_types::enums::Chat] {
    use grammers_tl_types::enums::Updates;
    match updates {
        Updates::Updates(u) => &u.chats,
        Updates::Combined(u) => &u.chats,
        _ => &[],
    }
}

// ─── Join channel by link + DB insert ─────────────────────────────

#[tauri::command]
pub async fn cmd_join_channel_by_link(
    link: String,
    app: AppHandle,
    state: State<'_, TelegramState>,
) -> Result<PublicChannel, String> {
    let (kind, value) = parse_channel_link(&link)?;

    let client_opt = { state.client.lock().await.clone() };
    let client = client_opt.ok_or("Not connected to Telegram")?;

    let (channel_id, access_hash, title, username, is_private) = match kind.as_str() {
        "username" => {
            let raw_result = client.invoke(&grammers_tl_types::functions::contacts::ResolveUsername {
                username: value.clone(),
                referer: None,
            }).await.map_err(map_error)?;
            let result = grammers_tl_types::types::contacts::ResolvedPeer::from(raw_result);

            let mut found: Option<(i64, i64, String)> = None;
            for chat in &result.chats {
                if let grammers_tl_types::enums::Chat::Channel(c) = chat {
                    if c.broadcast {
                        found = Some((c.id, c.access_hash.unwrap_or(0), c.title.clone()));
                    }
                }
            }
            let (cid, ah, t) = found.ok_or("No channel found with this username")?;

            client.invoke(&grammers_tl_types::functions::channels::JoinChannel {
                channel: build_input_channel(cid, ah),
            }).await.map_err(map_error)?;

            (cid, ah, t, Some(value), false)
        }
        "invite_hash" => {
            let result = client.invoke(&grammers_tl_types::functions::messages::ImportChatInvite {
                hash: value.clone(),
            }).await;

            let mut found: Option<(i64, i64, String)> = None;
            match result {
                Ok(updates) => {
                    for chat in chats_from_updates(&updates) {
                        if let grammers_tl_types::enums::Chat::Channel(c) = chat {
                            if c.broadcast {
                                found = Some((c.id, c.access_hash.unwrap_or(0), c.title.clone()));
                            }
                        }
                    }
                }
                Err(e) => {
                    // A retry of an already-used invite link answers
                    // USER_ALREADY_PARTICIPANT — the join happened on an earlier
                    // attempt. Recover below instead of failing after the mutation.
                    let msg = e.to_string();
                    if !msg.contains("USER_ALREADY_PARTICIPANT") {
                        return Err(map_error(e));
                    }
                }
            }

            // The join happened (or we were already a member) but the response
            // carried no usable broadcast channel. Identify the exact chat via
            // the invite hash itself: as a member, CheckChatInvite answers
            // chatInviteAlready with the full Chat object.
            if found.is_none() {
                let check = client.invoke(&grammers_tl_types::functions::messages::CheckChatInvite {
                    hash: value,
                }).await.map_err(map_error)?;
                if let grammers_tl_types::enums::ChatInvite::Already(already) = check {
                    if let grammers_tl_types::enums::Chat::Channel(c) = already.chat {
                        if c.broadcast {
                            found = Some((c.id, c.access_hash.unwrap_or(0), c.title.clone()));
                        }
                    }
                }
            }

            let (cid, ah, t) = found.ok_or(
                "Joined, but NoBuf could not add it — it may be a group (NoBuf only supports \
                 channels). Leave it in Telegram if you joined it by accident."
            )?;
            (cid, ah, t, None, true)
        }
        _ => return Err("Unknown link type".to_string()),
    };

    // Deduplication check
    {
        let conn = get_connection(&app)?;
        let mut stmt = conn.prepare("SELECT channel_id FROM public_channels WHERE channel_id = ?")
            .map_err(|e| e.to_string())?;
        stmt.bind((1, channel_id)).map_err(|e| e.to_string())?;
        if stmt.next().map_err(|e| e.to_string())? == sqlite::State::Row {
            return Err("ALREADY_ADDED: This channel is already added to NoBuf".to_string());
        }
    }

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;

    let conn = get_connection(&app)?;
        let mut stmt = conn.prepare(
            "INSERT INTO public_channels (channel_id, name, username, access_hash, is_private, added_at, is_member) VALUES (?, ?, ?, ?, ?, ?, 1)"
        ).map_err(|e| e.to_string())?;
        stmt.bind((1, channel_id)).map_err(|e| e.to_string())?;
        stmt.bind((2, title.as_str())).map_err(|e| e.to_string())?;
        if let Some(ref un) = username {
            stmt.bind((3, un.as_str())).map_err(|e| e.to_string())?;
        } else {
            stmt.bind((3, Value::Null)).map_err(|e| e.to_string())?;
        }
        stmt.bind((4, access_hash)).map_err(|e| e.to_string())?;
        stmt.bind((5, if is_private { 1i64 } else { 0 })).map_err(|e| e.to_string())?;
        stmt.bind((6, now)).map_err(|e| e.to_string())?;
        stmt.next().map_err(|e| e.to_string())?;

    Ok(PublicChannel {
        channel_id,
        name: title,
        username,
        access_hash,
        is_private,
        added_at: now,
        is_member: true,
    })
}

// ─── List joined channels from dialogs ───────────────────────────

#[tauri::command]
pub async fn cmd_list_joined_channels(
    app: AppHandle,
    state: State<'_, TelegramState>,
) -> Result<Vec<JoinedChannel>, String> {
    let client_opt = { state.client.lock().await.clone() };
    if client_opt.is_none() {
        return Ok(Vec::new());
    }
    let client = client_opt.unwrap();

    // Get already-added public channel IDs from DB
    let added_ids: std::collections::HashSet<i64> = {
        let conn = get_connection(&app)?;
        let mut stmt = conn.prepare("SELECT channel_id FROM public_channels")
            .map_err(|e| e.to_string())?;
        let mut ids = std::collections::HashSet::new();
        while stmt.next().map_err(|e| e.to_string())? == sqlite::State::Row {
            ids.insert(vi(&stmt.read(0).map_err(|e| e.to_string())?));
        }
        ids
    };

    let mut channels = Vec::new();
    let mut dialogs = client.iter_dialogs();

    // F14: adopted channels must not be re-addable as public channels —
    // mark them so the modal disables the row (one channel, one sidebar entry).
    let adopted_ids: std::collections::HashSet<i64> =
        crate::commands::adopted_folders::load_adopted_folders(&app)
            .unwrap_or_default()
            .into_iter()
            .map(|r| r.channel_id)
            .collect();

    while let Some(dialog) = dialogs.next().await.map_err(map_error)? {
        if let Peer::Channel(c) = &dialog.peer {
            if !c.raw.broadcast {
                continue;
            }
            let id = c.raw.id;
            let is_nb = c.raw.title.to_lowercase().contains("[nb]") || adopted_ids.contains(&id);
            channels.push(JoinedChannel {
                channel_id: id,
                name: c.raw.title.clone(),
                username: c.raw.username.clone(),
                access_hash: c.raw.access_hash.unwrap_or(0),
                already_added: added_ids.contains(&id),
                is_nb_folder: is_nb,
                is_creator: c.raw.creator,
                is_admin_post: c.raw.admin_rights.as_ref()
                    .map(|r| matches!(r, grammers_tl_types::enums::ChatAdminRights::Rights(rights) if rights.post_messages))
                    .unwrap_or(false) || c.raw.creator,
            });
        }
    }

    channels.sort_by(|a, b| {
        match (a.is_nb_folder, b.is_nb_folder) {
            (true, false) => std::cmp::Ordering::Greater,
            (false, true) => std::cmp::Ordering::Less,
            _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
        }
    });

    Ok(channels)
}

// ─── Add a joined channel to NoBuf ───────────────────────────────

// Fetch a channel by id + access_hash directly. Used when the caller already
// knows the access_hash (e.g. from a CheckChatInvite preview): deterministic,
// no dependency on the dialog list. Channels joined via invite link are
// auto-archived by Telegram and absent from the main dialog list, so a
// dialog scan cannot find them even for members.
async fn resolve_channel_by_hash(
    client: &Client,
    channel_id: i64,
    access_hash: i64,
) -> Result<(String, Option<String>, i64), String> {
    let result = client.invoke(&grammers_tl_types::functions::channels::GetChannels {
        id: vec![build_input_channel(channel_id, access_hash)],
    }).await.map_err(map_error)?;

    match result {
        grammers_tl_types::enums::messages::Chats::Chats(c) => c.chats.into_iter().next(),
        grammers_tl_types::enums::messages::Chats::Slice(c) => c.chats.into_iter().next(),
    }
    .and_then(|chat| match chat {
        grammers_tl_types::enums::Chat::Channel(c) => {
            // getChannels may answer with a min-channel whose access_hash was
            // stripped; trust the hash the caller passed over a None here.
            Some((c.title, c.username, c.access_hash.filter(|h| *h != 0).unwrap_or(access_hash)))
        }
        _ => None,
    })
    .ok_or_else(|| format!("Channel {} not found", channel_id))
}

#[tauri::command]
pub async fn cmd_add_joined_channel(
    channel_id: i64,
    access_hash: Option<i64>,
    app: AppHandle,
    state: State<'_, TelegramState>,
) -> Result<PublicChannel, String> {
    let client_opt = { state.client.lock().await.clone() };
    let client = client_opt.ok_or("Not connected to Telegram")?;

    // Deduplication check
    {
        let conn = get_connection(&app)?;
        let mut stmt = conn.prepare("SELECT channel_id FROM public_channels WHERE channel_id = ?")
            .map_err(|e| e.to_string())?;
        stmt.bind((1, channel_id)).map_err(|e| e.to_string())?;
        if stmt.next().map_err(|e| e.to_string())? == sqlite::State::Row {
            return Err("ALREADY_ADDED: This channel is already added to NoBuf".to_string());
        }
    }

    // Resolve the channel: direct fetch by access_hash when the caller has one
    // (preview of an already-joined channel), else peer cache, else dialog scan.
    // The direct fetch matters because channels joined via invite link are
    // auto-archived by Telegram and never appear in the main dialog list the
    // scan walks (folder_id: None), so the scan alone errors
    // "Channel not found in your dialogs" even though we are a member.
    let (name, username, ah) = if let Some(ah) = access_hash {
        resolve_channel_by_hash(&client, channel_id, ah).await?
    } else {
        let peer = {
            let cache = state.peer_cache.read().await;
            cache.get(&channel_id).cloned()
        };
        if let Some(Peer::Channel(c)) = peer {
            (c.raw.title.clone(), c.raw.username.clone(), c.raw.access_hash.unwrap_or(0))
        } else {
            let mut dialogs = client.iter_dialogs();
            let mut found = None;
            while let Some(dialog) = dialogs.next().await.map_err(map_error)? {
                if let Peer::Channel(c) = &dialog.peer {
                    if c.raw.id == channel_id {
                        found = Some((c.raw.title.clone(), c.raw.username.clone(), c.raw.access_hash.unwrap_or(0)));
                        break;
                    }
                }
            }
            found.ok_or("Channel not found in your dialogs")?
        }
    };

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;

    let is_private = username.is_none();

    let conn = get_connection(&app)?;
    conn.execute(format!(
        "INSERT INTO public_channels (channel_id, name, username, access_hash, is_private, added_at, is_member) VALUES ({}, '{}', {}, {}, {}, {}, 1)",
        channel_id,
        name.replace("'", "''"),
        username.as_ref().map(|s| format!("'{}'", s.replace("'", "''"))).unwrap_or("NULL".to_string()),
        ah,
        if is_private { 1 } else { 0 },
        now,
    )).map_err(|e| e.to_string())?;

    Ok(PublicChannel {
        channel_id,
        name,
        username,
        access_hash: ah,
        is_private,
        added_at: now,
        is_member: true,
    })
}

// ─── Get all public channels from DB ─────────────────────────────

#[tauri::command]
pub fn cmd_get_public_channels(
    app: AppHandle,
) -> Result<Vec<PublicChannel>, String> {
    let conn = get_connection(&app)?;
    let mut stmt = conn.prepare(
        "SELECT channel_id, name, username, access_hash, is_private, added_at, is_member FROM public_channels ORDER BY added_at"
    ).map_err(|e| e.to_string())?;

    let mut channels = Vec::new();
    while stmt.next().map_err(|e| e.to_string())? == sqlite::State::Row {
        let row: Vec<Value> = (0..7).map(|i| stmt.read(i).unwrap_or(Value::Null)).collect();
        channels.push(row_to_public_channel(&row));
    }
    Ok(channels)
}

// ─── Group assignment (D9 parity with folders/chats) ─────────────

/// Assign a public channel to a colored group (null = unassign).
/// Group data is DEVICE-LOCAL: the [NB-PUB] sync payload/reconcile never
/// touch group_id, matching folder/chat assignment semantics.
#[tauri::command]
pub fn cmd_assign_public_channel_to_group(
    channel_id: i64,
    group_id: Option<i64>,
    app: AppHandle,
) -> Result<bool, String> {
    let conn = get_connection(&app)?;
    let mut stmt = conn.prepare("UPDATE public_channels SET group_id = ? WHERE channel_id = ?")
        .map_err(|e| e.to_string())?;
    match group_id {
        Some(g) => stmt.bind((1, g)).map_err(|e| e.to_string())?,
        None => stmt.bind((1, Value::Null)).map_err(|e| e.to_string())?,
    }
    stmt.bind((2, channel_id)).map_err(|e| e.to_string())?;
    stmt.next().map_err(|e| e.to_string())?;
    Ok(true)
}

/// Public channel id → group (id, color) map for the sidebar's chip filtering.
/// Mirrors cmd_get_enriched_chats (normal_chats.rs) — channels absent from
/// the map render unassigned; the LEFT JOIN keeps rows with NULL group_id.
#[tauri::command]
pub fn cmd_get_enriched_public_channels(app: AppHandle) -> Result<Vec<EnrichedChannel>, String> {
    let conn = get_connection(&app)?;
    let mut stmt = conn.prepare(
        "SELECT p.channel_id, p.group_id, g.color_hex FROM public_channels p LEFT JOIN groups g ON p.group_id = g.id",
    ).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    while stmt.next().map_err(|e| e.to_string())? == sqlite::State::Row {
        let row: Vec<Value> = (0..3).map(|i| stmt.read(i).unwrap_or(Value::Null)).collect();
        out.push(EnrichedChannel {
            channel_id: vi(&row[0]),
            group_id: voi(&row[1]),
            group_color: match &row[2] { Value::String(s) => Some(s.clone()), _ => None },
        });
    }
    Ok(out)
}

// ─── Get files from a public channel (paginated, 50 per page) ───

#[tauri::command]
pub async fn cmd_get_public_channel_files(
    channel_id: i64,
    offset_id: Option<i32>,
    app: AppHandle,
    state: State<'_, TelegramState>,
) -> Result<(Vec<FileMetadata>, bool), String> {
    let client_opt = { state.client.lock().await.clone() };
    let client = client_opt.ok_or("Not connected to Telegram")?;

    let access_hash = {
        let conn = get_connection(&app)?;
        let mut stmt = conn.prepare("SELECT access_hash, is_member FROM public_channels WHERE channel_id = ?")
            .map_err(|e| e.to_string())?;
        stmt.bind((1, channel_id)).map_err(|e| e.to_string())?;
        if stmt.next().map_err(|e| e.to_string())? != sqlite::State::Row {
            return Err("Channel not found in NoBuf database".to_string());
        }
        let ah = vi(&stmt.read(0).map_err(|e| e.to_string())?);
        let is_member = vb(&stmt.read(1).map_err(|e| e.to_string())?);
        if !is_member {
            return Err("NOT_A_MEMBER: You are no longer a member of this channel".to_string());
        }
        ah
    };

    let input_peer = build_input_peer(channel_id, access_hash);

    let result = client.invoke(&grammers_tl_types::functions::messages::GetHistory {
            peer: input_peer,
            offset_id: offset_id.unwrap_or(0),
            offset_date: 0,
            add_offset: 0,
            limit: 100,
            max_id: 0,
            min_id: 0,
            hash: 0,
        }).await.map_err(|e| {
            let err = e.to_string();
            if err.contains("CHANNEL_PRIVATE") || err.contains("CHANNEL_INVALID") {
                "NOT_A_MEMBER: You are no longer a member of this channel".to_string()
            } else {
                map_error(e)
            }
        })?;

        let messages = match result {
            grammers_tl_types::enums::messages::Messages::Messages(msgs) => msgs.messages,
            grammers_tl_types::enums::messages::Messages::Slice(msgs) => msgs.messages,
            grammers_tl_types::enums::messages::Messages::ChannelMessages(msgs) => msgs.messages,
            _ => Vec::new(),
        };

        log::info!("[Public Channel] GetHistory returned {} messages for channel {}", messages.len(), channel_id);

    let mut files = Vec::new();
    let limit = 50;
    let mut count = 0;
    let has_more = messages.len() >= 100;

    for msg in messages {
        if count >= limit {
            break;
        }
        if let grammers_tl_types::enums::Message::Message(m) = msg {
            if let Some(media) = &m.media {
                let (name, size, mime, ext, duration) = match media {
                    grammers_tl_types::enums::MessageMedia::Document(d) => {
                        if let Some(grammers_tl_types::enums::Document::Document(doc)) = &d.document {
                            let n = crate::commands::utils::document_display_name(
                                &doc.attributes,
                                doc.mime_type.as_str(),
                                m.id,
                            );
                            let s = doc.size as u64;
                            let mi = doc.mime_type.clone();
                            let e = std::path::Path::new(&n).extension().map(|os| os.to_str().unwrap_or("").to_string());
                            (n, s, Some(mi), e, extract_duration_from_doc(&grammers_tl_types::enums::Document::Document(doc.clone())))
                        } else {
                            continue;
                        }
                    }
                    grammers_tl_types::enums::MessageMedia::Photo(_) => {
                        ("Photo.jpg".to_string(), 0, Some("image/jpeg".to_string()), Some("jpg".to_string()), None)
                    }
                    _ => continue,
                };
                files.push(FileMetadata {
                    id: m.id as i64,
                    folder_id: Some(channel_id),
                    name,
                    size,
                    mime_type: mime,
                    file_ext: ext,
                    created_at: m.date.to_string(),
                    icon_type: "file".to_string(),
                    duration: duration.or_else(|| crate::commands::video_thumb::cached_duration(Some(channel_id), m.id as i32)),
                    thumb_available: crate::commands::video_thumb::has_any_thumb_raw(media),
                });
                count += 1;
            }
        }
    }

    log::info!("[Public Channel] Extracted {} files (has_more={}) for channel {}", files.len(), has_more, channel_id);

    Ok((files, has_more))
}

// ─── Remove a public channel from NoBuf (+ optionally leave on Telegram) ───

#[tauri::command]
pub async fn cmd_remove_public_channel(
    channel_id: i64,
    leave_on_telegram: bool,
    app: AppHandle,
    state: State<'_, TelegramState>,
) -> Result<bool, String> {
    let access_hash = {
        let conn = get_connection(&app)?;
        let mut stmt = conn.prepare("SELECT access_hash FROM public_channels WHERE channel_id = ?")
            .map_err(|e| e.to_string())?;
        stmt.bind((1, channel_id)).map_err(|e| e.to_string())?;
        if stmt.next().map_err(|e| e.to_string())? != sqlite::State::Row {
            return Err("Channel not found in NoBuf database".to_string());
        }
        vi(&stmt.read(0).map_err(|e| e.to_string())?)
    };

    if leave_on_telegram {
        let client_opt = { state.client.lock().await.clone() };
        if let Some(client) = client_opt {
            if let Err(e) = client.invoke(&grammers_tl_types::functions::channels::LeaveChannel {
                channel: build_input_channel(channel_id, access_hash),
            }).await {
                // The leave is best-effort: the row must still be removed from
                // NoBuf (the user's actual intent). CHANNEL_PRIVATE /
                // USER_NOT_PARTICIPANT mean we're already out — the exact
                // state the user asked for. Anything else is a real failure
                // worth surfacing, but still must not strand the local state.
                let msg = e.to_string();
                if !(msg.contains("CHANNEL_PRIVATE") || msg.contains("USER_NOT_PARTICIPANT")) {
                    log::warn!("[Public Channels] LeaveChannel for {} failed (removing anyway): {}", channel_id, msg);
                }
            }
        }
    }

    let conn = get_connection(&app)?;
        {
            let mut stmt = conn.prepare("DELETE FROM public_channels WHERE channel_id = ?")
                .map_err(|e| e.to_string())?;
            stmt.bind((1, channel_id)).map_err(|e| e.to_string())?;
            stmt.next().map_err(|e| e.to_string())?;
        }

        state.peer_cache.write().await.remove(&channel_id);

    Ok(true)
}

// ─── Forward files from a public channel to a [NB] folder ───

#[tauri::command]
pub async fn cmd_forward_to_folder(
    source_channel_id: i64,
    message_ids: Vec<i32>,
    target_folder_id: i64,
    app: AppHandle,
    state: State<'_, TelegramState>,
) -> Result<ForwardResult, String> {
    // F-B3: source==target would forward every message onto itself (duplicate
    // the chat's history) and toast a lying success. Mirror cmd_move_files'
    // early-return guard (fs.rs) — the frontend also filters the source from
    // the target list, this is the backend half of the same hardening.
    if source_channel_id == target_folder_id {
        return Err("Source and target are the same chat".to_string());
    }

    let client_opt = { state.client.lock().await.clone() };
    let client = client_opt.ok_or("Not connected to Telegram")?;

    // Source resolution: public_channels table first, then normal_chats
    // (chat sources — D17). Folders/Saved need neither (resolve_peer).
    let source_input_peer: grammers_tl_types::enums::InputPeer = {
        let source_access_hash = {
            let conn = get_connection(&app)?;
            let mut stmt = conn.prepare("SELECT access_hash FROM public_channels WHERE channel_id = ?")
                .map_err(|e| e.to_string())?;
            stmt.bind((1, source_channel_id)).map_err(|e| e.to_string())?;
            if stmt.next().map_err(|e| e.to_string())? == sqlite::State::Row {
                Some(vi(&stmt.read(0).map_err(|e| e.to_string())?))
            } else {
                None
            }
        };
        match source_access_hash {
            Some(hash) => build_input_peer(source_channel_id, hash),
            None => {
                // Not a public channel — try the chats table (kind-checked).
                let chat = crate::commands::normal_chats::load_normal_chats(&app)
                    .map_err(|e| e.to_string())?
                    .into_iter()
                    .find(|c| c.chat_id == source_channel_id);
                match chat {
                    Some(c) => crate::commands::normal_chats::resolve_chat_peer_pub(&c)?,
                    None => return Err("Source channel not found".to_string()),
                }
            }
        }
    };

    let target_peer = crate::commands::utils::resolve_peer(&client, Some(target_folder_id), &state.peer_cache).await?;
    let source_input_peer = source_input_peer;

    let mut errors = Vec::new();
    let mut forwarded = 0;

    match client.forward_messages(&target_peer, &message_ids, &source_input_peer).await {
        Ok(_) => {
            forwarded = message_ids.len() as i32;
        }
        Err(e) => {
            let err_str = e.to_string();
            if err_str.contains("FLOOD_WAIT") {
                errors.push(map_error(e));
            } else {
                errors.push(format!("Forward failed: {}", err_str));
            }
        }
    }

    Ok(ForwardResult {
        success: errors.is_empty(),
        forwarded_count: forwarded,
        errors,
    })
}

// ─── [NB-PUB] helper functions ───────────────────────────────────

fn get_setting(app: &AppHandle, key: &str) -> Option<String> {
    let conn = get_connection(app).ok()?;
    let mut stmt = conn.prepare("SELECT value FROM nb_pub_settings WHERE key = ?").ok()?;
    stmt.bind((1, key)).ok()?;
    if stmt.next().ok()? == sqlite::State::Row {
        Some(vs(&stmt.read(0).ok()?))
    } else {
        log::debug!("[NB-PUB] get_setting: no row for key '{}'", key);
        None
    }
}

fn set_setting(app: &AppHandle, key: &str, value: &str) {
    if let Ok(conn) = get_connection(app) {
        let _ = conn.execute(format!(
            "INSERT INTO nb_pub_settings (key, value) VALUES ('{}', '{}') ON CONFLICT(key) DO UPDATE SET value = '{}'",
            key.replace("'", "''"), value.replace("'", "''"), value.replace("'", "''")
        ));
    }
}

async fn find_or_create_nb_pub_channel(
    client: &Client,
    app: &AppHandle,
    state: &TelegramState,
) -> Result<i64, String> {
    if let Some(id_str) = get_setting(app, "nb_pub_channel_id") {
        if let Ok(id) = id_str.parse::<i64>() {
            return Ok(id);
        }
    }

    let mut dialogs = client.iter_dialogs();
    while let Some(dialog) = dialogs.next().await.map_err(map_error)? {
        if let Peer::Channel(c) = &dialog.peer {
            if c.raw.title.eq_ignore_ascii_case("[NB-PUB]") {
                set_setting(app, "nb_pub_channel_id", &c.raw.id.to_string());
                state.peer_cache.write().await.insert(c.raw.id, dialog.peer.clone());
                return Ok(c.raw.id);
            }
        }
    }

    let result = client.invoke(&grammers_tl_types::functions::channels::CreateChannel {
        broadcast: true,
        megagroup: false,
        title: "[NB-PUB]".to_string(),
        about: "NoBuf sync data — do not delete".to_string(),
        geo_point: None,
        address: None,
        for_import: false,
        forum: false,
        ttl_period: None,
    }).await.map_err(map_error)?;

    let chat_id = match result {
        grammers_tl_types::enums::Updates::Updates(u) => {
            let chat = u.chats.first().ok_or("No chat in CreateChannel response")?;
            if let grammers_tl_types::enums::Chat::Channel(c) = chat {
                // Persist the fresh hash at creation so later lookups skip the
                // dialog scan (which cannot see archived channels).
                if let Some(ah) = c.access_hash {
                    if ah != 0 {
                        set_setting(app, "nb_pub_access_hash", &ah.to_string());
                    }
                }
                c.id
            } else {
                return Err("Created chat is not a channel".to_string());
            }
        }
        _ => return Err("Unexpected CreateChannel response".to_string()),
    };

    set_setting(app, "nb_pub_channel_id", &chat_id.to_string());
    Ok(chat_id)
}

async fn get_nb_pub_access_hash(
    client: &Client,
    channel_id: i64,
    app: &AppHandle,
    state: &TelegramState,
) -> Result<i64, String> {
    // 1. Peer cache (in-memory, fastest)
    {
        let cache = state.peer_cache.read().await;
        if let Some(Peer::Channel(c)) = cache.get(&channel_id) {
            let ah = c.raw.access_hash.unwrap_or(0);
            if ah != 0 {
                set_setting(app, "nb_pub_access_hash", &ah.to_string());
                return Ok(ah);
            }
        }
    }

    // 2. Persisted settings — survives restarts AND manual archiving (the
    //    dialog scan only walks the main list, folder_id: None).
    if let Some(ah_str) = get_setting(app, "nb_pub_access_hash") {
        if let Ok(ah) = ah_str.parse::<i64>() {
            if ah != 0 {
                return Ok(ah);
            }
        }
    }

    // 3. Dialog scan (only path that verifies the hash is still current)
    let mut dialogs = client.iter_dialogs();
    while let Some(dialog) = dialogs.next().await.map_err(map_error)? {
        if let Peer::Channel(c) = &dialog.peer {
            if c.raw.id == channel_id {
                let ah = c.raw.access_hash.unwrap_or(0);
                if ah != 0 {
                    set_setting(app, "nb_pub_access_hash", &ah.to_string());
                }
                state.peer_cache.write().await.insert(channel_id, dialog.peer.clone());
                return Ok(ah);
            }
        }
    }

    Err("Could not find [NB-PUB] channel access hash".to_string())
}

// ─── Update [NB-PUB] sync (upload current public_channels to NB-PUB channel) ───

#[tauri::command]
pub async fn cmd_update_nb_pub_sync(
    app: AppHandle,
    state: State<'_, TelegramState>,
) -> Result<bool, String> {
    let client_opt = { state.client.lock().await.clone() };
    let client = client_opt.ok_or("Not connected to Telegram")?;

    let channels: Vec<PublicChannel> = {
        let conn = get_connection(&app)?;
        let mut stmt = conn.prepare(
            "SELECT channel_id, name, username, access_hash, is_private, added_at, is_member FROM public_channels WHERE is_member = 1"
        ).map_err(|e| e.to_string())?;
        let mut result = Vec::new();
        while stmt.next().map_err(|e| e.to_string())? == sqlite::State::Row {
            let row: Vec<Value> = (0..7).map(|i| stmt.read(i).unwrap_or(Value::Null)).collect();
            result.push(row_to_public_channel(&row));
        }
        result
    };

    // Wrapper payload: {channels, adopted} — new builds write both. Old builds
    // fail to parse the wrapper and gracefully keep their local list (the
    // existing from_slice error arm), so no migration needed.
    let adopted = crate::commands::adopted_folders::load_adopted_folders(&app)
        .unwrap_or_default();
    let payload = NbPubSync { channels, adopted };
    let json_data = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    let json_bytes = json_data.as_bytes().to_vec();

    let nb_pub_id = find_or_create_nb_pub_channel(&client, &app, &state).await?;
    let ah = get_nb_pub_access_hash(&client, nb_pub_id, &app, &state).await?;

    // Capture the old message id BEFORE the new upload overwrites the setting.
    let old_msg_id: Option<i32> = get_setting(&app, "nb_pub_message_id")
        .and_then(|s| s.parse::<i32>().ok())
        .filter(|id| *id > 0);

    // Upload new JSON file FIRST, then delete the old message. If we crash
    // between the two, the failure mode is a leftover duplicate (self-healing:
    // sync reads the newest message, limit=1) instead of losing the only copy
    // of the sync data remotely.
    let temp_path = std::env::temp_dir().join("nb_pub_sync.json");
    std::fs::write(&temp_path, &json_bytes).map_err(|e| e.to_string())?;

    let uploaded = client.upload_file(&temp_path).await.map_err(map_error)?;

    use grammers_client::InputMessage;
    let input_peer = build_input_peer(nb_pub_id, ah);
    let message = InputMessage::new().text("").document(uploaded);
    let sent = client.send_message(&input_peer, message).await.map_err(|e| {
        // Stale [NB-PUB] (deleted/recreated elsewhere): clear the settings so the
        // next upload recreates the channel instead of failing forever.
        let msg = e.to_string();
        if msg.contains("CHANNEL_PRIVATE") || msg.contains("CHANNEL_INVALID") {
            set_setting(&app, "nb_pub_channel_id", "");
            set_setting(&app, "nb_pub_message_id", "");
            set_setting(&app, "nb_pub_access_hash", "");
            log::warn!("[NB-PUB] upload failed with stale channel ({}); cleared settings", msg);
        }
        map_error(e)
    })?;

    set_setting(&app, "nb_pub_message_id", &sent.id().to_string());

    // Delete old sync message only after the new one is up.
    if let Some(old_id) = old_msg_id {
        if let Err(e) = client.invoke(&grammers_tl_types::functions::channels::DeleteMessages {
            channel: build_input_channel(nb_pub_id, ah),
            id: vec![old_id],
        }).await {
            log::warn!("[NB-PUB] deleting old sync message {} failed: {}", old_id, e);
        }
    }

    Ok(true)
}

// ─── Sync public channels (download from NB-PUB and reconcile with local DB) ───

#[tauri::command]
pub async fn cmd_sync_public_channels(
    app: AppHandle,
    state: State<'_, TelegramState>,
) -> Result<Vec<PublicChannel>, String> {
    let client_opt = { state.client.lock().await.clone() };
    if client_opt.is_none() {
        return cmd_get_public_channels(app);
    }
    let client = client_opt.unwrap();

    // Try to find [NB-PUB] channel
    let nb_pub_id = if let Some(id_str) = get_setting(&app, "nb_pub_channel_id") {
        id_str.parse::<i64>().ok()
    } else {
        None
    };

    let nb_pub_id = match nb_pub_id {
        Some(id) => id,
        None => {
            let mut found = None;
            let mut dialogs = client.iter_dialogs();
            while let Some(dialog) = dialogs.next().await.map_err(map_error)? {
                if let Peer::Channel(c) = &dialog.peer {
                    if c.raw.title.eq_ignore_ascii_case("[NB-PUB]") {
                        found = Some(c.raw.id);
                        state.peer_cache.write().await.insert(c.raw.id, dialog.peer.clone());
                        break;
                    }
                }
            }
            match found {
                Some(id) => {
                    set_setting(&app, "nb_pub_channel_id", &id.to_string());
                    id
                }
                None => return cmd_get_public_channels(app),
            }
        }
    };

    let ah = get_nb_pub_access_hash(&client, nb_pub_id, &app, &state).await?;
    let input_peer = build_input_peer(nb_pub_id, ah);

    let result = client.invoke(&grammers_tl_types::functions::messages::GetHistory {
        peer: input_peer,
        offset_id: 0,
        offset_date: 0,
        add_offset: 0,
        limit: 1,
        max_id: 0,
        min_id: 0,
        hash: 0,
    }).await.map_err(|e| {
        // The stored [NB-PUB] id/hash went stale (channel deleted and recreated,
        // or the account left it). Clear the settings so the next upload lazily
        // recreates the channel instead of failing forever.
        let msg = e.to_string();
        if msg.contains("CHANNEL_PRIVATE") || msg.contains("CHANNEL_INVALID") {
            set_setting(&app, "nb_pub_channel_id", "");
            set_setting(&app, "nb_pub_message_id", "");
            set_setting(&app, "nb_pub_access_hash", "");
            log::warn!("[NB-PUB] channel gone ({}); cleared settings, will recreate on next upload", msg);
        }
        map_error(e)
    })?;

    let messages = crate::commands::utils::messages_from_history(&result);

    if messages.is_empty() {
        return cmd_get_public_channels(app);
    }

    let msg = match &messages[0] {
        grammers_tl_types::enums::Message::Message(m) => m,
        _ => return cmd_get_public_channels(app),
    };

    let media = match &msg.media {
        Some(grammers_tl_types::enums::MessageMedia::Document(d)) => d,
        _ => return cmd_get_public_channels(app),
    };

    let _doc = match &media.document {
        Some(grammers_tl_types::enums::Document::Document(d)) => d,
        _ => return cmd_get_public_channels(app),
    };

    // Download the JSON file content
    let media_enum = grammers_tl_types::enums::MessageMedia::Document(media.clone());
    let media_obj = grammers_client::types::Media::from_raw(media_enum)
        .ok_or("Failed to construct Media from sync document")?;

    let mut file_data = Vec::new();
        let mut download_attempts = 0;
        let max_download_attempts = 3;
        loop {
            download_attempts += 1;
            let mut iter = client.iter_download(&media_obj).chunk_size(64 * 1024);
            let mut success = true;
            file_data.clear();
            loop {
                let chunk_result = {
                    let _permit = state.download_semaphore.acquire().await.unwrap();
                    iter.next().await
                };
                let chunk = match chunk_result {
                    Ok(Some(c)) => c,
                    Ok(None) => break,
                    Err(e) => {
                        log::warn!("[NB-PUB] Sync download error (attempt {}): {}", download_attempts, e);
                        success = false;
                        break;
                    }
                };
                file_data.extend_from_slice(&chunk);
                tokio::task::yield_now().await;
            }
            if success {
                break;
            }
            if download_attempts >= max_download_attempts {
                return Err(format!("Sync download failed after {} attempts", max_download_attempts));
            }
            let delay = std::time::Duration::from_secs(2u64.pow(download_attempts as u32));
            log::info!("[NB-PUB] Retrying sync download in {}s...", delay.as_secs());
            tokio::time::sleep(delay).await;
        }

    // Wrapper payload {channels, adopted} with legacy fallback: old messages
    // hold a plain Vec<PublicChannel> — parse those too, adopted = empty.
    let (remote_channels, remote_adopted): (Vec<PublicChannel>, Vec<crate::models::AdoptedFolder>) =
        match serde_json::from_slice::<NbPubSync>(&file_data) {
            Ok(payload) => (payload.channels, payload.adopted),
            Err(wrapper_err) => match serde_json::from_slice::<Vec<PublicChannel>>(&file_data) {
                Ok(ch) => (ch, Vec::new()),
                Err(_) => {
                    // Corrupt/foreign JSON in [NB-PUB] must not brick the sidebar:
                    // log and keep the local list, exactly like the other fallbacks.
                    log::warn!("[NB-PUB] sync JSON parse failed ({}); keeping local list", wrapper_err);
                    return cmd_get_public_channels(app);
                }
            },
        };

    // Reconcile with local DB
    let conn = get_connection(&app)?;

    let mut local_ids: std::collections::HashSet<i64> = std::collections::HashSet::new();
    {
        let mut stmt = conn.prepare("SELECT channel_id FROM public_channels").map_err(|e| e.to_string())?;
        while stmt.next().map_err(|e| e.to_string())? == sqlite::State::Row {
            local_ids.insert(vi(&stmt.read(0).map_err(|e| e.to_string())?));
        }
    }

    let remote_ids: std::collections::HashSet<i64> = remote_channels.iter().map(|c| c.channel_id).collect();

    for ch in &remote_channels {
        if !local_ids.contains(&ch.channel_id) {
            conn.execute(format!(
                "INSERT INTO public_channels (channel_id, name, username, access_hash, is_private, added_at, is_member) VALUES ({}, '{}', {}, {}, {}, {}, 1)",
                ch.channel_id,
                ch.name.replace("'", "''"),
                ch.username.as_ref().map(|s| format!("'{}'", s.replace("'", "''"))).unwrap_or("NULL".to_string()),
                ch.access_hash,
                if ch.is_private { 1 } else { 0 },
                ch.added_at,
            )).map_err(|e| e.to_string())?;
        }
    }

    for local_id in &local_ids {
            if !remote_ids.contains(local_id) {
                let mut stmt = conn.prepare("DELETE FROM public_channels WHERE channel_id = ?")
                    .map_err(|e| e.to_string())?;
                stmt.bind((1, *local_id)).map_err(|e| e.to_string())?;
                stmt.next().map_err(|e| e.to_string())?;
            }
        }

    // ─── Adopted-folder reconcile ───────────────────────────────────
    // Same last-writer-wins semantics as channels: insert/update remote rows
    // AND delete local rows absent remotely (F10 — the delete loop was missing,
    // so unadopting on one device never propagated to the others). Rights are
    // re-verified per device: a remote adoption for a channel this account
    // cannot write to is skipped (logged), never blindly inserted.
    // Legacy messages (old builds) parse to an EMPTY adopted list — deleting
    // local rows then would wipe adoptions on a mixed-version fleet, so the
    // delete loop only runs when the payload was the new wrapper shape.
    let adopted_is_wrapper = serde_json::from_slice::<NbPubSync>(&file_data).is_ok();
    let mut local_adopted_ids: Vec<i64> = Vec::new();
    {
        let conn2 = crate::commands::adopted_folders::adopted_get_connection(&app)?;
        let mut stmt = conn2.prepare("SELECT channel_id FROM adopted_folders")
            .map_err(|e| e.to_string())?;
        while stmt.next().map_err(|e| e.to_string())? == sqlite::State::Row {
            local_adopted_ids.push(vi(&stmt.read(0).map_err(|e| e.to_string())?));
        }
    }
    if adopted_is_wrapper {
        let remote_adopted_ids: std::collections::HashSet<i64> =
            remote_adopted.iter().map(|r| r.channel_id).collect();
        for local_id in &local_adopted_ids {
            if !remote_adopted_ids.contains(local_id) {
                log::info!("[NB-PUB] adoption {} not in remote list — unadopting (last-writer-wins)", local_id);
                if let Ok(conn2) = crate::commands::adopted_folders::adopted_get_connection(&app) {
                    let _ = crate::commands::adopted_folders::delete_adopted_row(&conn2, *local_id);
                }
            }
        }
    }
    if !remote_adopted.is_empty() {
        let client_ref = &client;
        for rec in &remote_adopted {
            match crate::commands::adopted_folders::fetch_channel_fresh(client_ref, rec.channel_id, rec.access_hash).await {
                crate::commands::adopted_folders::Fresh::Ok { access_hash: fresh_hash, title, creator, rights, .. } => {
                    // F3 (sync side): a channel titled with [NB] is a regular
                    // folder — never adopt it (mirrors evaluate_for_adoption
                    // and the scan-merge guard).
                    if crate::commands::adopted_folders::title_matches_nb_folder(&title) {
                        log::warn!("[NB-PUB] remote adoption {} now [NB]-titled; skipped", rec.channel_id);
                        continue;
                    }
                    if crate::commands::adopted_folders::can_adopt_flags(creator, &rights) {
                        let now = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_secs() as i64;
                        // F13: use the adopted_folders connection — it creates
                        // the table (get_connection doesn't; fresh profiles
                        // would fail with "no such table").
                        let conn2 = crate::commands::adopted_folders::adopted_get_connection(&app)?;
                        let mut stmt = conn2.prepare(
                            "INSERT INTO adopted_folders (channel_id, access_hash, title, adopted_at) VALUES (?, ?, ?, ?) ON CONFLICT(channel_id) DO UPDATE SET access_hash = ?, title = ?"
                        ).map_err(|e| e.to_string())?;
                        stmt.bind((1, rec.channel_id)).map_err(|e| e.to_string())?;
                        stmt.bind((2, fresh_hash)).map_err(|e| e.to_string())?;
                        stmt.bind((3, title.as_str())).map_err(|e| e.to_string())?;
                        stmt.bind((4, now)).map_err(|e| e.to_string())?;
                        stmt.bind((5, fresh_hash)).map_err(|e| e.to_string())?;
                        stmt.bind((6, title.as_str())).map_err(|e| e.to_string())?;
                        stmt.next().map_err(|e| e.to_string())?;
                    } else {
                        log::warn!("[NB-PUB] remote adoption {} lacks rights here — skipped", rec.channel_id);
                    }
                }
                crate::commands::adopted_folders::Fresh::Gone => {
                    log::warn!("[NB-PUB] remote adoption {} unreachable here — skipped", rec.channel_id);
                }
                // F8: transient errors — keep everything, retry next sync.
                crate::commands::adopted_folders::Fresh::Unreachable(e) => {
                    log::warn!("[NB-PUB] remote adoption {} transient error ({}); skipped this sync", rec.channel_id, e);
                }
            }
        }
    }

    set_setting(&app, "nb_pub_message_id", &msg.id.to_string());

    // Return reconciled list
    let mut stmt = conn.prepare(
        "SELECT channel_id, name, username, access_hash, is_private, added_at, is_member FROM public_channels ORDER BY added_at"
    ).map_err(|e| e.to_string())?;
    let mut result = Vec::new();
    while stmt.next().map_err(|e| e.to_string())? == sqlite::State::Row {
        let row: Vec<Value> = (0..7).map(|i| stmt.read(i).unwrap_or(Value::Null)).collect();
        result.push(row_to_public_channel(&row));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_channel_link_accepts_legacy_joinchat_invite() {
        // t.me/joinchat/<hash> is Telegram's legacy invite format, equivalent
        // to t.me/+<hash>. It used to fall through to the username branch and
        // fail the charset check with "Invalid username format".
        assert_eq!(
            parse_channel_link("https://t.me/joinchat/cYEZsXNEvQ9mZGNl").unwrap(),
            ("invite_hash".to_string(), "cYEZsXNEvQ9mZGNl".to_string())
        );
        assert_eq!(
            parse_channel_link("t.me/joinchat/abc123").unwrap(),
            ("invite_hash".to_string(), "abc123".to_string())
        );
        // Plain https://t.me/joinchat (no hash) is username-shaped; it parses
        // as a username and the resolve call fails later with "No channel
        // found" — acceptable, not an invite misclassification.
        assert_eq!(
            parse_channel_link("https://t.me/joinchat").unwrap(),
            ("username".to_string(), "joinchat".to_string())
        );
        // Trailing slash with no hash is an empty invite — must error.
        assert!(parse_channel_link("https://t.me/joinchat/").is_err());
    }

    #[test]
    fn parse_channel_link_accepts_plus_invite_and_username() {
        assert_eq!(
            parse_channel_link("https://t.me/+JVFkVGMNwTdhY2Nh").unwrap(),
            ("invite_hash".to_string(), "JVFkVGMNwTdhY2Nh".to_string())
        );
        assert_eq!(
            parse_channel_link("t.me/+abc").unwrap(),
            ("invite_hash".to_string(), "abc".to_string())
        );
        assert_eq!(
            parse_channel_link("https://t.me/somechannel").unwrap(),
            ("username".to_string(), "somechannel".to_string())
        );
        assert_eq!(
            parse_channel_link("@somechannel").unwrap(),
            ("username".to_string(), "somechannel".to_string())
        );
        // Query strings must be stripped from usernames.
        assert_eq!(
            parse_channel_link("https://t.me/somechannel?foo=bar").unwrap(),
            ("username".to_string(), "somechannel".to_string())
        );
    }

    fn test_channel(id: i64, broadcast: bool) -> grammers_tl_types::enums::Chat {
        grammers_tl_types::enums::Chat::Channel(grammers_tl_types::types::Channel {
            creator: false,
            left: false,
            broadcast,
            verified: false,
            megagroup: false,
            restricted: false,
            signatures: false,
            min: false,
            scam: false,
            has_link: false,
            has_geo: false,
            slowmode_enabled: false,
            call_active: false,
            call_not_empty: false,
            fake: false,
            gigagroup: false,
            noforwards: false,
            join_to_send: false,
            join_request: false,
            forum: false,
            stories_hidden: false,
            stories_hidden_min: false,
            stories_unavailable: false,
            signature_profiles: false,
            autotranslation: false,
            broadcast_messages_allowed: false,
            monoforum: false,
            forum_tabs: false,
            id,
            access_hash: Some(id * 111),
            title: format!("Channel {}", id),
            username: None,
            photo: grammers_tl_types::enums::ChatPhoto::Empty,
            date: 0,
            restriction_reason: None,
            admin_rights: None,
            banned_rights: None,
            default_banned_rights: None,
            participants_count: None,
            usernames: None,
            stories_max_id: None,
            color: None,
            profile_color: None,
            emoji_status: None,
            level: None,
            subscription_until_date: None,
            bot_verification_icon: None,
            send_paid_messages_stars: None,
            linked_monoforum_id: None,
        })
    }

    #[test]
    fn chats_from_updates_extracts_from_updates_variant() {
        let chats = vec![test_channel(1, true)];
        let updates = grammers_tl_types::enums::Updates::Updates(
            grammers_tl_types::types::Updates {
                updates: vec![],
                users: vec![],
                chats,
                date: 0,
                seq: 0,
            },
        );
        assert_eq!(chats_from_updates(&updates).len(), 1);
        assert!(matches!(&chats_from_updates(&updates)[0],
            grammers_tl_types::enums::Chat::Channel(c) if c.id == 1));
    }

    #[test]
    fn chats_from_updates_extracts_from_combined_variant() {
        // The P0 bug: ImportChatInvite answered UpdatesCombined and the old
        // single-variant match dropped the joined channel entirely.
        let chats = vec![test_channel(2, true)];
        let updates = grammers_tl_types::enums::Updates::Combined(
            grammers_tl_types::types::UpdatesCombined {
                updates: vec![],
                users: vec![],
                chats,
                date: 0,
                seq_start: 0,
                seq: 0,
            },
        );
        assert_eq!(chats_from_updates(&updates).len(), 1);
        assert!(matches!(&chats_from_updates(&updates)[0],
            grammers_tl_types::enums::Chat::Channel(c) if c.id == 2));
    }

    #[test]
    fn chats_from_updates_empty_for_non_carrying_variants() {
        // Every other Updates variant carries no chats and must yield empty,
        // never panic, never unwrap None.
        let short_msg = grammers_tl_types::types::UpdateShortMessage {
            out: false, mentioned: false, media_unread: false, silent: false,
            id: 0, user_id: 0, message: String::new(), pts: 0, pts_count: 0,
            date: 0, fwd_from: None, via_bot_id: None, reply_to: None,
            entities: None, ttl_period: None,
        };
        let short_chat = grammers_tl_types::types::UpdateShortChatMessage {
            out: false, mentioned: false, media_unread: false, silent: false,
            id: 0, from_id: 0, chat_id: 0, message: String::new(), pts: 0, pts_count: 0,
            date: 0, fwd_from: None, via_bot_id: None, reply_to: None,
            entities: None, ttl_period: None,
        };
        let short = grammers_tl_types::types::UpdateShort {
            update: grammers_tl_types::enums::Update::MessageId(
                grammers_tl_types::types::UpdateMessageId { id: 0, random_id: 0 }),
            date: 0,
        };
        let short_sent = grammers_tl_types::types::UpdateShortSentMessage {
            out: false, id: 0, pts: 0, pts_count: 0, date: 0,
            media: None, entities: None, ttl_period: None,
        };
        let cases = vec![
            grammers_tl_types::enums::Updates::TooLong,
            grammers_tl_types::enums::Updates::UpdateShortMessage(short_msg),
            grammers_tl_types::enums::Updates::UpdateShortChatMessage(short_chat),
            grammers_tl_types::enums::Updates::UpdateShort(short),
            grammers_tl_types::enums::Updates::UpdateShortSentMessage(short_sent),
        ];
        for updates in &cases {
            assert!(chats_from_updates(updates).is_empty(),
                "expected empty chats for {:?}", updates);
        }
    }

    #[test]
    fn invite_join_broadcast_pick_prefers_broadcast_channel() {
        // Mirrors the extraction loop in cmd_join_channel_by_link: a megagroup
        // (broadcast=false) must not be picked as the joined channel.
        let chats = vec![test_channel(3, false), test_channel(4, true)];
        let updates = grammers_tl_types::enums::Updates::Combined(
            grammers_tl_types::types::UpdatesCombined {
                updates: vec![],
                users: vec![],
                chats,
                date: 0,
                seq_start: 0,
                seq: 0,
            },
        );
        let found = chats_from_updates(&updates).iter().find_map(|chat| {
            if let grammers_tl_types::enums::Chat::Channel(c) = chat {
                if c.broadcast { Some((c.id, c.access_hash.unwrap_or(0), c.title.clone())) } else { None }
            } else {
                None
            }
        });
        let (cid, _ah, _t) = found.expect("broadcast channel must be found");
        assert_eq!(cid, 4);
    }

    // ─── messages_from_history (sync download + search fix) ─────────

    fn test_message(id: i32) -> grammers_tl_types::enums::Message {
        grammers_tl_types::enums::Message::Message(grammers_tl_types::types::Message {
            out: false,
            mentioned: false,
            media_unread: false,
            silent: false,
            post: false,
            from_scheduled: false,
            legacy: false,
            edit_hide: false,
            pinned: false,
            noforwards: false,
            invert_media: false,
            offline: false,
            video_processing_pending: false,
            paid_suggested_post_stars: false,
            paid_suggested_post_ton: false,
            id,
            from_id: None,
            from_boosts_applied: None,
            peer_id: grammers_tl_types::enums::Peer::Channel(
                grammers_tl_types::types::PeerChannel { channel_id: 1 },
            ),
            saved_peer_id: None,
            fwd_from: None,
            via_bot_id: None,
            via_business_bot_id: None,
            reply_to: None,
            date: 0,
            message: String::new(),
            media: None,
            reply_markup: None,
            entities: None,
            views: None,
            forwards: None,
            replies: None,
            edit_date: None,
            post_author: None,
            grouped_id: None,
            reactions: None,
            restriction_reason: None,
            ttl_period: None,
            quick_reply_shortcut_id: None,
            effect: None,
            factcheck: None,
            report_delivery_until_date: None,
            paid_message_stars: None,
            suggested_post: None,
            schedule_repeat_period: None,
        })
    }

    #[test]
    fn messages_from_history_handles_channel_messages_variant() {
        // The sync-download bug: GetHistory against a channel answers
        // ChannelMessages; a 2-arm match silently dropped it.
        let msgs = vec![test_message(7), test_message(8)];
        let result = grammers_tl_types::enums::messages::Messages::ChannelMessages(
            grammers_tl_types::types::messages::ChannelMessages {
                inexact: false,
                pts: 0,
                count: 2,
                offset_id_offset: None,
                messages: msgs.clone(),
                topics: vec![],
                chats: vec![],
                users: vec![],
            },
        );
        let extracted = crate::commands::utils::messages_from_history(&result);
        assert_eq!(extracted.len(), 2, "ChannelMessages variant must not be dropped");
    }

    #[test]
    fn messages_from_history_handles_messages_and_slice_variants() {
        let msgs = vec![test_message(1)];
        let plain = grammers_tl_types::enums::messages::Messages::Messages(
            grammers_tl_types::types::messages::Messages {
                messages: msgs.clone(),
                topics: vec![],
                chats: vec![],
                users: vec![],
            },
        );
        assert_eq!(crate::commands::utils::messages_from_history(&plain).len(), 1);

        let slice = grammers_tl_types::enums::messages::Messages::Slice(
            grammers_tl_types::types::messages::MessagesSlice {
                inexact: false,
                count: 1,
                next_rate: None,
                offset_id_offset: None,
                search_flood: None,
                messages: msgs,
                topics: vec![],
                chats: vec![],
                users: vec![],
            },
        );
        assert_eq!(crate::commands::utils::messages_from_history(&slice).len(), 1);
    }

    // ─── NbPubSync wrapper: new shape + legacy fallback ────────────

    fn sample_public_channel() -> crate::models::PublicChannel {
        crate::models::PublicChannel {
            channel_id: 42,
            name: "Test Channel".to_string(),
            username: Some("testchannel".to_string()),
            access_hash: 111,
            is_private: false,
            added_at: 1_700_000_000,
            is_member: true,
        }
    }

    fn sample_adopted() -> crate::models::AdoptedFolder {
        crate::models::AdoptedFolder {
            channel_id: 99,
            access_hash: 222,
            title: "My Channel".to_string(),
            adopted_at: 1_700_000_001,
        }
    }

    #[test]
    fn nb_pub_wrapper_round_trips_channels_and_adopted() {
        let payload = NbPubSync {
            channels: vec![sample_public_channel()],
            adopted: vec![sample_adopted()],
        };
        let json = serde_json::to_vec(&payload).unwrap();
        let parsed: NbPubSync = serde_json::from_slice(&json).unwrap();
        assert_eq!(parsed.channels.len(), 1);
        assert_eq!(parsed.channels[0].channel_id, 42);
        assert_eq!(parsed.adopted.len(), 1);
        assert_eq!(parsed.adopted[0].channel_id, 99);
        assert_eq!(parsed.adopted[0].access_hash, 222);
    }

    #[test]
    fn nb_pub_wrapper_adopts_default_empty_when_field_missing() {
        // Wrapper without the adopted field (future-proofing / partial writes)
        let json = br#"{"channels":[{"channel_id":42,"name":"X","username":null,"access_hash":1,"is_private":false,"added_at":1,"is_member":true}]}"#;
        let parsed: NbPubSync = serde_json::from_slice(json).unwrap();
        assert!(parsed.adopted.is_empty());
        assert_eq!(parsed.channels.len(), 1);
    }

    #[test]
    fn legacy_plain_array_still_parses_as_channels() {
        // Old builds wrote a bare Vec<PublicChannel>; the sync reader's
        // fallback path parses this shape. Prove the shapes stay separable:
        // the wrapper parse must FAIL on it (so the fallback triggers).
        let json = serde_json::to_vec(&vec![sample_public_channel()]).unwrap();
        let wrapper_parse = serde_json::from_slice::<NbPubSync>(&json);
        assert!(wrapper_parse.is_err(), "wrapper must not accept legacy arrays");
        let legacy_parse = serde_json::from_slice::<Vec<crate::models::PublicChannel>>(&json);
        assert!(legacy_parse.is_ok());
        assert_eq!(legacy_parse.unwrap().len(), 1);
    }
}

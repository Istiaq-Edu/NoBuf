export interface TelegramFile {
    id: number;
    name: string;
    size: number;
    sizeStr: string;
    created_at?: string;
    type?: 'folder' | 'file';
    duration?: number;
    /**
     * The file's SOURCE peer id (folder/channel/chat). Populated by the
     * backend listing (FileMetadata.folder_id) at runtime; typed optional
     * because callers construct TelegramFile synthetically in places.
     * Load-bearing for thumbnails: message ids are unique per peer only,
     * so cache keys must use this, not the view's activeFolderId (search
     * view merges peers under one listing).
     */
    folder_id?: number | null;
    /**
     * Whether Telegram has any thumbnail variants for this message
     * (FileMetadata.thumb_available from the listing). false → the hook
     * probes tier-B's disk cache only (no Telegram round-trip) and falls
     * straight to tier-C for the ffmpeg frame.
     */
    thumb_available?: boolean;
}

export interface TelegramFolder {
    id: number;
    name: string;
    parent_id?: number;
    /** True when this folder is an adopted owned/administered channel (not a [NB]-tagged channel). Drives sidebar menu gating (Unadopt vs Delete). */
    is_adopted?: boolean;
}

export interface ScanResult {
    added: TelegramFolder[];
    updated: TelegramFolder[];
    removed: number[];
    /** All currently-valid folders found on Telegram (backend full state). */
    current?: TelegramFolder[];
}

export interface QueueItem {
    id: string;
    path: string;
    folderId: number | null;
    status: 'pending' | 'uploading' | 'success' | 'error' | 'cancelled';
    error?: string;
    progress?: number; // 0-100
    uploadedBytes?: number;
    totalBytes?: number;
    speedBytesPerSec?: number;
    url?: string; // For remote upload from URL
    phase?: 'downloading' | 'uploading'; // For remote upload dual-phase progress
    stagedTempPath?: string; // Dropped-file staging: %TEMP%\nobuf_dropped path, deleted on terminal states. NEVER persisted to the store (a restart sweeps the dir).
    displayName?: string; // Dropped-file staging: original name sent to Telegram (the temp filename carries a random <id>- prefix that must not leak)
    messageId?: number; // Telegram message created by a successful upload
}

export interface BandwidthStats {
    up_bytes: number;
    down_bytes: number;
}

export interface DownloadItem {
    id: string;
    messageId: number;
    filename: string;
    folderId: number | null;
    status: 'pending' | 'downloading' | 'success' | 'error' | 'cancelled';
    error?: string;
    progress?: number; // 0-100
    uploadedBytes?: number;
    totalBytes?: number;
    speedBytesPerSec?: number;
    cacheInfo?: string; // "From cache" or "Using cache (67%)"
    fromCachePercent?: number; // Initial progress from cached video data (e.g. 45)
}

export interface PublicChannel {
    channel_id: number;
    name: string;
    username: string | null;
    access_hash: number;
    is_private: boolean;
    added_at: number;
    is_member: boolean;
}

/** A normal chat (DM / basic group / supergroup) added to the Chats section.
 *  Field names mirror the Rust ChatInfo verbatim (snake_case). */
export interface ChatInfo {
    chat_id: number;
    peer_kind: 'user' | 'basic_group' | 'group';
    access_hash: number | null; // null for basic groups
    title: string;
    added_at: number;
    group_id: number | null;
    /** Bot DM (peer_kind 'user' + bot) — icon/subtitle (m6). */
    is_bot?: boolean;
}

/** A dialog eligible for the chat picker (already-added rows included,
 *  flagged, so the modal can render them disabled). */
export interface PickableChat {
    chat_id: number;
    peer_kind: 'user' | 'basic_group' | 'group';
    access_hash: number | null;
    title: string;
    already_added: boolean;
    kind_label: string; // 'Direct message' | 'Bot' | 'Group' | 'Supergroup'
    /** Bot DM (m6) — carried to cmd_add_chat. */
    is_bot: boolean;
}

/** Chat id → group assignment (sidebar group-chip filtering). */
export interface EnrichedChat {
    chat_id: number;
    group_id: number | null;
    group_color: string | null;
}

export interface ChannelPreview {
    title: string;
    about: string | null;
    participants_count: number;
    is_channel: boolean;
    is_private: boolean;
    already_joined: boolean;
    channel_id: number | null;
    access_hash: number | null;
    username: string | null;
}

export interface JoinedChannel {
    channel_id: number;
    name: string;
    username: string | null;
    access_hash: number;
    already_added: boolean;
    is_nb_folder: boolean;
    is_creator?: boolean;
    is_admin_post?: boolean;
}

export interface AdoptedFolder {
    channel_id: number;
    access_hash: number;
    title: string;
    adopted_at: number;
}

export interface ForwardResult {
    success: boolean;
    forwarded_count: number;
    errors: string[];
}

export type ActiveView =
    | { type: 'saved' }
    | { type: 'folder'; folderId: number }
    | { type: 'public'; channelId: number }
    | { type: 'chat'; chatId: number }
    | { type: 'vault' };

/** Drag MIME marking a dragged public channel (vault-hide source). */
export const PUBLIC_CHANNEL_DRAG_MIME = 'application/x-nobuf-public-channel';
/** Drag MIME marking a dragged chat (vault-hide source). */
export const CHAT_DRAG_MIME = 'application/x-nobuf-chat';
/** Drag MIME for chat reorder within the Chats section. */
export const CHAT_REORDER_MIME = 'application/x-nobuf-chat-reorder';

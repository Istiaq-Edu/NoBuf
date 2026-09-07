import { useState, useEffect, useCallback, useRef } from 'react';
import { AnimatePresence } from 'framer-motion';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';

import { TelegramFile, BandwidthStats } from '../types';
import { formatBytes, isMediaFile, isPdfFile, isArchiveFile, getFileCategory, ALL_FILE_CATEGORIES } from '../utils';

// Components
import { Sidebar } from './dashboard/Sidebar';
import { TopBar } from './dashboard/TopBar';
import { FileExplorer } from './dashboard/FileExplorer';
import { TransferPanel } from './dashboard/TransferPanel';
import { cancelStaging } from '../hooks/useDroppedFileUpload';
import { setPlaybackBusy } from '../hooks/useVideoCardThumb';
import { MoveToFolderModal } from './dashboard/MoveToFolderModal';
import { PreviewModal } from './dashboard/PreviewModal';
import { ArchiveViewerModal } from './dashboard/ArchiveViewerModal';
import { MediaPlayer } from './dashboard/MediaPlayer';
import { DragDropOverlay } from './dashboard/DragDropOverlay';
import { RemoteUploadModal } from './dashboard/RemoteUploadModal';
import { PdfViewer } from './dashboard/PdfViewer';
import { SettingsPage } from './dashboard/SettingsPage';
import { AboutPage } from './dashboard/AboutPage';
import { ForwardToFolderModal } from './dashboard/ForwardToFolderModal';
import { VaultPasscodeModal } from './dashboard/VaultPasscodeModal';
import { VaultView } from './dashboard/VaultView';
import { usePublicChannels, usePublicChannelFiles } from '../hooks/usePublicChannels';
import { useChatFiles } from '../hooks/useChats';
import { ActiveView, CHAT_REORDER_MIME, CHAT_DRAG_MIME, PUBLIC_CHANNEL_DRAG_MIME } from '../types';
import { useConfirm } from '../context/ConfirmContext';

// Hooks
import { useTelegramConnection } from '../hooks/useTelegramConnection';
import { useFileOperations } from '../hooks/useFileOperations';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import { useFileUpload } from '../hooks/useFileUpload';
import { removeSplitRow } from '../hooks/useSplitUpload';
import { SplitUploadModal } from './dashboard/SplitUploadModal';
import { OversizeDropChoiceModal } from './dashboard/OversizeDropChoiceModal';
import { useFileDownload } from '../hooks/useFileDownload';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts';
import { useSettings } from '../context/SettingsContext';
import { useCacheSession } from '../context/CacheSessionContext';
import { useResponsive } from '../hooks/useResponsive';
import { useVault, VaultKind } from '../context/VaultContext';
import { filterHidden } from '../context/VaultContext';

export function Dashboard({ onLogout }: { onLogout: () => void }) {
    const queryClient = useQueryClient();
    const cacheSession = useCacheSession();
    const { isMobile } = useResponsive();
    const vault = useVault();


    const {
        store, folders, chats, activeFolderId, setActiveFolderId, isConnected,
        handleLogout, handleCreateFolder, handleFolderRename, handleFolderDelete, handleFolderReorder,
        handleAddChat, handleRemoveChat, handleChatReorder, handleChatGone,
        handleAdoptChannel, handleUnadoptChannel, handleDeleteChannelPermanently
    } = useTelegramConnection(onLogout);

    const [activeView, setActiveView] = useState<ActiveView>({ type: 'saved' });

    // F9: unadopt/delete-permanently wrappers — when the ACTIVE folder is
    // removed, activeView must leave 'folder' too, or Dashboard's sync effect
    // snaps activeFolderId back to the removed id (functional ghost view:
    // listing + uploads keep working against a "removed" channel).
    const handleUnadopt = useCallback((folderId: number, folderName: string) => {
        setActiveView(prev => (prev.type === 'folder' && prev.folderId === folderId)
            ? { type: 'saved' }
            : prev);
        handleUnadoptChannel(folderId, folderName);
    }, [handleUnadoptChannel, setActiveView]);
    const handleDeleteChannelPerm = useCallback((folderId: number, accessHash: number, folderName: string) => {
        setActiveView(prev => (prev.type === 'folder' && prev.folderId === folderId)
            ? { type: 'saved' }
            : prev);
        handleDeleteChannelPermanently(folderId, accessHash, folderName);
    }, [handleDeleteChannelPermanently, setActiveView]);

        // ---- View history (Back button) ------------------------------------
        // Every navigation through navigateTo pushes onto the stack; goBack
        // pops. Direct setActiveView calls (restore-gate resets, D3/D14 jumps)
        // intentionally bypass history — they're corrections, not navigation.
        const pastViewsRef = useRef<ActiveView[]>([]);
        const activeViewRef = useRef<ActiveView>(activeView);
        useEffect(() => { activeViewRef.current = activeView; }, [activeView]);
        const vaultRef = useRef(vault);

        useEffect(() => { vaultRef.current = vault; }, [vault]);
        const [canGoBack, setCanGoBack] = useState(false);
        const navigateToRef = useRef<(v: ActiveView) => void>(() => {});
        const navigateTo = useCallback((next: ActiveView) => {
            const prev = activeViewRef.current;
            const changed = prev.type !== next.type
                || (next.type === 'folder' && prev.type === 'folder' && prev.folderId !== next.folderId)
                || (next.type === 'public' && prev.type === 'public' && prev.channelId !== next.channelId)
                || (next.type === 'chat' && prev.type === 'chat' && prev.chatId !== next.chatId);
            if (changed) {
                pastViewsRef.current = [...pastViewsRef.current, prev].slice(-50);
                setCanGoBack(true);
            }
            setActiveView(next);
        }, []);
    const goBack = useCallback(() => {
            // Pop until we find a target that is still allowed. Vault-hidden
            // items are skipped (Finding D): Back must never land on a view
            // the rest of the feature works to conceal.
            let past = pastViewsRef.current;
            while (past.length > 0) {
                const candidate = past[past.length - 1];
                const concealed =
                    (candidate.type === 'folder' && vaultRef.current.hiddenFolderIds.has(candidate.folderId)) ||
                    (candidate.type === 'public' && vaultRef.current.hiddenPublicIds.has(candidate.channelId)) ||
                    (candidate.type === 'chat' && vaultRef.current.hiddenChatIds.has(candidate.chatId));
                // F-A06: also skip dead entities — Back must not re-enter a
                // removed chat (the chatGone dedup ref would block recovery).
                const l = listsLoadedRef.current;
                const dead =
                    (candidate.type === 'folder' && l.folders && !foldersRef.current.some(f => f.id === candidate.folderId)) ||
                    (candidate.type === 'public' && l.publicChannels && !publicChannelsRef.current.some(c => c.channel_id === candidate.channelId)) ||
                    (candidate.type === 'chat' && l.chats && !chatsRef.current.some(c => c.chat_id === candidate.chatId));
                past = past.slice(0, -1);
                if (!concealed && !dead) {
                    pastViewsRef.current = past;
                    setCanGoBack(past.length > 0);
                    if (candidate.type === 'folder') setActiveFolderId(candidate.folderId);
                    else if (candidate.type === 'chat') setActiveFolderId(candidate.chatId);
                    else if (candidate.type !== 'public') setActiveFolderId(null);
                    setActiveView(candidate);
                    return;
                }
            }
            // Everything on the stack was concealed: clear it and go home.
            pastViewsRef.current = [];
            setCanGoBack(false);
            setActiveFolderId(null);
            setActiveView({ type: 'saved' });
        }, [setActiveFolderId]);
        // Ref mirror so the hotkey's stable callback can navigate without
        // re-binding the window listener on every render.
        useEffect(() => { navigateToRef.current = navigateTo; }, [navigateTo]);
        const { publicChannels, removeChannel } = usePublicChannels();

        // F-A06: live entity lists for goBack's dead-view skip (declared after
        // all three lists exist — folders/chats come from props/context above).
        const foldersRef = useRef(folders);
        const publicChannelsRef = useRef(publicChannels);
        const chatsRef = useRef(chats);
        // B4: track load-completion separately — an empty array mid-hydration
        // must not read as "entity is dead" in goBack's skip logic.
        const listsLoadedRef = useRef({ folders: false, publicChannels: false, chats: false });
        useEffect(() => { foldersRef.current = folders; listsLoadedRef.current.folders = true; }, [folders]);
        useEffect(() => { publicChannelsRef.current = publicChannels; listsLoadedRef.current.publicChannels = true; }, [publicChannels]);
        useEffect(() => { chatsRef.current = chats; listsLoadedRef.current.chats = true; }, [chats]);
        const [showForwardModal, setShowForwardModal] = useState(false);
        const { confirm } = useConfirm();

        // ---- Vault filtering (spec §4.2, load-bearing) --------------------
        // ONE memo derives the visible lists; these flow to ALL consumers
        // (Sidebar, pickers). Raw arrays are used ONLY by persistence paths
        // (reorder/sync payloads) — filtering at any writer would silently
        // delete vaulted folders from the store.
        const visibleFolders = vault.ready
            ? filterHidden(folders, f => f.id, vault.hiddenFolderIds)
            : folders; // vault state unresolved: render nothing-hidden yet (locked-assumed, no leak — hidden ids unknown while locked)
        const visiblePublicChannels = vault.ready
            ? filterHidden(publicChannels, c => c.channel_id, vault.hiddenPublicIds)
            : publicChannels;
        const visibleChats = vault.ready
            ? filterHidden(chats, c => c.chat_id, vault.hiddenChatIds)
            : chats;

        // Hide helper for Phase 3 entry points (context menu / drop).
        // D14: hiding the currently-viewing channel jumps to Saved Messages,
        // clears selection, and closes modals showing its files.
        const handleHideInVault = useCallback(async (kind: VaultKind, id: number) => {
            const viewingIt =
                (activeView.type === 'folder' && kind === 'folder' && activeView.folderId === id) ||
                (activeView.type === 'public' && kind === 'public_channel' && activeView.channelId === id) ||
                (activeView.type === 'chat' && kind === 'chat' && activeView.chatId === id);
            try {
                await vault.hide(kind, id);
                toast.success('Hidden in Vault');
            } catch (e) {
                if (String(e).includes('passcode_required')) {
                    // D16: no passcode yet — open the create dialog and queue
                    // this hide (subsequent rapid first-hides accumulate).
                    pendingHideRef.current = [...pendingHideRef.current, { kind, id }];
                    setShowCreatePasscode(true);
                    return;
                }
                toast.error('Failed to hide in Vault');
                return;
            }
            if (viewingIt) {
                setActiveView({ type: 'saved' });
                setSelectedIds([]);
                setPreviewFile(null);
                toast.message(kind === 'chat'
                    ? 'Moved to Saved Messages — chat is now in the Vault'
                    : 'Moved to Saved Messages — channel is now in the Vault');
            }
        }, [activeView, vault]);

        // First-hide gating (D16): passcode creation must complete before the
        // items hide. Pending hides accumulate in order (two rapid first-hides
        // both land) and are applied once the dialog succeeds.
        const [showCreatePasscode, setShowCreatePasscode] = useState(false);
        const pendingHideRef = useRef<{ kind: VaultKind; id: number }[]>([]);
        const applyPendingHides = useCallback(async (pending: { kind: VaultKind; id: number }[]) => {
            for (const p of pending) {
                try {
                    await vault.hide(p.kind, p.id);
                    toast.success('Hidden in Vault');
                } catch {
                    toast.error('Failed to hide in Vault');
                }
            }
        }, [vault]);
        const completePendingHide = useCallback(async (passcode: string) => {
            const ok = await vault.setPasscode(passcode);
            if (!ok) return false;
            const pending = pendingHideRef.current;
            pendingHideRef.current = [];
            setShowCreatePasscode(false);
            await applyPendingHides(pending);
            return true;
        }, [vault, applyPendingHides]);
        const cancelPendingHide = useCallback(() => {
            pendingHideRef.current = [];
            setShowCreatePasscode(false);
        }, []);

        // ---- Session-boundary re-sync --------------------------------------
        // VaultProvider sits ABOVE the auth switch and never remounts across
        // logout->login. After forceLogout wipes + re-locks server-side, a
        // stale context would show account A's unlock state/IDs to account B.
        // Backend owns truth: re-read on every Dashboard mount (= every login).
        useEffect(() => {
            vault.refresh().catch(() => { /* unreachable backend: stay locked-assumed */ });
        }, [vault.refresh]);

        // ---- Startup restore gating (spec §4.3) ----------------------------
        // The store restores a persisted activeFolderId before vault state
        // resolves; if that selection references a vaulted item we must NOT
        // land on it. Today an unstable-identity effect masks this by accident
        // (Dashboard.tsx sync-effect); this gate makes it a guarantee.
        const restoredIdRef = useRef<number | null>(null);
        useEffect(() => {
            if (!vault.ready) {
                if (activeFolderId !== null && restoredIdRef.current === null) {
                    restoredIdRef.current = activeFolderId;
                }
                return;
            }
            const restored = restoredIdRef.current;
            restoredIdRef.current = null;
            if (restored === null) return;
            if (vault.hiddenFolderIds.has(restored) || vault.hiddenPublicIds.has(restored) || vault.hiddenChatIds.has(restored)) {
                setActiveView({ type: 'saved' });
                store?.delete('activeFolderId').then(() => store?.save()).catch(() => {});
            }
        }, [vault.ready, vault.hiddenFolderIds, vault.hiddenPublicIds, activeFolderId, store]);

        // V2-02 boot-restore guard: activeView starts 'saved' while a persisted
        // activeFolderId (= chatId under mirroring) restores from the store and
        // the sync effect never re-runs — without this, a restart-in-chat lands
        // in a ghost 'Folder'-titled view with an unpaginated listing. Once the
        // chats list loads: restore the chat view properly, or null an unknown id.
        const bootRestoredRef = useRef(false);
        useEffect(() => {
            // F-A02: wait for vault state — the restore gate's !vault.ready
            // capture window usually loses the mount race (vault is one invoke;
            // initStore restores the id after Store.load + several gets), so
            // THIS guard is the last line of defense. Never restore into a
            // hidden chat; never decide before vault state exists.
            if (bootRestoredRef.current || !store || !isConnected) return;
            if (!vault.ready) return;
            if (activeView.type !== 'saved' || activeFolderId === null) return;
            // Only act when the persisted id matches NO folder (i.e. it might
            // be a chat id) — folder ids restore through their own path.
            if (folders.some(f => f.id === activeFolderId)) return;
            if (publicChannels.some(c => c.channel_id === activeFolderId)) return;
            if (vault.hiddenFolderIds.has(activeFolderId) || vault.hiddenChatIds.has(activeFolderId)) {
                bootRestoredRef.current = true;
                setActiveView({ type: 'saved' });
                store.delete('activeFolderId').then(() => store.save()).catch(() => {});
                return;
            }
            if (chats.some(c => c.chat_id === activeFolderId)) {
                bootRestoredRef.current = true;
                navigateTo({ type: 'chat', chatId: activeFolderId });
            }
            // Unknown ids (dead chat, hand-edited store): the sync effect's
            // 'saved' arm nulls them on first pass (handleSetActiveFolderId is
            // unmemoized → the effect re-runs every render).
        }, [store, isConnected, vault.ready, vault.hiddenFolderIds, vault.hiddenChatIds, activeView, activeFolderId, folders, publicChannels, chats, navigateTo, setActiveView]);

        // Ctrl+Shift+V — open Vault (D11). preventDefault: WebView2 reserves
        // this combo for paste-plain-text. Bound outside the input-guard path
        // so it works while typing (e.g. from the lock screen passcode field).
        const handleVaultHotkey = useCallback((e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'v' || e.key === 'V')) {
                e.preventDefault();
                e.stopPropagation();
                if (activeViewRef.current.type !== 'vault') {
                    navigateToRef.current({ type: 'vault' });
                }
            }
        }, []);

        useEffect(() => {
            window.addEventListener('keydown', handleVaultHotkey, true);
            return () => window.removeEventListener('keydown', handleVaultHotkey, true);
        }, [handleVaultHotkey]);

        // ---- D3 edge case: hiding the vault entry while viewing it ----------
        useEffect(() => {
            if (vault.ready && vault.entryVisible === false && activeView.type === 'vault') {
                setActiveView({ type: 'saved' });
            }
        }, [vault.ready, vault.entryVisible, activeView.type]);

        // Wrapper: updates both activeView and activeFolderId atomically.
        // Sidebar calls this instead of raw setActiveFolderId so that clicking
        // a private folder switches activeView away from 'public' — otherwise
        // the useEffect below would immediately reset activeFolderId back.
        const handleSelectFolder = useCallback((id: number | null) => {
            if (id === null) {
                navigateTo({ type: 'saved' });
            } else {
                navigateTo({ type: 'folder', folderId: id });
            }
            setActiveFolderId(id);
        }, [setActiveFolderId, navigateTo]);

        // Sync activeFolderId with activeView for backward compat
            useEffect(() => {
            if (activeView.type === 'saved') {
                setActiveFolderId(null);
            } else if (activeView.type === 'folder') {
                setActiveFolderId(activeView.folderId);
            } else if (activeView.type === 'public') {
                setActiveFolderId(activeView.channelId);
            } else if (activeView.type === 'chat') {
                // THE core change (plan §2.1): mirror chatId into the
                // activeFolderId seam so streaming/preview/downloads/deletes/
                // moves/drop-uploads all work through existing code.
                setActiveFolderId(activeView.chatId);
            }
        }, [activeView, setActiveFolderId]);


    const { settings, updateSetting } = useSettings();
    const viewMode = settings.viewMode;
    const setViewMode = (mode: 'grid' | 'list') => updateSetting('viewMode', mode);

    const [previewFile, setPreviewFile] = useState<TelegramFile | null>(null);
    const [selectedIds, setSelectedIds] = useState<number[]>([]);
    const [showMoveModal, setShowMoveModal] = useState(false);
    const [showSettings, setShowSettings] = useState(false);
    const [showAbout, setShowAbout] = useState(false);
    const [showRemoteUpload, setShowRemoteUpload] = useState(false);
    const [showTransferPanel, setShowTransferPanel] = useState(false);
    const [splitDeleteDecision, setSplitDeleteDecision] = useState<{ jobId: string; name: string } | null>(null);
    const [searchTerm, setSearchTerm] = useState("");
    const [searchResults, setSearchResults] = useState<TelegramFile[]>([]);
    const [isSearching, setIsSearching] = useState(false);
    const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
        try { return localStorage.getItem('sidebar-collapsed') === 'true'; }
        catch { return false; }
    });
    // Auto-collapse sidebar on mobile
    const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
    const toggleSidebar = useCallback(() => {
        setSidebarCollapsed(prev => {
            const next = !prev;
            try { localStorage.setItem('sidebar-collapsed', String(next)); }
            catch { /* ignore */ }
            return next;
        });
    }, []);
    const [internalDragFileId, _setInternalDragFileId] = useState<number | null>(null);
    const internalDragRef = useRef<number | null>(null);

    const setInternalDragFileId = (id: number | null) => {
        internalDragRef.current = id;
        _setInternalDragFileId(id);
    };
    const [playingFile, setPlayingFile] = useState<TelegramFile | null>(null);
    // Chain mode: the split-parts group being played (null = single file).
    // Virtual-timeline time where playback should start (clicked part K → Σ
    // durations of parts 1..K-1). Consumed by MediaPlayer on mount.
    const [pdfFile, setPdfFile] = useState<TelegramFile | null>(null);
    const [archiveFile, setArchiveFile] = useState<TelegramFile | null>(null);
    const [previewContextFiles, setPreviewContextFiles] = useState<TelegramFile[]>([]);
    const [previewContextIndex, setPreviewContextIndex] = useState(-1);

    const isPublicView = activeView.type === 'public';
    const isChatView = activeView.type === 'chat';
    const isReadOnly = isPublicView; // chat views are full-drive (D1) — NOT read-only
    const { files: pubChannelFiles, isLoading: pubFilesLoading, hasMore: pubHasMore, lastOffsetId: pubLastOffsetId, notAMember: pubNotAMember, loadMore } = usePublicChannelFiles(
        isPublicView ? activeView.channelId : null
    );
    const { files: chatFiles, isLoading: chatFilesLoading, hasMore: chatHasMore, lastOffsetId: chatLastOffsetId, chatGone, loadMore: loadMoreChat } = useChatFiles(
        isChatView ? activeView.chatId : null
    );
        // D13: dead-chat auto-remove. useChatFiles exposes the chatGone flag;
        // hooks can't navigate — this effect performs remove + toast + jump.
        const chatGoneHandledRef = useRef<number | null>(null);
        useEffect(() => {
            if (!chatGone || activeView.type !== 'chat') return;
            const deadId = activeView.chatId;
            // F-A06/MINOR-5: a re-added chat dying again must re-fire — reset
            // the dedup ref when the chat is no longer in the list (removed).
            if (chatGoneHandledRef.current === deadId && !chats.some(c => c.chat_id === deadId)) {
                chatGoneHandledRef.current = null;
            }
            if (chatGoneHandledRef.current === deadId) return;
            chatGoneHandledRef.current = deadId;
            const title = chats.find(c => c.chat_id === deadId)?.title || '';
            void handleChatGone(deadId, title);
            navigateTo({ type: 'saved' });
        }, [chatGone, activeView, chats, handleChatGone, navigateTo]);


    // --- External file drag-drop (upload) ---
    // WebView2 routes native OS file drops through the DOCUMENT (capture phase), not
    // React's synthetic onDrop — so we register document-level listeners in an effect
    // below. dropCtxRef mirrors the latest values so that once-registered listener never
    // reads stale closures.
    const FILE_ID_MIME = 'application/x-telegram-file-id';
    const FOLDER_REORDER_MIME = 'application/x-nobuf-folder-reorder';
    const [externalDragActive, setExternalDragActive] = useState(false);
    const [uploadLimitBytes, setUploadLimitBytes] = useState(2_000_000_000);
    // Re-fetch the Premium-aware limit whenever the Telegram connection (re)establishes,
    // so a mid-session account change isn't stuck with the stale mount-time value.
    // ALSO poll until the first successful load: at mount the client often isn't
    // signed in yet, the one-shot fetch fails silently, and the default 2GB sticks —
    // which would route an oversize drop into the regular uploader instead of split.
    useEffect(() => {
        let cancelled = false;
        const load = () => invoke<number>('cmd_upload_limit')
            .then(v => { if (!cancelled) setUploadLimitBytes(v); return true; })
            .catch(() => false);
        if (!isConnected) return;
        load().then(ok => {
            if (ok || cancelled) return;
            const t = setInterval(() => { load().then(ok2 => { if (ok2) clearInterval(t); }); }, 3000);
            return () => clearInterval(t);
        });
        return () => { cancelled = true; };
    }, [isConnected]);
    // Public channels are read-only; only saved/folder views accept uploads.
    const canUploadHere = !isReadOnly && activeView.type !== 'vault'; // m3: vault view must not stage to the mirrored chat/folder id
    // Staging-in-progress rows (dropped files being copied to %TEMP% before they
    // enter the upload queue). Keyed by name; cleared when its batch finishes.
    const [stagingItems, setStagingItems] = useState<{ name: string; pct: number }[]>([]);
    // Names the user cancelled: their in-flight chunk's progress callback must not
    // resurrect the row after removal (that forced a second cancel click).
    const cancelledStagingRef = useRef<Set<string>>(new Set());
    const dropCtxRef = useRef<{ canUploadHere: boolean; limit: number; connected: boolean; stage: ((f: File[], l: number, hasFolder: boolean, onStagingProgress?: (fileName: string, pct: number) => void) => Promise<void>) | null }>({ canUploadHere: true, limit: 2_000_000_000, connected: false, stage: null });
    // Last dragover/drop timestamp for external drags. WebView2 fires NO event when a
    // drag is cancelled mid-window (Esc key): dragleave carries in-window coordinates
    // and dragend only fires on the (external) source. The watchdog below uses this to
    // dismiss the overlay when drags silently die.
    const lastExternalDragActivityRef = useRef(0);


    const { data: nbFiles = [], isLoading: nbFilesLoading, error } = useQuery({
        queryKey: ['files', activeFolderId],
        queryFn: () => invoke<any[]>('cmd_get_files', { folderId: activeFolderId }).then(res => res.map(f => ({
            ...f,
            sizeStr: formatBytes(f.size),
            type: f.icon_type || (f.name.endsWith('/') ? 'folder' : 'file')
        }))),
        enabled: !!store && !isPublicView && !isChatView && vault.ready,
    });

    // documents-changed (parts-first plan §A): the backend emits this after
    // EVERY successful send_message across all three upload pipelines (picker,
    // remote-URL, browser-drop). Debounced 300 ms because cmd_get_files
    // re-paginates the whole peer per fetch and split parts land in bursts.
    useEffect(() => {
        let disposed = false;
        let timer: number | undefined;
        const unlistenFns: Array<() => void> = [];
        (async () => {
            try {
                const { listen } = await import('@tauri-apps/api/event');
                const unlisten = await listen<{ folder_id?: number | null }>('documents-changed', (evt) => {
                    if (disposed) return;
                    window.clearTimeout(timer);
                    timer = window.setTimeout(() => {
                        if (disposed) return;
                        queryClient.invalidateQueries({ queryKey: ['files'] });
                        // Chat uploads carry folder_id = chat id (mirrored-id
                        // design): invalidate the chat listing too. The whole
                        // ['chats'] list is in memory — a payload id that
                        // matches a known chat refreshes its files.
                        const payloadId = evt.payload?.folder_id;
                        if (payloadId !== null && payloadId !== undefined && chats.some(c => c.chat_id === payloadId)) {
                            queryClient.invalidateQueries({ queryKey: ['chatFiles'] });
                        }
                    }, 300);
                });
                unlistenFns.push(unlisten);
            } catch (e) {
                console.warn('[documents-changed] listener attach failed', e);
            }
        })();
        return () => {
            disposed = true;
            window.clearTimeout(timer);
            for (const fn of unlistenFns) { try { fn(); } catch { /* already gone */ } }
        };
    }, [queryClient, chats]);

    const allFiles = isPublicView ? pubChannelFiles : isChatView ? chatFiles : nbFiles;
    const isLoading = isPublicView ? pubFilesLoading : isChatView ? chatFilesLoading : nbFilesLoading;

    const displayedFiles = (() => {
        // 1. Apply search filter
        const searchFiltered = searchTerm.length > 2
            ? searchResults
            : allFiles.filter((f: TelegramFile) => f.name.toLowerCase().includes(searchTerm.toLowerCase()));

        // 2. Apply category filter (folders always pass through)
        const activeFilter = settings.fileFilter;
        if (activeFilter.length === 0 || activeFilter.length === ALL_FILE_CATEGORIES.length) {
            return searchFiltered; // no filter or all selected = show everything
        }
        return searchFiltered.filter((f: TelegramFile) => {
            if (f.type === 'folder') return true; // folders always visible
            return activeFilter.includes(getFileCategory(f.name));
        });
    })();

    const { data: bandwidth } = useQuery({
        queryKey: ['bandwidth'],
        queryFn: () => invoke<BandwidthStats>('cmd_get_bandwidth'),
        refetchInterval: 5000,
        enabled: !!store
    });


    const {
        handleDelete, handleBulkDelete, handleBulkDownload,
        handleBulkMove, handleGlobalSearch

    } = useFileOperations(activeFolderId, selectedIds, setSelectedIds, displayedFiles);

    const { uploadQueue, setUploadQueue, handleManualUpload, processPickedPaths, handleFolderUpload, handleRemoteUpload, stageAndQueue, cancelAll: cancelUploads, cancelItem: cancelUploadItem, retryItem: retryUploadItem, removeItem: removeUploadItem, deleteItem: deleteUploadItem, isDragging , splitJobRows, splitFlow } = useFileUpload(activeFolderId, store,
        // Decision-first: an oversize DROPPED video asks before any temp copy.
        // "Pick instead" aborts staging and opens the native picker — selecting
        // the same file there runs the zero-copy split flow.
        (file, proceed) => {
            const stageDropCap = 4_294_967_295; // Telegram hard ceiling (backend MAX_DROP_BYTES)
            if (file.size > stageDropCap) {
                toast.error(`"${file.name}" is larger than the 4 GB maximum — upload it with the Upload button instead.`);
                return;
            }
            // If a decision dialog is already open, reject this candidate
            // loudly instead of silently replacing (and losing) the pending one.
            if (oversizeChoiceRef.current) {
                toast.error(`Another large video ("${oversizeChoiceRef.current.file.name}") is awaiting your choice — decide on it first, then drop "${file.name}" again.`);
                return;
            }
            setOversizeChoice({ file, proceed });
        }
    );
    const [oversizeChoice, setOversizeChoice] = useState<{ file: File; proceed: () => void } | null>(null);
    // Mirror for use inside the useFileUpload drop callback (stable identity
    // across renders — state would read stale inside the callback closure).
    const oversizeChoiceRef = useRef<{ file: File; proceed: () => void } | null>(null);
    oversizeChoiceRef.current = oversizeChoice;

    const handleOversizePickInstead = useCallback(async () => {
        if (!oversizeChoice) return;
        setOversizeChoice(null);
        try {
            const selected = await openFileDialog({ multiple: false, directory: false });
            if (selected) {
                const p = Array.isArray(selected) ? selected[0] : selected;
                await processPickedPaths([p]);
            } else {
                toast.info('No file picked — nothing uploaded.');
            }
        } catch (e) {
            toast.error(`Picker failed: ${e}`);
        }
    }, [oversizeChoice]);

    // While an oversize drop is being staged or split-processed, surface the
    // Transfers panel so the user sees the copy/prepare progress. Closes are
    // left to the user — no forced-hide.
    useEffect(() => {
        if (splitFlow.phase !== 'idle') setShowTransferPanel(true);
    }, [splitFlow.phase]);

    // DEV-ONLY: QA seam for the split-upload flow (dead-code-eliminated in
    // release builds). Lets tests bypass the native file picker while still
    // exercising prepare -> modal -> confirm -> orchestrator end-to-end.
    useEffect(() => {
        if (import.meta.env.DEV) {
            (window as any).__NOBUF_SPLIT_DEV__ = {
                prepare: (path: string, folderId: number | null) => splitFlow.prepare(path, folderId),
                listJobs: () => invoke('cmd_list_split_jobs'),
                resumeJob: (id: string) => invoke('cmd_resume_split_job', { id }),
                cancelJob: (id: string) => invoke('cmd_cancel_split_job', { id }),
                discardJob: (id: string, deleteParts = false) => invoke('cmd_discard_split_job', { id, deleteParts }),
            };
        }
    }, [splitFlow]);
    const { downloadQueue, queueDownload, queueDownloadWithSavePath, clearFinished: clearDownloads, cancelAll: cancelDownloads, cancelItem: cancelDownloadItem, retryItem: retryDownloadItem } = useFileDownload(store);

    // Video-thumb playback gate (video_thumb spec §2.5): one module-level
    // signal — no prop drilling, zero card re-renders. Busy = a video is
    // open in the player OR downloads are in flight; the thumb pool then
    // cancels in-flight tier-C fetches and pauses dispatch until idle.
    useEffect(() => {
        const downloadsBusy = downloadQueue.some(
            (i) => i.status === 'pending' || i.status === 'downloading',
        );
        setPlaybackBusy(playingFile !== null || downloadsBusy);
    }, [playingFile, downloadQueue]);

    // Sync active download progress to cacheSession badge so the percentage stays accurate
    useEffect(() => {
        for (const item of downloadQueue) {
            if ((item.status === 'downloading' || item.status === 'pending') && item.progress !== undefined) {
                const cached = cacheSession.getCacheInfo(item.messageId);
                if (cached && item.progress > cached.percentage) {
                    cacheSession.updateCachePercent(item.messageId, item.progress);
                }
            }
            // Remove cache badge only on cancel/error — cache data is deleted in these cases.
            // On success (100%), keep the badge — the disk cache data is still there.
            if (item.status === 'cancelled' || item.status === 'error') {
                const cached = cacheSession.getCacheInfo(item.messageId);
                if (cached) {
                    cacheSession.removeCache(item.messageId);
                }
            }
        }
    }, [downloadQueue, cacheSession]);

    // Handle "Continue Download" from VideoCacheDialog — queues download in panel with cache percentage
    const handleContinueToDownload = useCallback(async (messageId: number, filename: string, folderId: number | null, savePath: string, fromCachePercent: number) => {
        // console.log(`[CACHE-DOWNLOAD] Queuing download from ${fromCachePercent}% for msg=${messageId}`);
        queueDownloadWithSavePath(messageId, filename, folderId, savePath, fromCachePercent);
    }, [queueDownloadWithSavePath]);


    const handleSelectAll = useCallback(() => {
        setSelectedIds(displayedFiles.map(f => f.id));
    }, [displayedFiles]);

    // Auto-open transfer panel only when NEW items are added to queue
    const prevQueueLenRef = useRef({ u: uploadQueue.length, d: downloadQueue.length });
    useEffect(() => {
        const prevU = prevQueueLenRef.current.u;
        const prevD = prevQueueLenRef.current.d;
        prevQueueLenRef.current = { u: uploadQueue.length, d: downloadQueue.length };
        if (uploadQueue.length > prevU || downloadQueue.length > prevD) {
            setShowTransferPanel(true);
        }
    }, [uploadQueue.length, downloadQueue.length]);

    const handleKeyboardDelete = useCallback(() => {
        if (selectedIds.length > 0) {
            handleBulkDelete();
        }
    }, [selectedIds, handleBulkDelete]);

    const handleEscape = useCallback(() => {
        setSelectedIds([]);
        setSearchTerm("");
        setPreviewFile(null);
        setPlayingFile(null);
        setPdfFile(null);
    }, []);

    const handleFocusSearch = useCallback(() => {
        const searchInput = document.querySelector('input[placeholder="Search files..."]') as HTMLInputElement;
        if (searchInput) {
            searchInput.focus();
            searchInput.select();
        }
    }, []);

    const handleEnter = useCallback(() => {
        if (selectedIds.length === 1) {
            const selected = displayedFiles.find(f => f.id === selectedIds[0]);
            if (selected) {
                if (selected.type === 'folder') {
                    setActiveFolderId(selected.id);
                } else {
                    handlePreview(selected, displayedFiles);
                }
            }
        }
    }, [selectedIds, displayedFiles, setActiveFolderId]);

    useKeyboardShortcuts({
        onSelectAll: handleSelectAll,
        onDelete: handleKeyboardDelete,
        onEscape: handleEscape,
        onSearch: handleFocusSearch,
        onEnter: handleEnter,
        enabled: !previewFile && !playingFile && !pdfFile && !showMoveModal // Disable when modals are open
    });

    // [ key toggles sidebar
    useEffect(() => {
        const handler = (e: KeyboardEvent) => {
            const target = e.target as HTMLElement;
            if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return;
            if (e.key === '[') {
                e.preventDefault();
                toggleSidebar();
            }
        };
        window.addEventListener('keydown', handler);
        return () => window.removeEventListener('keydown', handler);
    }, [toggleSidebar]);


    useEffect(() => {
        setSelectedIds([]);
        setShowMoveModal(false);
        setSearchTerm("");
        setSearchResults([]);
        setPreviewFile(null);
        setPlayingFile(null);
        setPdfFile(null);
        setPreviewContextFiles([]);
        setPreviewContextIndex(-1);
        setMobileSidebarOpen(false);
        }, [activeFolderId]);


    useEffect(() => {
        if (searchTerm.length <= 2) {
            setSearchResults([]);
            return;
        }

        const timer = setTimeout(async () => {
            setIsSearching(true);
            const results = await handleGlobalSearch(searchTerm);
            setSearchResults(results);
            setIsSearching(false);
        }, 500);

        return () => clearTimeout(timer);
    }, [searchTerm]);




    const handleFileClick = (e: React.MouseEvent, id: number) => {
        e.stopPropagation();
        if (e.metaKey || e.ctrlKey) {
            // Ctrl/Cmd+click: toggle multi-select
            setSelectedIds(ids => ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id]);
        } else {
            const file = displayedFiles.find(f => f.id === id);
            if (file) {
                setSelectedIds([id]);
                if (file.type === 'folder') {
                    setActiveFolderId(file.id);
                } else {
                    handlePreview(file, displayedFiles);
                }
            }
        }
    }

    const handleToggleSelection = useCallback((id: number) => {
        setSelectedIds(ids => ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id]);
    }, []);

    const handlePreview = (file: TelegramFile, orderedFiles?: TelegramFile[]) => {
        const contextFiles = (orderedFiles || displayedFiles).filter((f) => f.type !== 'folder');
        const contextIndex = contextFiles.findIndex((f) => f.id === file.id);

        setPreviewContextFiles(contextFiles);
        setPreviewContextIndex(contextIndex);

        const isMedia = isMediaFile(file.name);
        const isPdf = isPdfFile(file.name);
        const isArchive = isArchiveFile(file.name);

        // Parts-first (plan §B): every document — including split parts —
        // plays SOLO from its own 0:00. Chain interception removed per Q12.
        if (isMedia) {
            setPlayingFile(file);
            setPreviewFile(null);
            setPdfFile(null);
            setArchiveFile(null);
        } else if (isPdf) {
            setPdfFile(file);
            setPreviewFile(null);
            setPlayingFile(null);
            setArchiveFile(null);
        } else if (isArchive) {
            setArchiveFile(file);
            setPreviewFile(null);
            setPlayingFile(null);
            setPdfFile(null);
        } else {
            setPreviewFile(file);
            setPlayingFile(null);
            setPdfFile(null);
            setArchiveFile(null);
        }
    };

    const navigatePreview = useCallback((step: 1 | -1) => {
        if (previewContextFiles.length === 0) return;

        const currentFileId = previewFile?.id ?? playingFile?.id ?? pdfFile?.id;
        if (!currentFileId) return;

        const currentIndex = previewContextFiles.findIndex((f) => f.id === currentFileId);
        if (currentIndex === -1) return;

        const nextIndex = (currentIndex + step + previewContextFiles.length) % previewContextFiles.length;
        const nextFile = previewContextFiles[nextIndex];
        if (!nextFile) return;

        setPreviewContextIndex(nextIndex);

        const isMedia = isMediaFile(nextFile.name);
        const isPdf = isPdfFile(nextFile.name);

        if (isMedia) {
            setPlayingFile(nextFile);
            setPreviewFile(null);
            setPdfFile(null);
        } else if (isPdf) {
            setPdfFile(nextFile);
            setPreviewFile(null);
            setPlayingFile(null);
        } else {
            setPreviewFile(nextFile);
            setPlayingFile(null);
            setPdfFile(null);
        }
    }, [previewContextFiles, previewFile, playingFile, pdfFile]);

    const handleNextPreview = useCallback(() => {
        navigatePreview(1);
    }, [navigatePreview]);

    const handlePrevPreview = useCallback(() => {
        navigatePreview(-1);
    }, [navigatePreview]);

    const previewNeighborFiles = useCallback(() => {
        if (previewContextFiles.length === 0) {
            return { nextFile: null as TelegramFile | null, prevFile: null as TelegramFile | null };
        }

        const currentFileId = previewFile?.id ?? playingFile?.id ?? pdfFile?.id;
        if (!currentFileId) {
            return { nextFile: null as TelegramFile | null, prevFile: null as TelegramFile | null };
        }

        const currentIdx = previewContextFiles.findIndex((f) => f.id === currentFileId);
        if (currentIdx === -1) {
            return { nextFile: null as TelegramFile | null, prevFile: null as TelegramFile | null };
        }

        const nextIdx = (currentIdx + 1) % previewContextFiles.length;
        const prevIdx = (currentIdx - 1 + previewContextFiles.length) % previewContextFiles.length;

        return {
            nextFile: previewContextFiles[nextIdx] || null,
            prevFile: previewContextFiles[prevIdx] || null,
        };
    }, [previewContextFiles, previewFile, playingFile, pdfFile]);

    const handleDropOnFolder = async (e: React.DragEvent, targetFolderId: number | null) => {
        e.preventDefault();
        e.stopPropagation();

        const dataTransferFileId = e.dataTransfer.getData("application/x-telegram-file-id");

        if (activeFolderId === targetFolderId) return;

        const fileId = internalDragRef.current || (dataTransferFileId ? parseInt(dataTransferFileId) : null);

        if (fileId) {
            try {
                const idsToMove = selectedIds.includes(fileId) ? selectedIds : [fileId];

                await invoke('cmd_move_files', {
                    messageIds: idsToMove,
                    sourceFolderId: activeFolderId,
                    targetFolderId: targetFolderId
                });

                queryClient.invalidateQueries({ queryKey: ['files', activeFolderId] });

                if (selectedIds.includes(fileId)) setSelectedIds([]);

                toast.success(`Moved ${idsToMove.length} file(s).`);

                setInternalDragFileId(null);
            } catch (e) {
                toast.error(`Failed to move file(s): ${e}`);
            }
        }
    }

    // Internal file drag dropped on a ChatItem → move into that chat (D17).
    // cmd_move_files is kind-agnostic; targetFolderId = chatId (mirrored ids).
    const handleFileDropOnChat = async (chatId: number, e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        const dataTransferFileId = e.dataTransfer.getData("application/x-telegram-file-id");
        const fileId = internalDragRef.current || (dataTransferFileId ? parseInt(dataTransferFileId) : null);
        if (!fileId || activeFolderId === chatId) return;
        try {
            const idsToMove = selectedIds.includes(fileId) ? selectedIds : [fileId];
            await invoke('cmd_move_files', {
                messageIds: idsToMove,
                sourceFolderId: activeFolderId,
                targetFolderId: chatId,
            });
            queryClient.invalidateQueries({ queryKey: ['files', activeFolderId] });
            queryClient.invalidateQueries({ queryKey: ['chatFiles'] });
            if (selectedIds.includes(fileId)) setSelectedIds([]);
            toast.success(`Moved ${idsToMove.length} file(s).`);
            setInternalDragFileId(null);
        } catch (e) {
            toast.error(`Failed to move file(s): ${e}`);
        }
    };

    const handleLoadMore = useCallback(() => {
            if (!loadMore.isPending && pubLastOffsetId) {
                loadMore.mutate(pubLastOffsetId);
            }
        }, [loadMore, pubLastOffsetId]);

        const handleLoadMoreChat = useCallback(() => {
            // F-A05: same guard as the public arm — without it the observer's
            // immediate re-fire on every re-render appends duplicate pages.
            if (!loadMoreChat.isPending && chatLastOffsetId) {
                loadMoreChat.mutate(chatLastOffsetId);
            }
        }, [loadMoreChat, chatLastOffsetId]);

        const handleRemovePublicChannel = async (channelId: number) => {
            const channel = publicChannels.find(c => c.channel_id === channelId);
        if (!channel) return;

        const shouldRemove = await confirm({
            title: `Remove "${channel.name}" from NoBuf?`,
            message: 'This will remove the channel from your NoBuf sidebar.',
            confirmText: 'Remove',
            cancelText: 'Cancel'
        });
        
        if (!shouldRemove) return;
        
        const shouldLeave = await confirm({
            title: 'Also leave on Telegram?',
            message: 'You will no longer receive messages from this channel on Telegram.',
            confirmText: 'Leave Channel',
            cancelText: 'Keep Subscribed'
        });
        
        removeChannel.mutate({ channelId, leaveOnTelegram: shouldLeave });
        toast.success(`Removed "${channel.name}" from NoBuf.`);
        
        if (activeView.type === 'public' && activeView.channelId === channelId) {
            setActiveView({ type: 'saved' });
        }
    };

    const currentFolderName = activeView.type === 'vault'
        ? "Vault"
        : activeView.type === 'public'
        ? (publicChannels.find(c => c.channel_id === activeView.channelId)?.name || "Public Channel")
        : activeView.type === 'chat'
        ? (chats.find(c => c.chat_id === activeView.chatId)?.title || "Chat")
        : activeFolderId === null
            ? "Saved Messages"
            : folders.find(f => f.id === activeFolderId)?.name || "Folder";


    // Keep dropCtxRef current so the document-level listeners (registered once) never
    // read stale state.
    dropCtxRef.current = {
        canUploadHere,
        limit: uploadLimitBytes,
        stage: stageAndQueue,
        connected: isConnected,
    };
    // Staging progress rows: upsert on each chunk, remove when the batch settles
    // (item either enters the queue or was rejected/failed).
    const updateStagingProgress = useCallback((fileName: string, pct: number) => {
        // A cancelled name stays suppressed until a FRESH staging starts for it
        // (pct=0 clears the guard), so late callbacks from its final in-flight
        // chunk can't bring the row back.
        if (cancelledStagingRef.current.has(fileName)) return;
        setStagingItems(prev => {
            const others = prev.filter(i => i.name !== fileName);
            return pct < 100 ? [...others, { name: fileName, pct }] : others;
        });
    }, []);

    // Register native document-level drag/drop listeners in the CAPTURE phase. WebView2
    // delivers external OS file drops here — React's synthetic onDrop on a div does not
    // fire for them. Internal drags (file→folder, folder reorder) carry custom MIME types
    // and are ignored here so their own React handlers keep working untouched.
    useEffect(() => {
        const isExternal = (dt: DataTransfer | null) => {
            if (!dt) return false;
            const t = Array.from(dt.types);
            return t.includes('Files') && !t.includes(FILE_ID_MIME) && !t.includes(FOLDER_REORDER_MIME);
        };
        const onDragOver = (e: DragEvent) => {
            if (!isExternal(e.dataTransfer)) return;
            e.preventDefault();  // required so 'drop' fires
            lastExternalDragActivityRef.current = Date.now();
            if (e.dataTransfer) e.dataTransfer.dropEffect = dropCtxRef.current.canUploadHere ? 'copy' : 'none';
            setExternalDragActive(true);
        };
        const onDragLeave = (e: DragEvent) => {
            if (e.clientX <= 0 || e.clientY <= 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight) {
                setExternalDragActive(false);
            }
        };
        const onDrop = async (e: DragEvent) => {
            if (!isExternal(e.dataTransfer)) {
                // Non-file, non-internal drop (e.g. a link or text dragged in from a
                // browser) would navigate the whole webview on drop. Block that —
                // unless the target is an editable field, where text drops are legit.
                const t = e.dataTransfer ? Array.from(e.dataTransfer.types) : [];
                const isInternal = t.includes(FILE_ID_MIME) || t.includes(FOLDER_REORDER_MIME) || t.includes(CHAT_REORDER_MIME) || t.includes(CHAT_DRAG_MIME) || t.includes(PUBLIC_CHANNEL_DRAG_MIME);
                if (!isInternal) {
                    const el = e.target as HTMLElement | null;
                    if (!el?.closest?.('input, textarea, [contenteditable="true"]')) e.preventDefault();
                }
                return;  // internal drops handled by their own targets
            }
            e.preventDefault();
            e.stopPropagation();
            lastExternalDragActivityRef.current = Date.now();
            setExternalDragActive(false);
            // Vault drop zones reject file drops (D10) — the vault hides
            // channels, not files. Hit-test BEFORE any staging work.
            const droppedOnVault = (e.target as HTMLElement | null)?.closest?.('[data-vault-dropzone]');
            if (droppedOnVault) {
                toast.error('Only channels can be hidden');
                return;
            }
            const { canUploadHere: canUp, limit, stage } = dropCtxRef.current;
            // Detect folders SYNCHRONOUSLY before any await — the items list is neutralized
            // after the handler yields. A dropped folder appears in .files as a zero-byte
            // File, so webkitGetAsEntry().isDirectory is the only reliable discriminator.
            let hasFolder = false;
            const items = e.dataTransfer?.items;
            if (items) {
                for (let i = 0; i < items.length; i++) {
                    const entry = items[i].webkitGetAsEntry?.();
                    if (entry?.isDirectory) { hasFolder = true; break; }
                }
            }
            const files = e.dataTransfer ? Array.from(e.dataTransfer.files) : [];
            if (!dropCtxRef.current.connected) {
                toast.error("Not connected to Telegram — connect first, then drop files.");
                return;
            }
            if (!canUp) {
                toast.error("Can't upload to a public channel — switch to Saved Messages or a folder.");
                return;
            }
            if (files.length === 0 || !stage) return;
            await stage(files, limit, hasFolder, updateStagingProgress);
        };
        document.addEventListener('dragover', onDragOver, true);
        document.addEventListener('dragleave', onDragLeave, true);
        document.addEventListener('drop', onDrop, true);
        return () => {
            document.removeEventListener('dragover', onDragOver, true);
            document.removeEventListener('dragleave', onDragLeave, true);
            document.removeEventListener('drop', onDrop, true);
        };
    }, []);

    // External-drag overlay dismissal for the cases the DOM never reports:
    // - Esc key cancels an OS drag mid-window; WebView2 fires no dragleave/dragend
    // - a drag can silently die (source window destroyed) without any event
    // While the overlay is up we watch for both: Escape directly, and a dragover
    // heartbeat that stops arriving. Gated on externalDragActive → zero cost otherwise.
    useEffect(() => {
        if (!externalDragActive) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setExternalDragActive(false);
        };
        const watchdog = window.setInterval(() => {
            if (Date.now() - lastExternalDragActivityRef.current > 700) setExternalDragActive(false);
        }, 150);
        window.addEventListener('keydown', onKey);
        return () => {
            window.clearInterval(watchdog);
            window.removeEventListener('keydown', onKey);
        };
    }, [externalDragActive]);

    const previewNeighbors = previewNeighborFiles();

    // Compute transfer counts for badge (separate upload/download)
    const uploadActiveCount = uploadQueue.filter(i => i.status === 'pending' || i.status === 'uploading').length;
    const uploadFinishedCount = uploadQueue.filter(i => i.status === 'success' || i.status === 'error' || i.status === 'cancelled').length;
    const downloadActiveCount = downloadQueue.filter(i => i.status === 'pending' || i.status === 'downloading').length;
    const downloadFinishedCount = downloadQueue.filter(i => i.status === 'success' || i.status === 'error' || i.status === 'cancelled').length;

    return (
        <div
            className="flex h-screen w-full overflow-hidden bg-nobuf-bg relative"
            onClick={() => setSelectedIds([])}
            onDragOver={(e) => { if (internalDragRef.current) { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'move'; } }}
            onDragEnter={(e) => { if (internalDragRef.current) { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'move'; } }}
        >

            <AnimatePresence>
                {showMoveModal && (
                    <MoveToFolderModal
                        folders={visibleFolders}
                        chats={visibleChats}
                        onClose={() => setShowMoveModal(false)}
                        onSelect={handleBulkMove}
                        activeFolderId={activeFolderId}
                        activeChatId={activeView.type === 'chat' ? activeView.chatId : null}
                        key="move-modal"
                    />
                )}
                <RemoteUploadModal
                    key="remote-upload-modal"
                    open={showRemoteUpload}
                    onClose={() => setShowRemoteUpload(false)}
                    onSubmit={handleRemoteUpload}
                />
                                {oversizeChoice && (
                    <OversizeDropChoiceModal
                        key="oversize-drop-choice"
                        fileName={oversizeChoice.file.name}
                        sizeGb={`${(oversizeChoice.file.size / 1_000_000_000).toFixed(2)} GB`}
                        onUseTempCopy={() => {
                            oversizeChoice.proceed();
                            setOversizeChoice(null);
                        }}
                        onPickInstead={() => { void handleOversizePickInstead(); }}
                        onClose={() => setOversizeChoice(null)}
                    />
                )}
<SplitUploadModal
                    key="split-upload-modal"
                    open={splitFlow.open}
                    preparing={splitFlow.preparing}
                    plan={splitFlow.plan}
                    edits={splitFlow.edits}
                    starting={splitFlow.starting}
                    startedJobId={splitFlow.startedJobId}
                    error={splitFlow.error}
                    onClose={splitFlow.close}
                    onConfirm={splitFlow.start}
                    onEditBoundaries={(next) => splitFlow.setEdits({ boundaries: next })}
                />
                {playingFile && (
                    <MediaPlayer
                                            file={playingFile}
                                            onClose={() => { setPlayingFile(null); }}
                                            onNext={handleNextPreview}
                                            onPrev={handlePrevPreview}
                                            currentIndex={previewContextIndex}
                                            totalItems={previewContextFiles.length}
                                            activeFolderId={activeFolderId}
                                            onContinueToDownload={handleContinueToDownload}
                                            isAlreadyDownloading={playingFile ? downloadQueue.some(i => i.messageId === playingFile.id && (i.status === 'pending' || i.status === 'downloading')) : false}
                                            isPublicChannel={isPublicView}
                                            key="media-player"
                                        />
                )}
                {pdfFile && (
                    <PdfViewer
                        file={pdfFile}
                        onClose={() => setPdfFile(null)}
                        onNext={handleNextPreview}
                        onPrev={handlePrevPreview}
                        currentIndex={previewContextIndex}
                        totalItems={previewContextFiles.length}
                        activeFolderId={activeFolderId}
                        key="pdf-viewer"
                    />
                )}
                {archiveFile && (
                    <ArchiveViewerModal
                        key="archive-viewer"
                        file={archiveFile}
                        activeFolderId={activeFolderId}
                        onClose={() => setArchiveFile(null)}
                    />
                )}
                {isDragging && internalDragFileId === null && <DragDropOverlay key="drag-drop-overlay" />}
                {externalDragActive && (
                    <DragDropOverlay
                        key="external-drop-overlay"
                        variant={canUploadHere ? 'accept' : 'reject'}
                        folderName={canUploadHere ? currentFolderName : undefined}
                    />
                )}
            </AnimatePresence>

            {isMobile && mobileSidebarOpen && (
                <div className="fixed inset-0 z-30 bg-black/50" onClick={() => setMobileSidebarOpen(false)} />
            )}
            <Sidebar
                folders={visibleFolders}
                activeFolderId={activeFolderId}
                setActiveFolderId={handleSelectFolder}
                onDrop={handleDropOnFolder}
                onDelete={handleFolderDelete}
                onRename={handleFolderRename}
                onReorder={handleFolderReorder}
                onCreate={handleCreateFolder}
                onUnadopt={handleUnadopt}
                onDeleteChannelPermanently={handleDeleteChannelPerm}
                onAdoptChannel={handleAdoptChannel}
                chats={visibleChats}
                allChats={chats}
                onSelectChat={(chatId) => navigateTo({ type: 'chat', chatId })}
                onChatAdded={(added) => {
                    // m2: single writer — this is the ONLY cmd_add_chat invoke
                    // and the ONLY success toast. Returns ChatInfo | null.
                    return handleAddChat(added);
                }}
                onRemoveChat={(chatId, title) => {
                    // F-A04: if this chat is open, leave the view — otherwise a
                    // zombie grid stays on a cache-evicted chat and the persisted
                    // activeFolderId stays poisoned until the next navigation.
                    if (activeView.type === 'chat' && activeView.chatId === chatId) {
                        navigateTo({ type: 'saved' });
                    }
                    void handleRemoveChat(chatId, title);
                }}
                onChatReorder={handleChatReorder}
                onFileDropOnChat={handleFileDropOnChat}
                isConnected={isConnected}
                bandwidth={bandwidth || null}
                collapsed={sidebarCollapsed}
                onToggleCollapse={toggleSidebar}
                mobileOpen={mobileSidebarOpen}
                onMobileClose={() => setMobileSidebarOpen(false)}
                activeView={activeView}
                publicChannels={visiblePublicChannels}
                onSelectPublicChannel={(channelId) => navigateTo({ type: 'public', channelId })}
                onPublicChannelsChanged={() => queryClient.invalidateQueries({ queryKey: ['publicChannels'] })}
                onRemovePublicChannel={handleRemovePublicChannel}
                onOpenVault={() => navigateTo({ type: 'vault' })}
                onHideInVault={handleHideInVault}
                onVaultRejectFileDrop={() => toast.error('Only channels can be hidden')}
                vaultEntryVisible={vault.entryVisible}
                vaultCount={vault.totalCount}
            />

            <main className="flex-1 flex flex-col" onClick={(e) => { if (e.target === e.currentTarget) setSelectedIds([]); }}>
                <TopBar
                    currentFolderName={currentFolderName}
                    onBack={goBack}
                    canGoBack={canGoBack}
                    selectedIds={selectedIds}
                    onShowMoveModal={() => setShowMoveModal(true)}
                    onBulkDownload={handleBulkDownload}
                    onBulkDelete={handleBulkDelete}
                    onSelectAll={handleSelectAll}
                    viewMode={viewMode}
                    setViewMode={setViewMode}
                    searchTerm={searchTerm}
                    onSearchChange={setSearchTerm}
                    onSettingsClick={() => setShowSettings(true)}
                    onAboutClick={() => setShowAbout(true)}
                    onRemoteUpload={() => setShowRemoteUpload(true)}
                    onToggleTransfers={() => setShowTransferPanel(p => !p)}
                    showTransferPanel={showTransferPanel}
                    uploadActiveCount={uploadActiveCount}
                    uploadFinishedCount={uploadFinishedCount}
                    downloadActiveCount={downloadActiveCount}
                    downloadFinishedCount={downloadFinishedCount}
                    onToggleMobileSidebar={() => setMobileSidebarOpen(o => !o)}
                    isMobile={isMobile}
                />
                {searchTerm.length > 2 && (
                    <div className="px-6 pt-4 pb-0">
                        <h2 className="text-sm font-medium text-nobuf-subtext">
                            Search Results for <span className="text-nobuf-primary">"{searchTerm}"</span>
                        </h2>
                    </div>
                )}
                {activeView.type === 'vault' ? (
                    <VaultView
                        onOpenFolder={(id) => navigateTo({ type: 'folder', folderId: id })}
                        onOpenPublicChannel={(id) => navigateTo({ type: 'public', channelId: id })}
                        onOpenChat={(id) => navigateTo({ type: 'chat', chatId: id })}
                        getFolderName={(id) => folders.find(f => f.id === id)?.name || `Unknown folder (${id})`}
                        getChannelName={(id) => publicChannels.find(c => c.channel_id === id)?.name || `Unknown channel (${id})`}
                        getChatName={(id) => chats.find(c => c.chat_id === id)?.title || `Unknown chat (${id})`}
                    />
                ) : (
                <FileExplorer

                    files={displayedFiles}
                    loading={isLoading || isSearching}
                    error={error}
                    viewMode={viewMode}
                    selectedIds={selectedIds}
                    activeFolderId={activeFolderId}
                    onFileClick={handleFileClick}
                    onDelete={handleDelete}
                    onDownload={(id, name) => queueDownload(id, name, activeFolderId)}
                    onPreview={handlePreview}
                    onManualUpload={handleManualUpload}
                    uploadHighlight={externalDragActive && canUploadHere}
                    onFolderUpload={handleFolderUpload}
                    onSelectionClear={() => setSelectedIds([])}
                    onToggleSelection={handleToggleSelection}
                    onDrop={handleDropOnFolder}
                    onDragStart={(fileId) => setInternalDragFileId(fileId)}
                    onDragEnd={() => setTimeout(() => setInternalDragFileId(null), 50)}
                    readOnly={isReadOnly}
                    hasMore={isPublicView ? pubHasMore : isChatView ? chatHasMore : false}
                                        onLoadMore={isPublicView ? handleLoadMore : isChatView ? handleLoadMoreChat : undefined}
                    notAMember={isPublicView ? pubNotAMember : false}
                    onRemoveChannel={isPublicView && activeView.type === 'public' ? () => handleRemovePublicChannel(activeView.channelId) : undefined}
                    showForwardOption={isReadOnly}
                    canForward={isChatView || undefined}
                    canDelete={isChatView || undefined}
                    canRename={isChatView ? false : undefined}
                    emptyTitle={isChatView ? 'No files in this chat yet' : undefined}
                    emptySubtitle={isChatView ? 'Files sent or received in this chat appear here. Drag and drop here to send to the chat.' : undefined}
                    onForwardToFolder={() => setShowForwardModal(true)}
                />
                )}
            </main>

            {previewFile && (
                <PreviewModal
                    file={previewFile}
                    activeFolderId={activeFolderId}
                    onClose={() => setPreviewFile(null)}
                    onNext={handleNextPreview}
                    onPrev={handlePrevPreview}
                    currentIndex={previewContextIndex}
                    totalItems={previewContextFiles.length}
                    nextFile={previewNeighbors.nextFile}
                    prevFile={previewNeighbors.prevFile}
                />
            )}


            <TransferPanel
                isOpen={showTransferPanel}
                splitJobs={splitJobRows}
                onCancelSplitJob={jobId => { void invoke('cmd_cancel_split_job', { id: jobId }); }}
                onResumeSplitJob={jobId => {
                    void invoke('cmd_resume_split_job', { id: jobId })
                        .then(() => toast.success(`Resuming "${splitJobRows.find(j => j.jobId === jobId)?.displayName ?? 'split job'}"`))
                        .catch(e => toast.error(`Resume failed: ${e}`));
                }}
                onDiscardSplitJob={jobId => {
                    const name = splitJobRows.find(j => j.jobId === jobId)?.displayName ?? 'this split job';
                    setSplitDeleteDecision({ jobId, name });
                }}
                onClearFinishedSplitJobs={() => {
                    const completed = splitJobRows.filter(j => j.phase === 'done');
                    void Promise.allSettled(completed.map(async job => {
                        await invoke('cmd_discard_split_job', { id: job.jobId, deleteParts: false });
                        removeSplitRow(job.jobId);
                    })).then(results => {
                        const failed = results.filter(r => r.status === 'rejected').length;
                        if (failed > 0) toast.error(`Couldn't clear ${failed} split ${failed === 1 ? 'job' : 'jobs'}`);
                    });
                }}
                onCancelSplitPart={(jobId, idx) => {
                    void invoke('cmd_cancel_transfer', { transferId: `split:${jobId}:${idx}` })
                        .catch(e => toast.error(`Cancel failed: ${e}`));
                }}
                onRetrySplitPart={(jobId, idx) => {
                    void invoke('cmd_retry_split_part', { id: jobId, idx })
                        .then(() => toast.success(`Retrying part #${String(idx).padStart(2, '0')}`))
                        .catch(e => toast.error(`Retry failed: ${e}`));
                }}
                onPlaySplitPart={(jobId, idx) => {
                    const job = splitJobRows.find(j => j.jobId === jobId);
                    const part = job?.parts.find(p => p.idx === idx);
                    if (!job || !part?.messageId) return;
                    // Play ONLY this part from its own 0:00 (plan §D/Q5): a
                    // synthetic TelegramFile opened through the ordinary solo
                    // preview path — MediaPlayer self-serves stream info.
                    setPlayingFile({
                        id: part.messageId,
                        name: part.name,
                        size: part.sizeBytes,
                        type: 'file',
                    } as TelegramFile);
                }}
                onDownloadSplitPart={(jobId, idx) => {
                    const job = splitJobRows.find(j => j.jobId === jobId);
                    const part = job?.parts.find(p => p.idx === idx);
                    if (!job || !part?.messageId) return;
                    queueDownload(part.messageId, part.name, job.folderId);
                }}
                onClose={() => setShowTransferPanel(false)}
                uploadItems={uploadQueue}
                stagingItems={stagingItems}
                onCancelStaging={name => {
                    cancelledStagingRef.current.add(name);
                    cancelStaging(name);
                    // Remove the preparing row immediately; the staging loop's
                    // StagingCancelledError path discards partial bytes + toasts.
                    setStagingItems(prev => prev.filter(i => i.name !== name));
                }}
                onClearUploadFinished={() => setUploadQueue(q => q.filter(i => i.status !== 'success' && i.status !== 'error' && i.status !== 'cancelled'))}
                onCancelAllUploads={() => {
                    void confirm({
                        title: 'Cancel all uploads?',
                        message: 'Every active upload will stop. Cancelled uploads can be retried from the beginning; pending uploads will be removed.',
                        confirmText: 'Cancel all',
                        cancelText: 'Keep uploading',
                        variant: 'danger',
                    }).then(ok => {
                        if (!ok) return;
                        cancelUploads();
                        splitJobRows
                            .filter(j => ['queued', 'running', 'splitting', 'uploading'].includes(j.phase))
                            .forEach(j => { void invoke('cmd_cancel_split_job', { id: j.jobId }); });
                    });
                }}
                onCancelUploadItem={id => {
                    const item = uploadQueue.find(i => i.id === id);
                    if (!item) return;
                    if (item.status === 'pending') {
                        cancelUploadItem(id);
                        return;
                    }
                    void confirm({
                        title: `Cancel upload?`,
                        message: 'The current upload stops and retries from 0%. If the file already reached Telegram mid-upload, it is removed automatically; if that removal fails you will see an error with the message id.',
                        confirmText: 'Cancel upload',
                        cancelText: 'Keep uploading',
                        variant: 'danger',
                    }).then(ok => { if (ok) cancelUploadItem(id); });
                }}
                onRetryUploadItem={retryUploadItem}
                onRemoveUploadItem={removeUploadItem}
                onDeleteUploadItem={id => {
                    const item = uploadQueue.find(i => i.id === id);
                    if (!item) return;
                    if (item.messageId === undefined) {
                        void deleteUploadItem(id).catch(e => toast.error(`Delete failed: ${e}`));
                        return;
                    }
                    void confirm({
                        title: 'Delete uploaded file?',
                        message: 'This removes the upload from Telegram and from the local transfer list.',
                        confirmText: 'Delete',
                        cancelText: 'Keep file',
                        variant: 'danger',
                    }).then(ok => {
                        if (!ok) return;
                        void deleteUploadItem(id)
                            .then(() => toast.success('Uploaded file deleted'))
                            .catch(e => toast.error(`Delete failed: ${e}`));
                    });
                }}
                downloadItems={downloadQueue}
                onClearDownloadFinished={clearDownloads}
                onCancelAllDownloads={cancelDownloads}
                onCancelDownloadItem={cancelDownloadItem}
                onRetryDownloadItem={retryDownloadItem}
            />

            {splitDeleteDecision && (
                <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/50 backdrop-blur-sm">
                    <div className="w-[420px] max-w-[calc(100vw-2rem)] rounded-xl border border-white/10 bg-[#1c1c1c] p-5 shadow-2xl">
                        <h3 className="text-base font-semibold text-white">Delete “{splitDeleteDecision.name}”?</h3>
                        <p className="mt-2 text-sm text-nobuf-subtext">Choose what happens to parts already uploaded to Telegram.</p>
                        <div className="mt-5 flex flex-col gap-2">
                            <button onClick={() => {
                                const choice = splitDeleteDecision;
                                setSplitDeleteDecision(null);
                                void invoke('cmd_discard_split_job', { id: choice.jobId, deleteParts: false })
                                    .then(() => { removeSplitRow(choice.jobId); toast.success(`Deleted job “${choice.name}”`); })
                                    .catch(e => toast.error(`Delete failed: ${e}`));
                            }} className="rounded-lg border border-white/10 px-3 py-2 text-left text-sm text-white hover:bg-white/5">
                                <span className="block font-medium">Delete job only</span>
                                <span className="block text-xs text-nobuf-subtext">Keep parts already uploaded to Telegram.</span>
                            </button>
                            <button onClick={() => {
                                const choice = splitDeleteDecision;
                                setSplitDeleteDecision(null);
                                void invoke('cmd_discard_split_job', { id: choice.jobId, deleteParts: true })
                                    .then(() => { removeSplitRow(choice.jobId); toast.success(`Deleted job and uploaded parts “${choice.name}”`); })
                                    .catch(e => toast.error(`Delete failed: ${e}`));
                            }} className="rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-left text-sm text-red-400 hover:bg-red-500/20">
                                <span className="block font-medium">Delete job + uploaded parts</span>
                                <span className="block text-xs text-red-300/70">Permanently delete every uploaded part tracked by this job.</span>
                            </button>
                        </div>
                        <button onClick={() => setSplitDeleteDecision(null)} className="mt-4 w-full rounded-lg px-3 py-2 text-sm text-nobuf-subtext hover:bg-white/5">Keep job</button>
                    </div>
                </div>
            )}

            <AnimatePresence>
                {showSettings && (
                    <SettingsPage
                        onClose={() => setShowSettings(false)}
                        onLogout={handleLogout}
                        onOpenVault={() => { setShowSettings(false); navigateTo({ type: 'vault' }); }}
                    />
                )}
            </AnimatePresence>

            <AnimatePresence>
                {showAbout && (
                    <AboutPage onClose={() => setShowAbout(false)} />
                )}
            </AnimatePresence>

            <ForwardToFolderModal
                open={showForwardModal}
                onClose={() => setShowForwardModal(false)}
                sourceChannelId={activeView.type === 'public' ? activeView.channelId
                    : activeView.type === 'chat' ? activeView.chatId : 0}
                sourceChatId={activeView.type === 'chat' ? activeView.chatId : null}
                selectedFileIds={selectedIds}
                folders={visibleFolders}
                chats={visibleChats}
                onForwarded={() => {
                    queryClient.invalidateQueries({ queryKey: ['files'] });
                    queryClient.invalidateQueries({ queryKey: ['chatFiles'] });
                }}
            />

            {/* Vault first-hide passcode creation (D16). Pending hide applies on success. */}
            {showCreatePasscode && (
                <VaultPasscodeModal
                    mode="create"
                    title="Create Vault Passcode"
                    description="Choose a numeric passcode (4-12 digits) to protect your vault. You'll need it to view hidden channels."
                    submitLabel="Create & Hide"
                    onSubmit={completePendingHide}
                    onClose={cancelPendingHide}
                />
            )}
        </div>
    );
}

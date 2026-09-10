import { motion } from 'framer-motion';
import { useState, useEffect, useCallback, useRef } from 'react';
import { Folder } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { TelegramFile } from '../../types';
import { FileTypeIcon } from '../FileTypeIcon';
import { useCacheSession } from '../../context/CacheSessionContext';
import { isVideoFile } from '../../utils';
import { useVideoCardThumb, retryThumbFromTierC, fileFolderId, useVideoScrub, evictScrubBucket, formatDuration } from '../../hooks/useVideoCardThumb';

interface FileCardProps {
    file: TelegramFile;
    onDelete: () => void;
    onDownload: () => void;
    isSelected: boolean;
    onClick?: (e: React.MouseEvent) => void;
    onContextMenu?: (e: React.MouseEvent) => void;
    onDrop?: (e: React.DragEvent, folderId: number) => void;
    onDragStart?: (fileId: number) => void;
    onDragEnd?: () => void;
    activeFolderId?: number | null;
    height?: number;
    onToggleSelection?: () => void;
}

// Check if file is an image type that can have a thumbnail
function isImageFile(filename: string): boolean {
    const ext = filename.split('.').pop()?.toLowerCase() || '';
    return ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'].includes(ext);
}

export function FileCard({ file, onDelete: _onDelete, onDownload: _onDownload, isSelected, onClick, onContextMenu, onDrop, onDragStart, onDragEnd, activeFolderId, height, onToggleSelection }: FileCardProps) {
    // onDownload/onDelete stay in the interface (FileExplorer passes them;
    // the context menu consumes them at the view level). The hover buttons
    // that used them directly were removed per user request.
    const isFolder = file.type === 'folder';
    const [isDragOver, setIsDragOver] = useState(false);
    // Progress-bar visibility (user 2026-09-10): the loop-position bar
    // renders ONLY on the hovered card — no other card shows one.
    const [isHoveredCard, setIsHoveredCard] = useState(false);
    const [thumbnail, setThumbnail] = useState<string | null>(null);
    const [thumbnailLoading, setThumbnailLoading] = useState(false);
    const cacheSession = useCacheSession();
    const cacheInfo = cacheSession.getCacheInfo(file.id);

    // Video grid thumbnails (video_thumb spec §2.5/§2.6): replaces the
    // generic video icon with a real frame once generated. Image files keep
    // their existing cmd_get_thumbnail path below — untouched.
    const isVideo = !isFolder && isVideoFile(file.name);
    const videoThumb = useVideoCardThumb(file, activeFolderId ?? null, isVideo);
    // Single render source: image thumbnails keep priority; the video thumb
    // takes over only for videos (images never set the video hook's state).
    const videoThumbUrl = isVideo && videoThumb.status === 'ready' ? videoThumb.dataUrl : null;
    const [videoThumbShown, setVideoThumbShown] = useState(false);
    // Hover-scrub (spec §2.5, Phase 3): active only when the static thumb is
    // ready (buckets build on top of it; scrub of a generating card would
    // collide with its own generation fetches).
    const { scrub, handlers: scrubHandlers } = useVideoScrub(
        file,
        activeFolderId ?? null,
        isVideo,
        videoThumb.status === 'ready',
    );
    // Display source: scrub frame > static video thumb (scrub.dataUrl null
    // = restored/on leave).
    const displaySrc = scrub.dataUrl ?? videoThumbUrl;
    const cardRef = useRef<HTMLDivElement | null>(null);
    // Corrupt-JPEG handling (spec edge 5). Keyed by the file's SOURCE peer
    // (fileFolderId), matching the hook — bare activeFolderId would miss
    // search-view keys (folder_id ≠ view). A corrupt SCRUB bucket just drops
    // that bucket (display falls back to static); a corrupt STATIC thumb
    // gets the capped in-place retry via tier-C.
    const onVideoThumbError = useCallback(() => {
        if (scrub.bucketIdx !== null) {
            // Corrupt BUCKET frame: evict it — evictScrubBucket fires the
            // scrub-reset trigger, which clears scrub.dataUrl so the
            // display falls back to the (already-shown) static thumb.
            evictScrubBucket(fileFolderId(file, activeFolderId ?? null), file.id, scrub.bucketIdx);
            return;
        }
        retryThumbFromTierC(fileFolderId(file, activeFolderId ?? null), file.id);
        setVideoThumbShown(false);
    }, [activeFolderId, file, scrub.bucketIdx]);

    // Lazy load thumbnail for image files
    useEffect(() => {
        if (isFolder || !isImageFile(file.name)) return;

        let cancelled = false;
        setThumbnailLoading(true);

        invoke<string>('cmd_get_thumbnail', {
            messageId: file.id,
            folderId: activeFolderId
        }).then((result) => {
            if (!cancelled && result) {
                setThumbnail(result);
            }
        }).catch(() => {
            // Silently fail - will show icon instead
        }).finally(() => {
            if (!cancelled) setThumbnailLoading(false);
        });

        return () => { cancelled = true; };
    }, [file.id, file.name, activeFolderId, isFolder]);

    return (
        <div
            className="relative"
            onContextMenu={onContextMenu}
            onClick={onClick}
            onDragOver={(e) => {
                if (isFolder) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!isDragOver) setIsDragOver(true);
                }
            }}
            onDragLeave={(e) => {
                if (isFolder) {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsDragOver(false);
                }
            }}
            onDrop={(e) => {
                if (isFolder && onDrop) {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsDragOver(false);
                    onDrop(e, file.id);
                }
            }}
        >
            <motion.div
                ref={cardRef}
                layout
                layoutId={`file-${file.id}`}
                transition={{ layout: { duration: 0.22, ease: [0.22, 1, 0.36, 1] } }}
                draggable={!isFolder}
                onDragStart={(e: any) => {
                    if (onDragStart) onDragStart(file.id);
                    e.dataTransfer.setData("application/x-telegram-file-id", file.id.toString());
                    e.dataTransfer.effectAllowed = 'move';
                }}
                onDragEnd={() => {
                    setIsHoveredCard(false);
                    scrubHandlers.onScrubEnd();
                    if (onDragEnd) onDragEnd();
                }}
                onMouseEnter={() => {
                    if (!isVideo) return;
                    setIsHoveredCard(true);
                    scrubHandlers.onHoverStart();
                }}
                onMouseLeave={() => { setIsHoveredCard(false); scrubHandlers.onScrubEnd(); }}
                onPointerDown={() => { setIsHoveredCard(false); scrubHandlers.onScrubEnd(); }}
                className={`group cursor-pointer bg-nobuf-surface rounded-xl overflow-hidden border relative
                ${isSelected ? 'border-nobuf-primary ring-1 ring-nobuf-primary' : 'border-nobuf-border'}
                ${isDragOver ? 'ring-2 ring-nobuf-primary scale-105' : ''}
                transition-[box-shadow,border-color] duration-200 hover:border-nobuf-primary/70 hover:shadow-[0_0_0_1px_rgba(29,252,159,0.35),0_0_18px_rgba(29,252,159,0.25),0_4px_24px_rgba(0,0,0,0.35)]`}
                style={height ? { height: `${height}px` } : { aspectRatio: '4/3' }}
            >
                {/* Thumbnail or Icon */}
                {thumbnail ? (
                    <div className="absolute inset-0">
                        <img
                            src={thumbnail}
                            alt={file.name}
                            className="w-full h-full object-cover"
                        />
                        {/* Gradient overlay for text readability */}
                        <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-transparent" />
                    </div>
                ) : displaySrc ? (
                    <div className="absolute inset-0 bg-black">
                        {/* bg-black (user request 2026-09-10): the dim state
                            drops the frame to opacity 0.4 — without an
                            opaque base the dark-green card surface
                            (#0a5730) showed through as a green tint during
                            fetches. Black keeps dimming neutral. */}
                        <img
                            src={displaySrc}
                            alt={file.name}
                            className="w-full h-full object-cover"
                            style={{
                                opacity: videoThumbShown ? (scrub.dimmed ? 0.4 : 1) : 0,
                                filter: scrub.dimmed ? 'blur(2px)' : undefined,
                                transition: 'opacity 150ms ease-in, filter 150ms ease-in',
                            }}
                            onLoad={() => setVideoThumbShown(true)}
                            onError={onVideoThumbError}
                        />
                        {/* Preview-progress bar (user 2026-09-10, revised):
                            a LOOP-POSITION indicator that shows ONLY on the
                            hovered card — fills as the preview advances
                            through its frames, wraps when the loop restarts.
                            All other cards show no bar. */}
                        {isHoveredCard && (
                        <div className="absolute top-0 left-0 right-0 h-[3px] bg-white/10 z-[6] pointer-events-none" data-testid="scrub-progress-bar">
                            <div
                                className="h-full bg-nobuf-primary transition-[width] duration-300"
                                style={{ width: `${Math.round((scrub.progress ?? 0) * 100)}%` }}
                            />
                        </div>
                        )}
                        {/* No gradient for video cards (spec §2.6.2) — the
                            bottom info bar carries its own gradient. */}
                    </div>
                ) : isVideo && videoThumb.status === 'generating' ? (
                    <div className="absolute inset-0 bg-black flex items-center justify-center p-4">
                        {/* Loader = text only (user 2026-09-11): the old stack
                            centered icon+text together, leaving the visible
                            text 18px below card center (the icon above it was
                            opacity-30, effectively invisible on black).
                            Text alone centers exactly. */}
                        <span data-testid="thumb-loading" className="text-sm font-medium text-nobuf-subtext select-none">
                            Thumbnail<span className="animate-blink">.....</span>
                        </span>
                    </div>
                ) : (
                    <div className="absolute inset-0 flex items-center justify-center p-4">
                        {isFolder ? (
                            <Folder className="w-12 h-12 text-nobuf-primary" />
                        ) : thumbnailLoading && isImageFile(file.name) ? (
                            <div className="w-8 h-8 border-2 border-nobuf-primary/30 border-t-nobuf-primary rounded-full animate-spin" />
                        ) : (
                            <FileTypeIcon filename={file.name} size="lg" />
                        )}
                    </div>
                )}

                {/* Video info bar (user revision: BOTTOM strip, format icon
                    left, two-line title, duration+size right). No more
                    top-corner padding constraints — the hover buttons are
                    gone and the checkmark stays top-left. */}
                {isVideo && (
                    <div data-testid="video-top-bar" className="absolute bottom-0 left-0 right-0 z-[5] flex items-start gap-2 px-3 py-2 bg-gradient-to-t from-black/85 via-black/55 to-transparent pointer-events-none">
                        <div className="pt-0.5 shrink-0">
                            <FileTypeIcon filename={file.name} size="sm" />
                        </div>
                        <div className="flex-1 min-w-0 flex flex-col">
                            <span className="text-xs text-white/90 leading-tight line-clamp-2 break-all" title={file.name}>{file.name}</span>
                            <span className="text-[10px] font-mono text-white/75 mt-0.5 whitespace-nowrap">
                                {(videoThumb.duration ?? file.duration) != null && (videoThumb.duration ?? file.duration)! > 0
                                    ? `${formatDuration(videoThumb.duration ?? file.duration)} · ${file.sizeStr}`
                                    : file.sizeStr}
                            </span>
                        </div>
                    </div>
                )}

                {/* Selection Checkmark */}
                <div
                    onClick={(e) => {
                        e.stopPropagation();
                        if (onToggleSelection) onToggleSelection();
                    }}
                    className={`absolute top-2 left-2 w-5 h-5 rounded-full border flex items-center justify-center transition-all z-10 cursor-pointer ${isSelected ? 'bg-nobuf-primary border-nobuf-primary' : 'border-white/50 bg-black/30 opacity-0 group-hover:opacity-100'}`}
                >
                    {isSelected && <div className="w-1.5 h-1.5 bg-black rounded-full" />}
                </div>

                {/* Cache session badge — green progress bar + percentage.
                    For videos the label sits ABOVE the bottom info bar
                    (it would overlap the duration/size text otherwise). */}
                {cacheInfo && cacheInfo.percentage > 0 && !isFolder && (
                    <div className="absolute bottom-0 left-0 right-0 z-10">
                        {/* Green progress bar at bottom edge */}
                        <div className="h-[3px] bg-white/10">
                            <div
                                className="h-full bg-green-400 transition-all duration-300"
                                style={{ width: `${cacheInfo.percentage}%` }}
                            />
                        </div>
                        {/* Percentage label */}
                        <div className={`absolute right-2 text-[10px] font-mono text-green-400 bg-black/50 px-1 rounded ${isVideo ? 'bottom-[54px]' : 'bottom-1'}`}>
                            {cacheInfo.percentage >= 100 ? '100% cached' : `${cacheInfo.percentage}% cached`}
                        </div>
                    </div>
                )}

                {/* File info overlay at bottom — REMOVED for video cards
                    (spec §2.6.2: the top bar carries name/duration/size;
                    the bottom overlay + gradient would collide with
                    scrubbed frames). Images/folders keep theirs. */}
                {!isVideo && (
                    <div className={`absolute bottom-0 left-0 right-0 p-3 ${thumbnail ? 'text-white' : 'text-nobuf-text'}`}>
                        <h3 className="text-sm font-medium truncate w-full" title={file.name}>{file.name}</h3>
                        <p className={`text-xs mt-0.5 ${thumbnail ? 'text-white/70' : 'text-nobuf-subtext'}`}>{file.sizeStr}</p>
                    </div>
                )}

                {/* Hover quick-actions removed (user request): Download and
                    Delete live in the right-click context menu; the buttons
                    cluttered the card edge on hover. */}
            </motion.div>
        </div>
    )
}

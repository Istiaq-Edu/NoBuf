import { motion } from 'framer-motion';
import { useState, useEffect, useCallback, useRef } from 'react';
import { Folder, Trash2 } from 'lucide-react';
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

export function FileCard({ file, onDelete, onDownload, isSelected, onClick, onContextMenu, onDrop, onDragStart, onDragEnd, activeFolderId, height, onToggleSelection }: FileCardProps) {
    const isFolder = file.type === 'folder';
    const [isDragOver, setIsDragOver] = useState(false);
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
                    scrubHandlers.onScrubEnd();
                    if (onDragEnd) onDragEnd();
                }}
                whileHover={{ y: -4 }}
                onMouseMove={(e: React.MouseEvent) => {
                    if (!isVideo) return;
                    const rect = cardRef.current?.getBoundingClientRect();
                    if (!rect) return;
                    scrubHandlers.onMouseMove(e.clientX - rect.left, rect.width);
                }}
                onMouseLeave={scrubHandlers.onScrubEnd}
                onPointerDown={scrubHandlers.onScrubEnd}
                className={`group cursor-pointer bg-nobuf-surface rounded-xl overflow-hidden border hover:shadow-[0_4px_20px_rgba(0,0,0,0.2)] transition-all relative
                ${isSelected ? 'border-nobuf-primary bg-nobuf-primary/5 ring-1 ring-nobuf-primary' : 'border-nobuf-border hover:border-nobuf-primary/50'}
                ${isDragOver ? 'ring-2 ring-nobuf-primary bg-nobuf-primary/20 scale-105' : ''}`}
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
                    <div className="absolute inset-0">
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
                        {/* No gradient for video cards (spec §2.6.2) — the
                            bottom overlay is gone; the top bar carries its
                            own translucent strip. */}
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

                {/* Video top bar (spec §2.6.2, P4-review: pr-16 + shrinkable
                    metadata — pr-20 + a nowrap metadata span overflowed
                    140/200px cards and rendered under the hover buttons).
                    pl-9 clears the z-10 checkmark (8..28px from left);
                    pr-16 clears the hover actions (8..52px from right). */}
                {isVideo && (
                    <div data-testid="video-top-bar" className="absolute top-0 left-0 right-0 z-[5] flex items-center gap-1.5 pl-9 pr-16 px-3 pt-2 pb-1.5 bg-black/60 backdrop-blur-[2px] pointer-events-none">
                        <FileTypeIcon filename={file.name} size="sm" />
                        <span className="text-xs text-white/90 truncate min-w-0" title={file.name}>{file.name}</span>
                        <span className="ml-auto text-[10px] font-mono text-white/75 whitespace-nowrap min-w-0 truncate">
                            {file.duration != null && file.duration > 0
                                ? `${formatDuration(file.duration)} · ${file.sizeStr}`
                                : file.sizeStr}
                        </span>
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

                {/* Cache session badge — green progress bar + percentage */}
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
                        <div className="absolute bottom-1 right-2 text-[10px] font-mono text-green-400 bg-black/50 px-1 rounded">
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

                {/* Quick actions on hover */}
                <div className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity flex gap-1 z-10">
                    <button onClick={(e) => { e.stopPropagation(); onDownload() }} className="file-action-btn p-1 bg-black/50 rounded-full hover:bg-green-500 hover:text-white text-white/70" title="Download">
                        <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-3 h-3"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
                    </button>
                    <button onClick={(e) => { e.stopPropagation(); onDelete() }} className="file-action-btn p-1 bg-black/50 rounded-full hover:bg-red-500 hover:text-white text-white/70" title="Delete">
                        <Trash2 className="w-3 h-3" />
                    </button>
                </div>
            </motion.div>
        </div>
    )
}

import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isVideoFile } from '../utils';
import type { TelegramFile } from '../types';
import { getStreamInfo } from './useDropStreamUpload';

/**
 * Video grid-card thumbnail hook (video_thumb spec §2.5, Phase 2).
 *
 * Static thumbnail generation for video FileCards. Phase 3 adds hover-scrub
 * on top of this module's queue/pool infrastructure.
 *
 * Keying invariant (spec frontend-P0): EVERY cache/queue/dedupe key is the
 * composite `{folderKey}:{messageId}` — Telegram message ids are unique per
 * peer only, so bare ids cross-contaminate folders/chats that share a
 * numeric id. folderKey derives from the FILE's own source peer
 * (`file.folder_id ?? activeFolderId ?? 'home'`), never the view context
 * alone (global search merges peers under one activeFolderId).
 *
 * Concurrency (spec edge-P1): ONE unified pool of ≤2 /thumb consumers
 * app-wide. When playback starts (`setPlaybackBusy(true)` from Dashboard),
 * in-flight tier-C fetches are AbortController-cancelled — not merely
 * dequeued — so thumbnail ffmpeg consumers never compete with the player's
 * cold-start bootstrap for the 300ms-throttled Telegram pipe.
 *
 * Generation is fire-and-forget into a deduped module queue (StrictMode
 * double-mount = one queued generation per key); only scrub fetches (Phase 3)
 * will carry AbortControllers.
 */

// ─── Tunables (spec §0) ──────────────────────────────────────────────────

/** Unified pool cap: max concurrent /thumb (tier-C) consumers app-wide. */
export const THUMB_POOL_MAX_CONCURRENT = 2;
/** Min ms between tier-C fetch initiations (matches backend 300ms GetFile floor). */
export const THUMB_FETCH_MIN_INTERVAL_MS = 300;
/** Pause after a tier-C completion before the next dispatch (spec edge-P1 pacing). */
export const THUMB_TIER_C_PACING_MS = 1500;
/** Rolling tier-C byte budget per minute (spec edge-P1). */
export const THUMB_TIER_C_BUDGET_BYTES_PER_MIN = 30 * 1024 * 1024;
/** Memory LRU capacity (entries). */
const THUMB_MEM_LRU_CAP = 200;

// ─── Pure helpers (exported for unit tests — repo convention) ────────────

/** Composite cache key: `{folderKey}:{messageId}`. */
export function thumbKey(folderId: number | null | undefined, messageId: number): string {
    const folderKey = folderId != null ? String(folderId) : 'home';
    return `${folderKey}:${messageId}`;
}

/** folderId for a file: its own source peer first, view context fallback. */
export function fileFolderId(file: TelegramFile, activeFolderId: number | null): number | null {
    return file.folder_id ?? activeFolderId;
}

/** Format seconds as m:ss / h:mm:ss for the card's duration badge (Phase 4). */
export function formatDuration(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return '';
    const s = Math.floor(seconds);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
        : `${m}:${String(sec).padStart(2, '0')}`;
}

/**
 * Tier-C seek time for the static thumbnail: 10% of duration clamped to
 * [1s, duration-0.5s]; duration unknown → 1s. Never t=10 blindly — without
 * a duration param the backend clamp doesn't apply and sub-10s videos 502
 * (spec edge-P2).
 */
export function staticThumbTime(duration: number | undefined | null): number {
    if (!duration || !Number.isFinite(duration) || duration <= 0) return 1;
    const t = duration * 0.1;
    return Math.min(Math.max(t, 1), Math.max(duration - 0.5, 0.5));
}

// ─── Module-level state (survives card unmount — virtualizer-safe) ───────

export type ThumbStatus = 'idle' | 'generating' | 'ready' | 'failed' | 'none';

/** dataUrl LRU keyed by composite thumbKey. */
const thumbMemCache = new Map<string, string>();
/** Session cache of keys that resolved source:"none" (skip re-probing). */
const noneKeys = new Set<string>();
/** Session cache of keys whose static generation failed. */
const failedKeys = new Set<string>();

/** Playback-busy signal, flipped by Dashboard (spec frontend-P1). */
let playbackBusy = false;
/** Registered aborters for in-flight tier-C fetches (cancelled on playback). */
const inflightTierC = new Set<() => void>();

/** Dashboard flips this: playingFile !== null OR downloadQueue busy. */
export function setPlaybackBusy(busy: boolean): void {
    const was = playbackBusy;
    playbackBusy = busy;
    if (busy) {
        // Cancel in-flight tier-C fetches immediately — the player's
        // cold-start needs the whole 300ms-throttled pipe.
        for (const abort of inflightTierC) abort();
        inflightTierC.clear();
    } else if (was) {
        // Idle transition: resume paused dispatch (pumpQueue early-returns
        // while busy, so nothing else will restart the queue).
        pumpQueue();
    }
}

export function isPlaybackBusy(): boolean {
    return playbackBusy;
}

// ─── Unified generation pool (spec: ONE pool ≤2, generation + scrub) ─────

interface GenJob {
    key: string;
    run: () => Promise<void>;
}

const genQueue: GenJob[] = [];
let genActive = 0;
/** Keys with a generation currently RUNNING (dispatched) — the queue dedupe
 * alone misses these, so a remount while in-flight would double-generate
 * (exactly the StrictMode double-mount case the spec forbids). */
const inflightGenKeys = new Set<string>();
/** Rolling tier-C byte spend for the last 60s: [timestampMs, bytes]. */
const tierCSpend: Array<[number, number]> = [];
let lastTierCDispatch = 0;
let lastTierCCompletion = 0;

function pruneTierCSpend(now: number): void {
    while (tierCSpend.length > 0 && now - tierCSpend[0][0] > 60_000) {
        tierCSpend.shift();
    }
}

function tierCBudgetRemaining(now: number): number {
    pruneTierCSpend(now);
    const spent = tierCSpend.reduce((a, [, b]) => a + b, 0);
    return Math.max(0, THUMB_TIER_C_BUDGET_BYTES_PER_MIN - spent);
}

/** Test seam: reset all module state between tests. */
export function __resetThumbModuleForTests(): void {
    thumbMemCache.clear();
    noneKeys.clear();
    failedKeys.clear();
    genQueue.length = 0;
    genActive = 0;
    inflightGenKeys.clear();
    tierCSpend.length = 0;
    lastTierCDispatch = 0;
    lastTierCCompletion = 0;
    playbackBusy = false;
    inflightTierC.clear();
}

function pumpQueue(): void {
    while (genActive < THUMB_POOL_MAX_CONCURRENT && genQueue.length > 0) {
        const job = genQueue.shift()!;
        // Playback gate: pause ALL dispatch while streaming/downloading.
        if (playbackBusy) {
            genQueue.unshift(job);
            return;
        }
        genActive++;
        inflightGenKeys.add(job.key);
        void (async () => {
            try {
                await job.run();
            } finally {
                genActive--;
                inflightGenKeys.delete(job.key);
                pumpQueue();
            }
        })();
    }
}

/** Queue a generation job. Returns false when the key is already queued
 * or currently RUNNING (in-flight dedupe — see inflightGenKeys). */
function enqueueGeneration(key: string, run: () => Promise<void>): boolean {
    if (inflightGenKeys.has(key)) return false;
    if (genQueue.some((j) => j.key === key)) return false;
    genQueue.push({ key, run });
    pumpQueue();
    return true;
}

// ─── Tier-C (/thumb HTTP) with pacing + budget ────────────────────────────

interface TierCContext {
    folderId: number | null;
    messageId: number;
    duration?: number | null;
}

let cachedTierCEnabled: boolean | null = null;

/** streamInfo resolved once; alive:false disables tier C for the session. */
async function tierCEnabled(): Promise<boolean> {
    if (cachedTierCEnabled !== null) return cachedTierCEnabled;
    try {
        const info = await getStreamInfo();
        cachedTierCEnabled = info.alive !== false;
    } catch {
        cachedTierCEnabled = false;
    }
    if (cachedTierCEnabled === false) {
        console.warn('[VideoCardThumb] stream server not alive — tier-C disabled for session');
    }
    return cachedTierCEnabled;
}

/** Reset the tier-C liveness cache (test seam). */
export function __resetTierCEnabledForTests(): void {
    cachedTierCEnabled = null;
}

/**
 * Test seam: seed the tier-C spend window as if `bytes` had just been
 * fetched — lets tests exhaust the 30MB/min budget without transferring
 * 30MB through a stubbed fetch.
 */
export function __seedTierCSpendForTests(bytes: number): void {
    tierCSpend.push([Date.now(), bytes]);
}

async function fetchTierC(ctx: TierCContext): Promise<string | null> {
    const now = Date.now();
    // Pacing: ≥300ms between dispatches, ≥1.5s after the last tier-C completion.
    const waitFor = Math.max(
        lastTierCDispatch + THUMB_FETCH_MIN_INTERVAL_MS - now,
        lastTierCCompletion + THUMB_TIER_C_PACING_MS - now,
    );
    if (waitFor > 0) await new Promise((r) => setTimeout(r, waitFor));
    if (playbackBusy) return null; // re-check after the sleep

    // Budget gate (spec §2.5): over the 30MB/min rolling window → skip this
    // tier-C fetch entirely. The card settles to none/failed for now; the
    // spend window drains within 60s and later cards retry fresh.
    if (tierCBudgetRemaining(Date.now()) <= 0) return null;

    const enabled = await tierCEnabled();
    if (!enabled) return null;

    const info = await getStreamInfo();
    const folderParam = ctx.folderId != null ? String(ctx.folderId) : 'home';
    const t = staticThumbTime(ctx.duration);
    const dur = ctx.duration && Number.isFinite(ctx.duration) && ctx.duration > 0
        ? `&duration=${ctx.duration}` : '';
    const url = `${info.base_url}/thumb/${folderParam}/${ctx.messageId}` +
        `?token=${encodeURIComponent(info.token)}&time=${t.toFixed(3)}${dur}&w=320`;

    const controller = new AbortController();
    const aborter = () => controller.abort();
    inflightTierC.add(aborter);
    const timeout = setTimeout(() => controller.abort(), 15_000);
    lastTierCDispatch = Date.now();
    try {
        const resp = await fetch(url, { signal: controller.signal });
        if (!resp.ok) return null;
        const blob = await resp.blob();
        const bytes = blob.size;
        if (bytes === 0) return null;
        // Budget accounting BEFORE the response-size check.
        tierCSpend.push([Date.now(), bytes]);
        const dataUrl = await new Promise<string>((resolve, reject) => {
            const fr = new FileReader();
            fr.onload = () => resolve(fr.result as string);
            fr.onerror = () => reject(fr.error);
            fr.readAsDataURL(blob);
        });
        // Persist via the backend command (atomic write + prune).
        try {
            const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
            await invoke('cmd_cache_video_thumb', {
                messageId: ctx.messageId,
                folderId: ctx.folderId,
                jpegB64: b64,
            });
        } catch {
            // Persistence is best-effort; the display dataUrl still works.
        }
        return dataUrl;
    } catch {
        return null;
    } finally {
        clearTimeout(timeout);
        inflightTierC.delete(aborter);
        lastTierCCompletion = Date.now();
    }
}

// ─── documents-changed invalidation (ONE listener, uploads-only) ─────────

let docListenerAttached = false;

/**
 * Attach the single documents-changed listener for the webview lifetime
 * (useSplitUpload one-listener precedent). Uploads only — deletes emit no
    event and stale entries are harmless (ids never reused, cards unmount).
 */
export function ensureDocListener(): void {
    if (docListenerAttached) return;
    docListenerAttached = true;
    void listen<{ folder_id?: number | null }>('documents-changed', (evt) => {
        const fid = evt.payload?.folder_id;
        const prefix = fid != null ? `${fid}:` : 'home:';
        for (const key of [...thumbMemCache.keys()]) {
            if (key.startsWith(prefix)) thumbMemCache.delete(key);
        }
        for (const key of [...noneKeys]) {
            if (key.startsWith(prefix)) noneKeys.delete(key);
        }
        for (const key of [...failedKeys]) {
            if (key.startsWith(prefix)) failedKeys.delete(key);
        }
    }).catch(() => {
        // Non-Tauri env (tests): allow re-attach on next call.
        docListenerAttached = false;
    });
}

/** Test seam: invalidate keys for a folder as the listener would. */
export function __invalidateFolderForTests(folderId: number | null | undefined): void {
    const prefix = folderId != null ? `${folderId}:` : 'home:';
    for (const key of [...thumbMemCache.keys()]) {
        if (key.startsWith(prefix)) thumbMemCache.delete(key);
    }
    for (const key of [...noneKeys]) {
        if (key.startsWith(prefix)) noneKeys.delete(key);
    }
    for (const key of [...failedKeys]) {
        if (key.startsWith(prefix)) failedKeys.delete(key);
    }
}

/**
 * Evict one key from every in-memory cache (img onError path — spec edge
 * case 5: a corrupt/cached JPEG that fails to decode must not stick for the
 * session). The DISK copy stays; the next mount re-fetches and overwrites.
 */
export function evictThumbKey(folderId: number | null | undefined, messageId: number): void {
    const key = thumbKey(folderId, messageId);
    thumbMemCache.delete(key);
    failedKeys.delete(key);
    noneKeys.delete(key);
}

// ─── LRU helpers ──────────────────────────────────────────────────────────

function memCacheGet(key: string): string | undefined {
    const v = thumbMemCache.get(key);
    if (v !== undefined) {
        // LRU touch: delete + re-insert.
        thumbMemCache.delete(key);
        thumbMemCache.set(key, v);
    }
    return v;
}

function memCacheSet(key: string, value: string): void {
    if (thumbMemCache.has(key)) thumbMemCache.delete(key);
    thumbMemCache.set(key, value);
    while (thumbMemCache.size > THUMB_MEM_LRU_CAP) {
        const oldest = thumbMemCache.keys().next().value as string;
        thumbMemCache.delete(oldest);
    }
}

// ─── Settled-subscriber registry ──────────────────────────────────────────
// Fire-and-forget generations publish their result by key; a hook instance
// that attached to an ALREADY-RUNNING generation (StrictMode double-mount,
// queue dedupe hit) subscribes here and receives the settled state.

type SettleFn = (state: VideoCardThumbState) => void;
const settleSubscribers = new Map<string, Set<SettleFn>>();

function subscribeSettle(key: string, fn: SettleFn): () => void {
    let set = settleSubscribers.get(key);
    if (!set) {
        set = new Set();
        settleSubscribers.set(key, set);
    }
    set.add(fn);
    return () => {
        set!.delete(fn);
        if (set!.size === 0) settleSubscribers.delete(key);
    };
}

function publishSettle(key: string, state: VideoCardThumbState): void {
    const set = settleSubscribers.get(key);
    if (!set) return;
    for (const fn of set) fn(state);
    settleSubscribers.delete(key);
}

// ─── The hook ─────────────────────────────────────────────────────────────

export interface VideoCardThumbState {
    status: ThumbStatus;
    dataUrl?: string;
}

interface VideoThumbResult {
    data_url: string | null;
    source: 'cache' | 'stripped' | 'network' | 'none';
}

export function useVideoCardThumb(
    file: TelegramFile,
    activeFolderId: number | null,
    enabled: boolean,
): VideoCardThumbState {
    const folderId = fileFolderId(file, activeFolderId);
    const key = thumbKey(folderId, file.id);
    const [state, setState] = useState<VideoCardThumbState>({ status: 'idle' });

    useEffect(() => {
        if (!enabled) return;
        // Image files keep their existing cmd_get_thumbnail path.
        if (!isVideoFile(file.name)) return;
        // Failure/none caches are session-scoped.
        if (failedKeys.has(key) || noneKeys.has(key)) {
            setState({ status: failedKeys.has(key) ? 'failed' : 'none' });
            return;
        }
        const cached = memCacheGet(key);
        if (cached !== undefined) {
            setState({ status: 'ready', dataUrl: cached });
            return;
        }
        setState({ status: 'generating' });
        ensureDocListener();
        // Subscribe BEFORE enqueueing: if the key is already in-flight, the
        // dedupe-hit returns false and this instance receives the result via
        // publishSettle when the running job settles.
        const unsubscribe = subscribeSettle(key, (s) => setState(s));
        const enqueued = enqueueGeneration(key, async () => {
            // Local setState is replaced by publishSettle — every attached
            // subscriber (including this instance) gets the result once.
            const settle = (s: VideoCardThumbState) => {
                publishSettle(key, s);
            };
            // Tier B: backend command (disk → stripped → network thumb).
            try {
                const result = await invoke<VideoThumbResult>('cmd_get_video_thumb', {
                    messageId: file.id,
                    folderId,
                });
                if (result?.data_url) {
                    memCacheSet(key, result.data_url);
                    settle({ status: 'ready', dataUrl: result.data_url });
                    return;
                }
                if (result?.source === 'none') {
                    // thumb_available was optimistic (e.g. Empty variant) or
                    // thumbs vanished — fall to tier C before caching "none".
                    const tierC = await fetchTierC({
                        folderId,
                        messageId: file.id,
                        duration: file.duration,
                    });
                    if (tierC) {
                        memCacheSet(key, tierC);
                        settle({ status: 'ready', dataUrl: tierC });
                        return;
                    }
                    noneKeys.add(key);
                    settle({ status: 'none' });
                    return;
                }
                // data_url null with another source — treat as none-tier-C.
                const tierC = await fetchTierC({
                    folderId,
                    messageId: file.id,
                    duration: file.duration,
                });
                if (tierC) {
                    memCacheSet(key, tierC);
                    settle({ status: 'ready', dataUrl: tierC });
                    return;
                }
                failedKeys.add(key);
                settle({ status: 'failed' });
            } catch (e) {
                const msg = String(e);
                if (msg.includes('Vault locked')) {
                    // Serving denied — not a failure of the file.
                    settle({ status: 'none' });
                    return;
                }
                // 503-style "client not connected" is retryable on
                // reconnect; other errors fail for the session.
                const tierC = await fetchTierC({
                    folderId,
                    messageId: file.id,
                    duration: file.duration,
                });
                if (tierC) {
                    memCacheSet(key, tierC);
                    settle({ status: 'ready', dataUrl: tierC });
                    return;
                }
                failedKeys.add(key);
                settle({ status: 'failed' });
            }
        });
        if (!enqueued) {
            // Dedupe hit: the running job will publishSettle to us. But if
            // it settled BETWEEN our subscribe and its publish (impossible —
            // publish happens after subscribe for the FIRST enqueuer, and a
            // settled job's key is no longer in-flight) we'd hang; safety
            // net — check the memory cache one more time.
            const settled = memCacheGet(key);
            if (settled !== undefined) {
                unsubscribe();
                setState({ status: 'ready', dataUrl: settled });
            }
        }
        return unsubscribe;
        // Generation is fire-and-forget: unmount only detaches the
        // subscriber (the module queue completes + caches the result).
        // StrictMode double-mount enqueues once (dedupe by key).
    }, [key, enabled, file.id, file.name, file.duration, folderId]);

    return state;
}

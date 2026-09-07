import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isVideoFile } from '../utils';
import type { TelegramFile } from '../types';
import { getStreamInfo } from './useDropStreamUpload';

/**
 * Video grid-card thumbnail hook (video_thumb spec §2.5, Phase 2 + P2-review
 * fixes). Static thumbnail generation for video FileCards; Phase 3 adds
 * hover-scrub on top of this module's queue/pool infrastructure.
 *
 * Keying invariant (spec frontend-P0): EVERY cache/queue/dedupe key is the
 * composite `{folderKey}:{messageId}` — Telegram message ids are unique per
 * peer only. folderKey derives from the FILE's own source peer
 * (`file.folder_id ?? activeFolderId ?? 'home'`), never the view context
 * alone (global search merges peers under one activeFolderId).
 *
 * Concurrency (spec edge-P1): ONE unified pool of ≤2 consumers app-wide.
 * Playback start (`setPlaybackBusy(true)` from Dashboard) aborts in-flight
 * tier-C fetches; those jobs REQUEUE (never session-marked) and the
 * idle transition re-dispatches them.
 *
 * Tier-C outcomes (P2-review): fetchTierC classifies every result —
 * 'ok' | 'busy' (playback abort → requeue at 0ms) | 'defer' (pacing gate or
 * drained budget → requeue at dueAt) | 'retryable' (503/429/network →
 * requeue with capped backoff) | 'failed' (timeout/definitive HTTP error →
 * session mark). 'none' is reserved for vault denial.
 *
 * Generation is fire-and-forget into a deduped module queue (StrictMode
 * double-mount = one generation per key); only scrub fetches (Phase 3)
 * will carry per-card AbortControllers.
 */

// ─── Tunables (spec §0) ──────────────────────────────────────────────────

/** Unified pool cap: max concurrent generation consumers app-wide. */
export const THUMB_POOL_MAX_CONCURRENT = 2;
/** Min ms between tier-C fetch dispatches (backend 300ms GetFile floor). */
export const THUMB_FETCH_MIN_INTERVAL_MS = 300;
/** Pause after a tier-C COMPLETION before the next dispatch (spec edge-P1). */
export const THUMB_TIER_C_PACING_MS = 1500;
/** Rolling tier-C byte budget per minute (spec edge-P1). */
export const THUMB_TIER_C_BUDGET_BYTES_PER_MIN = 30 * 1024 * 1024;
/** Backoff for retryable tier-C failures (503/429/network). */
export const TIER_C_RETRY_DELAY_MS = 30_000;
/** Max retryable attempts per key before the session-failed mark. */
export const TIER_C_MAX_RETRIES = 5;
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
/** Session cache of keys denied by the vault (skip re-probing). */
const noneKeys = new Set<string>();
/** Session cache of keys whose static generation definitively failed. */
const failedKeys = new Set<string>();
/** Keys whose next generation must SKIP tier-B and go straight to tier-C
 * (corrupt-JPEG retry: the disk copy is suspect, spec edge 5). */
const forceTierC = new Set<string>();
/** Retryable-failure attempt counts (503/429/network), capped. */
const retryCounts = new Map<string, number>();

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
        // cold-start needs the whole 300ms-throttled pipe. Aborted jobs
        // return 'busy' and requeue; they are never session-marked.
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
/** Deferred re-runs: key → { run, timer, dueAt }. Pacing/budget/busy/retryable
 * all land here instead of sleeping inside a pool slot (P2-review: a sleeping
 * job starved tier-B generation and let same-ms dispatches collide). */
const pendingRequeues = new Map<string, { run: () => Promise<void>; timer: ReturnType<typeof setTimeout>; dueAt: number }>();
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

/** Next instant a tier-C fetch may dispatch (dispatch floor + completion gap). */
function tierCGateOpenAt(): number {
    return Math.max(
        lastTierCDispatch + THUMB_FETCH_MIN_INTERVAL_MS,
        lastTierCCompletion + THUMB_TIER_C_PACING_MS,
    );
}

/** Re-run a job later WITHOUT holding a pool slot. Skips if the key
 * resolved meanwhile (another path generated it). */
function scheduleRequeue(key: string, delayMs: number, run: () => Promise<void>): void {
    const existing = pendingRequeues.get(key);
    if (existing) clearTimeout(existing.timer);
    const dueAt = Date.now() + Math.max(0, delayMs);
    const timer = setTimeout(() => {
        pendingRequeues.delete(key);
        // Resolved by someone else while we waited — nothing to do. If a
        // generation for this key is in flight, enqueueGeneration's dedupe
        // drops us — also correct (that job is generating this key).
        if (thumbMemCache.has(key) || noneKeys.has(key) || failedKeys.has(key)) return;
        enqueueGeneration(key, run);
    }, Math.max(0, delayMs));
    pendingRequeues.set(key, { run, timer, dueAt });
}

/** Test seam: reset all module state between tests. */
export function __resetThumbModuleForTests(): void {
    thumbMemCache.clear();
    noneKeys.clear();
    failedKeys.clear();
    forceTierC.clear();
    retryCounts.clear();
    genQueue.length = 0;
    genActive = 0;
    inflightGenKeys.clear();
    for (const { timer } of pendingRequeues.values()) clearTimeout(timer);
    pendingRequeues.clear();
    tierCSpend.length = 0;
    lastTierCDispatch = 0;
    lastTierCCompletion = 0;
    playbackBusy = false;
    inflightTierC.clear();
    for (const set of retryTriggers.values()) set.clear();
    retryTriggers.clear();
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

// ─── Tier-C (/thumb HTTP) with outcome classification ────────────────────

export type TierCOutcome =
    | { kind: 'ok'; dataUrl: string }
    | { kind: 'busy' }       // playback abort/skip → requeue at once (slot-free)
    | { kind: 'defer'; dueAt: number } // pacing gate / drained budget → requeue at dueAt
    | { kind: 'retryable' }  // 503/429/network → capped-backoff requeue
    | { kind: 'failed' };    // 15s timeout / definitive HTTP error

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

/** Test seam: clear the pacing gates (fresh-session dispatch). */
export function __clearTierCGatesForTests(): void {
    lastTierCDispatch = 0;
    lastTierCCompletion = 0;
}

async function fetchTierC(ctx: TierCContext): Promise<TierCOutcome> {
    if (playbackBusy) return { kind: 'busy' };
    // Budget gate (spec §2.5): over the 30MB/min rolling window → defer
    // until the window drains (≤60s). NOT a failure — the card stays
    // 'generating' and the requeued job retries fresh.
    if (tierCBudgetRemaining(Date.now()) <= 0) {
        return { kind: 'defer', dueAt: Date.now() + 60_000 };
    }
    const enabled = await tierCEnabled();
    if (!enabled) return { kind: 'failed' };
    const info = await getStreamInfo();

    // Pacing gate: checked BEFORE the sync dispatch span so a deferred job
    // releases its pool slot instead of sleeping inside it (P2-review).
    const gateAt = tierCGateOpenAt();
    if (gateAt > Date.now()) return { kind: 'defer', dueAt: gateAt };
    if (playbackBusy) return { kind: 'busy' };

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
    // Sync span — busy recheck + dispatch stamp + fetch initiation, no
    // awaits: two slots can never pass the gate in the same tick (the
    // busy-flip race window and the same-ms dispatch collision both close).
    if (playbackBusy) {
        inflightTierC.delete(aborter);
        clearTimeout(timeout);
        return { kind: 'busy' };
    }
    lastTierCDispatch = Date.now();
    let outcome: TierCOutcome | null = null;
    try {
        const resp = await fetch(url, { signal: controller.signal });
        if (resp.status === 503 || resp.status === 429) {
            // Retryable: server busy (per-message 429) or client offline —
            // reconnect/backoff requeues; never a session mark (spec edges
            // 2 & 19).
            outcome = { kind: 'retryable' };
            return outcome;
        }
        if (!resp.ok) {
            // 502 (no frame) / 504 (timeout) / 400 (zero-size) / others —
            // definitive for this session (spec edge 4 catch-all).
            outcome = { kind: 'failed' };
            return outcome;
        }
        const blob = await resp.blob();
        if (blob.size === 0) {
            outcome = { kind: 'failed' };
            return outcome;
        }
        tierCSpend.push([Date.now(), blob.size]);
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
        outcome = { kind: 'ok', dataUrl };
        return outcome;
    } catch {
        if (controller.signal.aborted && playbackBusy) {
            // Aborted by the playback sweep — not a failure of the file.
            outcome = { kind: 'busy' };
            return outcome;
        }
        if (controller.signal.aborted) {
            // 15s timeout (spec edge 3: static-failed).
            outcome = { kind: 'failed' };
            return outcome;
        }
        // Network-level error (server unreachable mid-session) — retryable.
        outcome = { kind: 'retryable' };
        return outcome;
    } finally {
        inflightTierC.delete(aborter);
        clearTimeout(timeout);
        // Pacing gap applies after real completions only — a busy-abort
        // never completed, so the resumed job isn't punished with +1.5s.
        if (outcome?.kind !== 'busy') {
            lastTierCCompletion = Date.now();
        }
    }
}

/** Test seam: drive the real fetchTierC directly (outcome classification). */
export function __fetchTierCForTests(ctx: TierCContext): Promise<TierCOutcome> {
    return fetchTierC(ctx);
}

/** Test seam: keys currently scheduled for a deferred re-run (assert
 * defer/busy/retryable outcomes requeue instead of session-marking). */
export function __pendingRequeueKeysForTests(): string[] {
    return [...pendingRequeues.keys()];
}

// ─── documents-changed invalidation (ONE listener, uploads-only) ─────────

let docListenerAttached = false;

/**
 * Attach the single documents-changed listener for the webview lifetime
 * (useSplitUpload one-listener precedent). Uploads only — deletes emit no
 * event and stale entries are harmless (ids never reused, cards unmount).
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

// ─── Corrupt-JPEG in-place retry (spec edge 5: evict, one retry, tier-C) ─

/** Per-key callbacks fired by retryThumbFromTierC to remounted hooks. */
const retryTriggers = new Map<string, Set<() => void>>();

function registerRetryTrigger(key: string, fn: () => void): () => void {
    let set = retryTriggers.get(key);
    if (!set) {
        set = new Set();
        retryTriggers.set(key, set);
    }
    set.add(fn);
    return () => {
        set!.delete(fn);
        if (set!.size === 0) retryTriggers.delete(key);
    };
}

/**
 * In-place corrupt-JPEG retry (spec edge 5): evict every in-memory entry,
 * force the next generation to SKIP tier-B (the disk copy is the suspect),
 * and nudge any mounted hook for this key to regenerate now.
 */
export function retryThumbFromTierC(folderId: number | null | undefined, messageId: number): void {
    const key = thumbKey(folderId, messageId);
    // Loop cap (spec edge 5 says "one retry"): a persistently corrupt JPEG
    // would otherwise regenerate forever (evict → error → retry → …).
    const n = (retryCounts.get(`retry:${key}`) ?? 0) + 1;
    if (n > 2) {
        // Give up in place: mark failed so the icon branch renders and no
        // further retries fire from this card instance.
        retryCounts.delete(`retry:${key}`);
        failedKeys.add(key);
        const set = retryTriggers.get(key);
        if (set) for (const fn of [...set]) fn();
        return;
    }
    retryCounts.set(`retry:${key}`, n);
    thumbMemCache.delete(key);
    failedKeys.delete(key);
    noneKeys.delete(key);
    forceTierC.add(key);
    const set = retryTriggers.get(key);
    if (set) for (const fn of [...set]) fn();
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
    // NOTE: the entry is deliberately NOT deleted — deferral outcomes
    // (busy/defer/retryable) settle intermediate 'generating' states, so
    // subscribers must stay attached until they unmount to receive the
    // terminal settle. Entries exist only while ≥1 subscriber remains
    // (unsubscribe deletes the last one out), bounded by mounted cards.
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
    // Bumped by retryThumbFromTierC so an errored card regenerates in place.
    const [retryNonce, setRetryNonce] = useState(0);

    // Retry trigger registration: alive whenever the card is mounted, so a
    // corrupt-JPEG retry reaches this instance even from a failed state.
    useEffect(() => {
        if (!enabled) return;
        return registerRetryTrigger(key, () => setRetryNonce((n) => n + 1));
    }, [key, enabled]);

    useEffect(() => {
        if (!enabled) return;
        // Image files keep their existing cmd_get_thumbnail path.
        if (!isVideoFile(file.name)) return;
        // Failure/vault caches are session-scoped.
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

        // The full generation attempt, re-runnable: deferrals (pacing,
        // budget, playback, retryable 503/429) re-schedule THIS closure
        // without holding a pool slot.
        const attempt = async (): Promise<void> => {
            const settle = (s: VideoCardThumbState) => publishSettle(key, s);

            const runTierC = async (): Promise<void> => {
                const outcome = await fetchTierC({
                    folderId,
                    messageId: file.id,
                    duration: file.duration,
                });
                switch (outcome.kind) {
                    case 'ok':
                        memCacheSet(key, outcome.dataUrl);
                        retryCounts.delete(key);
                        forceTierC.delete(key);
                        settle({ status: 'ready', dataUrl: outcome.dataUrl });
                        return;
                    case 'busy':
                        // Playback abort — requeue; the queue is paused
                        // while busy and the idle transition re-pumps.
                        scheduleRequeue(key, 0, attempt);
                        settle({ status: 'generating' });
                        return;
                    case 'defer':
                        scheduleRequeue(key, outcome.dueAt - Date.now(), attempt);
                        settle({ status: 'generating' });
                        return;
                    case 'retryable': {
                        const n = (retryCounts.get(key) ?? 0) + 1;
                        if (n > TIER_C_MAX_RETRIES) {
                            retryCounts.delete(key);
                            failedKeys.add(key);
                            settle({ status: 'failed' });
                            return;
                        }
                        retryCounts.set(key, n);
                        scheduleRequeue(key, TIER_C_RETRY_DELAY_MS, attempt);
                        settle({ status: 'generating' });
                        return;
                    }
                    case 'failed':
                        failedKeys.add(key);
                        settle({ status: 'failed' });
                        return;
                }
            };

            try {
                // thumb_available fast path (spec §2.1): the listing already
                // told us there are no Telegram thumbs — probe tier-B's DISK
                // cache only (a tier-C frame may live there); never spend a
                // Telegram round-trip on a guaranteed-miss network tier.
                // forceTierC (corrupt-JPEG retry) skips even the disk probe.
                const skipTierB = forceTierC.has(key);
                if (!skipTierB) {
                    const result = await invoke<VideoThumbResult>('cmd_get_video_thumb', {
                        messageId: file.id,
                        folderId,
                        diskOnly: file.thumb_available === false,
                    });
                    if (result?.data_url) {
                        memCacheSet(key, result.data_url);
                        retryCounts.delete(key);
                        settle({ status: 'ready', dataUrl: result.data_url });
                        return;
                    }
                    // source 'none' or null data_url: no Telegram thumb —
                    // tier C decides the final state (timeout/502 → failed,
                    // 503 → retryable; NEVER a bare 'none' mark, which
                    // would poison per-kind retry logic — P2-review).
                }
                await runTierC();
            } catch (e) {
                const msg = String(e);
                if (msg.includes('Vault locked')) {
                    // Serving denied — not a failure of the file; skip
                    // re-probing for the session.
                    noneKeys.add(key);
                    settle({ status: 'none' });
                    return;
                }
                // Tier-B transport error (resolve/network) — classify via
                // tier C rather than assuming failure.
                await runTierC();
            }
        };

        // Subscribe BEFORE enqueueing: if the key is already in-flight, the
        // dedupe-hit returns false and this instance receives the result via
        // publishSettle when the running job settles.
        const unsubscribe = subscribeSettle(key, (s) => setState(s));
        const enqueued = enqueueGeneration(key, attempt);
        if (!enqueued) {
            // Dedupe hit: the running job will publishSettle to us. Safety
            // net — if it resolved between our cache check and now, the
            // memory cache has it.
            const settled = memCacheGet(key);
            if (settled !== undefined) {
                unsubscribe();
                setState({ status: 'ready', dataUrl: settled });
            }
        }
        return unsubscribe;
        // retryNonce: regenerates in place after retryThumbFromTierC.
    }, [key, enabled, retryNonce, file.id, file.name, file.duration, folderId]);

    return state;
}

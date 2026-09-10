import { useEffect, useState, useRef, useCallback } from 'react';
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
/** F2': minimum wire cost charged for a stream-sourced /thumb frame. A
 * network seek pulls at least one Telegram chunk (~512KB) through the
 * serialized download pipe; the JPEG blob (2-8KB) alone under-counts the
 * real transfer by 2-3 orders of magnitude. */
// DIAG-FIX (P-B, 2026-09-10): the floor is the /thumb request's TRUE
// worst-case wire cost — its /stream input is clamped to max_bytes=5MB and
// ffmpeg early-exits once it has the frame (1-4MB realized). The old 512KB
// floor under-counted real wire 4-5x, so the 30MB/min budget never bound
// (session: ~46.5MB charged vs ~150-260MB real). Over-charging is the safe
// direction: the budget defers rather than silently overspends.
export const THUMB_WIRE_FLOOR_STREAM_SRC = 5 * 1024 * 1024;
/** Backoff for retryable tier-C failures (503/429/network). */
export const TIER_C_RETRY_DELAY_MS = 30_000;
/** Max retryable attempts per key before the session-failed mark. */
export const TIER_C_MAX_RETRIES = 5;
/** Memory LRU capacity (entries). */
const THUMB_MEM_LRU_CAP = 200;

// ─── Hover scrub tunables (spec §2.5 "Scrub", Phase 3) ───────────────────

/** Min duration for hover-scrub; shorter videos keep the static thumb. */
export const SCRUB_MIN_DURATION_S = 10;
/** Hard cap on bucket COUNT — clamping bucketSec alone gives ~1800 buckets
 * on a 2h movie (unbounded fetch cost); 48 is the spec's bound. */
export const SCRUB_MAX_BUCKETS = 48;
/** Per-card bucket store cap, FIFO (spec frontend-P2). Defensive: the
 * 48-bucket COUNT cap already bounds distinct indices below this. */
export const SCRUB_BUCKET_STORE_CAP = 64;
/** Max CARDS holding bucket stores (session-long cache for the hover
 * auto-preview — the primary preview mode now, so the cap is generous;
 * ~48 frames × ~15KB × 24 cards ≈ 17MB worst case). LRU-evicted. */
export const SCRUB_BUCKET_STORE_CARD_CAP = 24;
/** Scrub fetch definitive-failure cooldown (per-kind mark, spec edge 3). */
export const SCRUB_FAIL_COOLDOWN_MS = 30_000;
/** Scrub retryable (429/503/network) default cooldown — overridden by the
 * server's Retry-After header when present (spec edge 2). */
export const SCRUB_RETRY_COOLDOWN_MS = 1_000;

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
export function formatDuration(seconds: number | undefined | null): string {
    if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '';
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

// ─── Scrub bucket math (pure, spec §2.5; unit-tested) ────────────────────

// TUNING (2026-09-10, user decision): the old ladder targeted ~40 buckets
// and saturated the 48 cap at just 3.2 minutes — 5-10min videos got max
// density (and max first-pass wire) they didn't need. New target: one frame
// per 12.5s of video, so the 48 cap lands exactly at a 10-minute video.
// Shorter videos keep a lively floor of 16 frames.
export const SCRUB_FRAME_STEP_S = 12.5;
export const SCRUB_MIN_FRAMES = 16;

/** Mean seconds of video per preview frame (spacing target). */
export function scrubBucketSec(duration: number): number {
    if (!Number.isFinite(duration) || duration <= 0) return SCRUB_FRAME_STEP_S;
    return Math.max(duration / SCRUB_MAX_BUCKETS, SCRUB_FRAME_STEP_S);
}

/** Bucket count: min(48, max(16, ceil(duration / 12.5s))); 0 = scrub disabled. */
export function scrubBucketCount(duration: number | undefined | null): number {
    if (!duration || !Number.isFinite(duration) || duration < SCRUB_MIN_DURATION_S) return 0;
    const natural = Math.ceil(duration / SCRUB_FRAME_STEP_S);
    return Math.min(SCRUB_MAX_BUCKETS, Math.max(SCRUB_MIN_FRAMES, natural));
}

/** Quantize a media time to its bucket index; -1 when scrub is disabled. */
export function scrubBucketIndex(duration: number, t: number): number {
    const n = scrubBucketCount(duration);
    if (n <= 0) return -1;
    const clamped = Math.min(Math.max(t, 0), duration);
    return Math.min(n - 1, Math.floor((clamped / duration) * n));
}

/** Media time at the CENTER of bucket `idx` (the frame /thumb seeks to). */
export function scrubBucketTime(duration: number, idx: number): number {
    const n = scrubBucketCount(duration);
    if (n <= 0) return 1;
    const i = Math.min(Math.max(idx, 0), n - 1);
    return ((i + 0.5) / n) * duration;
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
/** Recovery-ladder attempts for definitive tier-C failures (30s/60s/120s
 * backoff, 3 attempts — user QA: first-time fetch failures used to be
 * session-permanent). */
const failRecoveryCounts = new Map<string, number>();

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
    failRecoveryCounts.clear();
    durationProbeInflight.clear();
    durationProbeRetries.clear();
    durationProbeDead.clear();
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
    scrubBuckets.clear();
    scrubCooldowns.clear();
    for (const timer of pendingScrubRetries.values()) clearTimeout(timer);
    pendingScrubRetries.clear();
    scrubAborters.clear();
    for (const set of scrubResetTriggers.values()) set.clear();
    scrubResetTriggers.clear();
    for (const set of scrubProgressTriggers.values()) set.clear();
    scrubProgressTriggers.clear();
    diskHydratedKeys.clear();
    diskHydrating.clear();
}

function pumpQueue(): void {
    // STORM FIX (Phase 2, 2026-09-09): per-message base-key serialization.
    // Job keys carry an optional '#suffix' lane tag (duration probe = '#durpN',
    // scrub retries = '#rN'); the BASE key (before '#') is the message identity.
    // The backend serializes /thumb and /duration per message (thumb_inflight +
    // register_download), so two lanes racing on one message eat 429s and
    // supersede each other's downloads. Only ONE lane per base key runs at a
    // time; the other waits in the queue. Cross-message parallelism unchanged.
    const inflightBaseKeys = new Set<string>();
    for (const k of inflightGenKeys) inflightBaseKeys.add(k.split('#')[0]);
    while (genQueue.length > 0) {
        // PRIORITY FIX (2026-09-11, user-reported dead zone): scrub/hover
        // jobs (key contains '#s' — display fetches AND lookahead
        // prefetches) are the video the user is ACTIVELY WATCHING; static
        // generation for other cards is background work. FIFO let cold-start
        // static bursts (whole folder regenerating after a cache wipe) starve
        // the hover for 7+ seconds — the pool was FULL of hanging statics and
        // the hover queued behind them. Two changes:
        //   1. queue priority: a queued scrub dispatches before queued statics;
        //   2. reserved lane: ONE scrub may run even when the pool is at the
        //      static cap (cap + 1 total in flight) — the loop header now
        //      evaluates the EFFECTIVE cap (a scrub queued + none in flight
        //      raises it by one), not the raw static cap. The backend's own
        //      serialization (per-message 429 + global rate limiter) bounds
        //      total wire; the extra lane exists only while a hover waits.
        const anyScrubQueued = genQueue.some((j) => j.key.includes('#s'));
        const scrubInFlight = [...inflightGenKeys].some((k) => k.includes('#s'));
        const effectiveCap = anyScrubQueued && !scrubInFlight
            ? THUMB_POOL_MAX_CONCURRENT + 1
            : THUMB_POOL_MAX_CONCURRENT;
        if (genActive >= effectiveCap) return;
        const scrubIdx = genQueue.findIndex((j) => j.key.includes('#s') && !inflightBaseKeys.has(j.key.split('#')[0]));
        const idx = scrubIdx >= 0 ? scrubIdx : genQueue.findIndex((j) => !inflightBaseKeys.has(j.key.split('#')[0]));
        if (idx < 0) return; // every queued job's message is busy — wait
        const job = genQueue.splice(idx, 1)[0];
        // Playback gate: pause ALL dispatch while streaming/downloading.
        if (playbackBusy) {
            genQueue.unshift(job);
            return;
        }
        inflightBaseKeys.add(job.key.split('#')[0]);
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
    | { kind: 'ok'; dataUrl: string; duration?: number }
    | { kind: 'busy' }       // playback abort/skip → requeue at once (slot-free)
    | { kind: 'defer'; dueAt: number } // pacing gate / drained budget → requeue at dueAt
    | { kind: 'retryable'; retryAfterMs?: number } // 503/429/network → capped-backoff requeue
    | { kind: 'failed' }     // 15s timeout / definitive HTTP error
    | { kind: 'cancelled' }; // external latest-wins abort (scrub superseded)

// ─── Duration discovery (listing gap for self-uploaded videos) ───────────
// NoBuf's uploader sends no DocumentAttributeVideo, so the LISTING reports
// duration: null for every self-uploaded video. /thumb's ffprobe discovers
// the container duration and returns it as X-Video-Duration; this cache
// hands it to mounted cards (badge display + scrub enablement).

/** Discovered durations keyed by composite thumbKey. */
const discoveredDurations = new Map<string, number>();
/** Subscribers notified when a duration lands (cards re-render the chip). */
const durationSubscribers = new Map<string, Set<(d: number) => void>>();

function publishDiscoveredDuration(key: string, d: number): void {
    discoveredDurations.set(key, d);
    const set = durationSubscribers.get(key);
    if (set) for (const fn of [...set]) fn(d);
}

/** Look up a discovered duration (listing value may still win if larger). */
export function discoveredDurationFor(folderId: number | null | undefined, messageId: number): number | undefined {
    return discoveredDurations.get(thumbKey(folderId, messageId));
}

// ─── Dedicated /duration probe (decoupled from thumbnails) ───────────────
// GET /duration/{folder}/{message} — backend ffprobes the container header
// (2MB budget) and shares its cache with /thumb. This path has its OWN
// retry ladder and failure marks: a thumbnail failure (pacing, timeout,
// definitive 502) never blocks or poisons duration discovery, and vice
// versa. Runs through the unified pool (≤2 concurrent) like everything
// else, but outside tier-C's pacing/budget gates — the probe is a
// sub-second header read.

/** Keys with a duration probe in flight or scheduled (dedupe). */
const durationProbeInflight = new Set<string>();
/** Probe retry attempts per key (10s/20s/40s backoff, 3 attempts). */
const durationProbeRetries = new Map<string, number>();
/** Keys that gave up (404 = container has no duration — permanent; or 3
 * transport failures). Remounts re-arm ONLY via documents-changed. */
const durationProbeDead = new Set<string>();

async function fetchDuration(folderId: number | null, messageId: number): Promise<'ok' | 'retry' | 'dead'> {
    try {
        const info = await getStreamInfo();
        if (info.alive === false) return 'retry';
        const folderParam = folderId != null ? String(folderId) : 'home';
        const url = `${info.base_url}/duration/${folderParam}/${messageId}?token=${encodeURIComponent(info.token)}`;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10_000);
        try {
            const resp = await fetch(url, { signal: controller.signal });
            if (resp.ok) {
                const hdr = resp.headers?.get?.('x-video-duration');
                const body = await resp.text();
                const raw = hdr ?? body;
                const d = Number(raw);
                if (Number.isFinite(d) && d > 1.0) {
                    publishDiscoveredDuration(thumbKey(folderId, messageId), d);
                    return 'ok';
                }
                return 'dead'; // 200 but no usable value — treat as none
            }
            if (resp.status === 404) return 'dead'; // container has no duration
            return 'retry'; // 5xx/429 — transport trouble
        } finally {
            clearTimeout(timeout);
        }
    } catch {
        return 'retry';
    }
}

/** Queue a duration probe for a key (deduped; own retry ladder). */
function enqueueDurationProbe(folderId: number | null, messageId: number): void {
    const key = thumbKey(folderId, messageId);
    if (discoveredDurations.has(key)) return;         // already known
    if (durationProbeDead.has(key)) return;           // gave up / no duration
    if (durationProbeInflight.has(key)) return;       // already scheduled
    durationProbeInflight.add(key);

    const run = async (): Promise<void> => {
        const outcome = await fetchDuration(folderId, messageId);
        if (outcome === 'ok') {
            durationProbeRetries.delete(key);
            durationProbeInflight.delete(key);
            return;
        }
        if (outcome === 'dead') {
            durationProbeDead.add(key);
            durationProbeInflight.delete(key);
            return;
        }
        // 'retry': bounded backoff ladder (10s, 20s, 40s), then give up
        // for the session (a remount after documents-changed re-arms).
        const n = (durationProbeRetries.get(key) ?? 0) + 1;
        if (n > 3) {
            durationProbeRetries.delete(key);
            durationProbeDead.add(key);
            durationProbeInflight.delete(key);
            return;
        }
        durationProbeRetries.set(key, n);
        setTimeout(() => {
            if (durationProbeDead.has(key)) { durationProbeInflight.delete(key); return; }
            enqueueGeneration(`${key}#durp${n}`, gatedRun);
        }, 10_000 * Math.pow(2, n - 1));
    };
    // STORM FIX (Phase 2, 2026-09-09): probes pass through the tier-C pacing
    // gate (min-interval between /thumb-lane HTTP dispatches) so a folder-open
    // burst of probes can't machine-gun the backend while thumbnails are also
    // in flight. Requeue through the same gate after each retry ladder step.
    const gatedRun = async (): Promise<void> => {
        const wait = lastTierCDispatch + THUMB_FETCH_MIN_INTERVAL_MS - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        lastTierCDispatch = Date.now();
        await run();
    };
    enqueueGeneration(`${key}#durp0`, gatedRun);
}

interface TierCContext {
    folderId: number | null;
    messageId: number;
    duration?: number | null;
    /** Explicit seek time (scrub buckets); default = staticThumbTime. */
    seekTime?: number;
    /** Latest-wins cancellation (scrub): aborts the fetch when fired. */
    externalSignal?: AbortSignal;
    /** Scrub pacing: 300ms dispatch floor only, no 1.5s completion gap
     * (spec §2.5 — the scrub floor is the global initiation interval). */
    scrub?: boolean;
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

/** Test seam: seed the bucket store directly (drives FIFO/LRU eviction
 * assertions without 65 real fetches). */
export function __seedScrubBucketForTests(folderId: number | null, messageId: number, bucketIdx: number, dataUrl: string): void {
    storeBucket(thumbKey(folderId, messageId), bucketIdx, dataUrl);
}

/** Test seam: number of cards holding bucket stores (LRU cap assertions). */
export function __scrubStoreCardCountForTests(): number {
    return scrubBuckets.size;
}

async function fetchTierC(ctx: TierCContext): Promise<TierCOutcome> {
    if (playbackBusy) return { kind: 'busy' };
    // Budget gate (spec §2.5): over the 30MB/min rolling window → defer
    // until the window drains (≤60s). NOT a failure — the card stays
    // 'generating' and the requeued job retries fresh.
    // FIX (2026-09-10, live regression): SCRUB fetches are exempt — they
    // are the hover-preview the user is actively watching; the e3e10ef
    // honest-budget change (5MB/frame charge) let ~6 frames drain the
    // window, after which every hover frame deferred 60s and the preview
    // FROZE mid-hover (live-reproduced: 3 fetches in 11s, then nothing).
    // The loop's own 600ms cadence + per-message serialization + the 300ms
    // pacing floor already bound scrub wire rate; the budget still governs
    // STATIC thumbnails and charges scrub wire for the record.
    if (!ctx.scrub && tierCBudgetRemaining(Date.now()) <= 0) {
        return { kind: 'defer', dueAt: Date.now() + 60_000 };
    }
    const enabled = await tierCEnabled();
    if (!enabled) return { kind: 'failed' };
    const info = await getStreamInfo();

    // Pacing gate: checked BEFORE the sync dispatch span so a deferred job
    // releases its pool slot instead of sleeping inside it (P2-review).
    // Scrub fetches pay the 300ms floor only — no 1.5s completion gap
    // (spec §2.5: the scrub floor IS the global initiation interval).
    const gateAt = ctx.scrub
        ? lastTierCDispatch + THUMB_FETCH_MIN_INTERVAL_MS
        : tierCGateOpenAt();
    if (gateAt > Date.now()) return { kind: 'defer', dueAt: gateAt };
    if (playbackBusy) return { kind: 'busy' };

    const folderParam = ctx.folderId != null ? String(ctx.folderId) : 'home';
    const t = ctx.seekTime != null ? ctx.seekTime : staticThumbTime(ctx.duration);
    const dur = ctx.duration && Number.isFinite(ctx.duration) && ctx.duration > 0
        ? `&duration=${ctx.duration}` : '';
    const url = `${info.base_url}/thumb/${folderParam}/${ctx.messageId}` +
        `?token=${encodeURIComponent(info.token)}&time=${t.toFixed(3)}${dur}&w=320`;

    const controller = new AbortController();
    const aborter = () => controller.abort();
    inflightTierC.add(aborter);
    // DIAG-FIX (P-B): 30s to match the backend's /thumb ffmpeg budget
    // (was 15s, racing the server's own 15s — the client abort fired
    // first and converted slow-but-succeeding extractions into failures).
    const timeout = setTimeout(() => controller.abort(), 30_000);
    // Latest-wins external abort (scrub supersede): route into the same
    // controller so a bucket swap cancels the stale fetch mid-flight.
    let externallyCancelled = false;
    const onExternal = () => {
        externallyCancelled = true;
        controller.abort();
    };
    if (ctx.externalSignal) {
        if (ctx.externalSignal.aborted) {
            inflightTierC.delete(aborter);
            clearTimeout(timeout);
            return { kind: 'cancelled' };
        }
        ctx.externalSignal.addEventListener('abort', onExternal);
    }
    // Sync span — busy recheck + dispatch stamp + fetch initiation, no
    // awaits: two slots can never pass the gate in the same tick (the
    // busy-flip race window and the same-ms dispatch collision both close).
    if (playbackBusy) {
        inflightTierC.delete(aborter);
        clearTimeout(timeout);
        if (ctx.externalSignal) ctx.externalSignal.removeEventListener('abort', onExternal);
        return { kind: 'busy' };
    }
    lastTierCDispatch = Date.now();
    let outcome: TierCOutcome | null = null;
    try {
        const resp = await fetch(url, { signal: controller.signal });
        if (resp.status === 503 || resp.status === 429) {
            // Retryable: server busy (per-message 429) or client offline —
            // reconnect/backoff requeues; never a session mark (spec edges
            // 2 & 19). Honor Retry-After when the server sent one.
            const ra = resp.headers?.get?.('retry-after');
            const raMs = ra != null && Number.isFinite(Number(ra)) && Number(ra) > 0
                ? Math.min(Number(ra) * 1000, 60_000)
                : undefined;
            outcome = { kind: 'retryable', ...(raMs !== undefined ? { retryAfterMs: raMs } : {}) };
            return outcome;
        }
        if (!resp.ok) {
            // 502 (no frame) / 504 (timeout) / 400 (zero-size) / others —
            // definitive for this session (spec edge 4 catch-all).
            // P2-3 fix (review): the attempt still ran ffmpeg against the
            // /stream input (up to max_bytes pulled through the pipe) —
            // charge a failure floor so the 30MB/min budget sees it. Without
            // this, ~20 failing cards ≈ 100MB/30min of unaccounted wire.
            // DIAG-FIX (P-B): the floor is now the full 5MB request cap —
            // the two observed 15s timeouts pulled 10-25MB each while being
            // charged 0.5MB.
            tierCSpend.push([Date.now(), THUMB_WIRE_FLOOR_STREAM_SRC]);
            outcome = { kind: 'failed' };
            return outcome;
        }
        const blob = await resp.blob();
        if (blob.size === 0) {
            outcome = { kind: 'failed' };
            return outcome;
        }
        // F2': charge the budget the REAL wire cost when the frame came from
        // the /stream input (backend X-Thumb-Source header). The JPEG blob
        // (2-8KB) under-counts by 2-3 orders of magnitude — a stream-sourced
        // seek pulls at least one Telegram chunk (~512KB minimum) through
        // the serialized download pipe. Old accounting: a 48-bucket pass
        // "spent" 118KB vs ~60-100MB real — the 30MB/min budget NEVER bound.
        // Floor applies only to stream-sourced frames; cache-sourced
        // (local-file) frames cost what the JPEG weighs.
        const srcHdr = resp.headers?.get?.('x-thumb-source');
        const wireCost = srcHdr === 'stream'
            ? Math.max(blob.size, THUMB_WIRE_FLOOR_STREAM_SRC)
            : blob.size;
        tierCSpend.push([Date.now(), wireCost]);
        // Duration discovery: /thumb ffprobes the container when the listing
        // had no duration (self-uploaded files) and reports X-Video-Duration.
        const durHdr = resp.headers?.get?.('x-video-duration');
        const dur = durHdr != null && Number.isFinite(Number(durHdr)) && Number(durHdr) > 1.0
            ? Number(durHdr)
            : undefined;
        const dataUrl = await new Promise<string>((resolve, reject) => {
            const fr = new FileReader();
            fr.onload = () => resolve(fr.result as string);
            fr.onerror = () => reject(fr.error);
            fr.readAsDataURL(blob);
        });
        // Persist via the backend command (atomic write + prune). STATIC
        // thumbs go through cmd_cache_video_thumb here; scrub BUCKETS
        // persist via persistScrubBucket in the scrub ok-path (F4).
        if (!ctx.scrub) {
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
        }
        outcome = { kind: 'ok', dataUrl, ...(dur !== undefined ? { duration: dur } : {}) };
        return outcome;
    } catch {
        if (externallyCancelled) {
            // Superseded by a newer bucket request — neither failure nor
            // busy; the caller already moved on.
            outcome = { kind: 'cancelled' };
            return outcome;
        }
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
        if (ctx.externalSignal) ctx.externalSignal.removeEventListener('abort', onExternal);
        // Pacing gap applies after real completions only — a busy/cancelled
        // abort never completed, so the next dispatch isn't punished.
        if (outcome?.kind !== 'busy' && outcome?.kind !== 'cancelled') {
            lastTierCCompletion = Date.now();
        }
    }
}

/** Test seam: drive the real fetchTierC directly (outcome classification). */
export function __fetchTierCForTests(ctx: TierCContext): Promise<TierCOutcome> {
    return fetchTierC(ctx);
}

/** Test seam: enqueue a STATIC-priority job (no '#s' lane tag) directly —
 * for priority-dispatch tests (hover jobs must outrank queued statics). */
export function __enqueueStaticForTests(key: string, run: () => Promise<void>): boolean {
    return enqueueGeneration(key, run);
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
        for (const key of [...scrubBuckets.keys()]) {
            if (key.startsWith(prefix)) scrubBuckets.delete(key);
        }
        for (const key of [...scrubCooldowns.keys()]) {
            if (key.startsWith(prefix)) scrubCooldowns.delete(key);
        }
        for (const key of [...durationProbeDead.keys()]) {
            if (key.startsWith(prefix)) durationProbeDead.delete(key);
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
    for (const key of [...scrubBuckets.keys()]) {
        if (key.startsWith(prefix)) scrubBuckets.delete(key);
    }
    for (const key of [...scrubCooldowns.keys()]) {
        if (key.startsWith(prefix)) scrubCooldowns.delete(key);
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
    scrubBuckets.delete(key);
    scrubCooldowns.delete(key);
}

// ─── Corrupt-JPEG in-place retry (spec edge 5: evict, one retry, tier-C) ─

/** Per-key callbacks fired by retryThumbFromTierC to remounted hooks. */
const retryTriggers = new Map<string, Set<() => void>>();

// ─── Per-card scrub bucket store (spec §2.5, frontend-P2) ────────────────
// Keyed by composite thumbKey — the keying invariant applies here too.
// Insertion-ordered Map = FIFO: cap enforced by deleting the OLDEST key.
// Survives card unmount (virtualizer remounts reuse buckets), wiped on
// documents-changed(folder) — buckets are content just like the static
// thumb.

const scrubBuckets = new Map<string, Map<number, string>>();
/** Scrub cooldown marks: key → kind-of-fail until timestamp. Per-kind
 * (spec edge 3 / frontend-P2): definitive failures cool down 30s;
 * retryable (429/503/network) honor Retry-After (default 1s).
 * `undefined`/expired = no cooldown. */
const scrubCooldowns = new Map<string, { until: number; definitive: boolean }>();

function bucketStore(key: string): Map<number, string> {
    let store = scrubBuckets.get(key);
    if (!store) {
        store = new Map();
        scrubBuckets.set(key, store);
    }
    return store;
}

/** LRU touch: re-insert the card's entry at the MRU end of the outer map. */
function touchScrubStore(key: string): void {
    const s = scrubBuckets.get(key);
    if (s) {
        scrubBuckets.delete(key);
        scrubBuckets.set(key, s);
    }
}

/** Store a bucket frame, enforcing per-card FIFO and the cross-card
 * LRU cap (P3-review: the outer map had no bound). */
function storeBucket(key: string, idx: number, dataUrl: string): void {
    const store = bucketStore(key);
    touchScrubStore(key);
    if (store.has(idx)) store.delete(idx);
    store.set(idx, dataUrl);
    while (store.size > SCRUB_BUCKET_STORE_CAP) {
        const oldest = store.keys().next().value as number;
        store.delete(oldest);
    }
    while (scrubBuckets.size > SCRUB_BUCKET_STORE_CARD_CAP) {
        // Evict the least-recently-used CARD's store (map insertion order
        // after touchScrubStore); never the key we just touched (it sits
        // at the MRU end).
        const lru = scrubBuckets.keys().next().value as string;
        scrubBuckets.delete(lru);
        scrubCooldowns.delete(lru);
    }
    // Progress bar: a frame became available (any source) — notify cards.
    fireProgressTriggers(key);
}

// ─── F4: disk persistence for scrub buckets ───────────────────────────────
// Bucket JPEGs persist to the same disk LRU as static thumbs (backend
// cmd_cache_scrub_bucket / cmd_get_scrub_buckets, `{folder}_{msg}_b{idx}.jpg`)
// so a restart rehydrates the preview instantly instead of refetching every
// frame at network cost. Hydration is one IPC per card per session.

/** Keys already hydrated from disk this session (one IPC per card). */
const diskHydratedKeys = new Set<string>();
/** Keys currently hydrating (dedupe concurrent hovers). */
const diskHydrating = new Set<string>();

/** Persist one bucket frame to the disk LRU (best-effort, fire-and-forget). */
function persistScrubBucket(folderId: number | null | undefined, messageId: number, idx: number, dataUrl: string): void {
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return;
    const b64 = dataUrl.slice(comma + 1);
    void invoke('cmd_cache_scrub_bucket', {
        messageId,
        folderId: folderId ?? null,
        bucketIdx: idx,
        jpegB64: b64,
    }).catch(() => { /* best-effort: disk full / vault-locked — session cache still works */ });
}

/** Hydrate the session bucket store from the disk LRU (once per key per
 * session). Returns a promise that settles when hydration is done (or
 * immediately when already hydrated/failed) — the caller may await it to
 * avoid racing the first display frame against the disk read. Network
 * fetches fill anything the disk doesn't have. */
function hydrateScrubBucketsFromDisk(key: string, folderId: number | null | undefined, messageId: number): Promise<void> {
    if (diskHydratedKeys.has(key) || diskHydrating.has(key)) {
        return Promise.resolve();
    }
    if (scrubBuckets.has(key) && (scrubBuckets.get(key)?.size ?? 0) > 0) {
        // Already populated this session — nothing to hydrate.
        diskHydratedKeys.add(key);
        return Promise.resolve();
    }
    diskHydrating.add(key);
    return invoke<Array<{ bucket_idx: number; data_url: string }>>('cmd_get_scrub_buckets', {
        messageId,
        folderId: folderId ?? null,
    }).then((entries) => {
        if (entries && entries.length > 0) {
            for (const e of entries) {
                // Don't clobber newer session frames (none expected here, but
                // the guard is free).
                if (!scrubBuckets.get(key)?.has(e.bucket_idx)) {
                    storeBucket(key, e.bucket_idx, e.data_url);
                }
            }
        }
    }).catch(() => { /* vault-locked / IPC failure — fall through to network */ })
    .finally(() => {
        diskHydrating.delete(key);
        diskHydratedKeys.add(key);
    });
}

/** Nearest cached bucket to `idx` (dim-then-exact's dim source); the exact
 * bucket itself is returned unchanged. -1 when the store is empty. */
function nearestBucket(key: string, idx: number): number {
    const store = scrubBuckets.get(key);
    if (!store || store.size === 0) return -1;
    if (store.has(idx)) return idx;
    // Map preserves insertion order, NOT numeric order — scan for nearest.
    let best = -1;
    let bestDist = Infinity;
    for (const b of store.keys()) {
        const d = Math.abs(b - idx);
        if (d < bestDist) {
            bestDist = d;
            best = b;
        }
    }
    return best;
}

/** Is scrub currently in cooldown for this key (and of which kind)? */
function scrubCooldownState(key: string): { active: boolean; definitive: boolean } {
    const c = scrubCooldowns.get(key);
    if (!c) return { active: false, definitive: false };
    if (Date.now() >= c.until) {
        scrubCooldowns.delete(key);
        return { active: false, definitive: false };
    }
    return { active: true, definitive: c.definitive };
}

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

// ─── The scrub hook (spec §2.5 "Scrub", Phase 3) ──────────────────────────

export interface ScrubDisplayState {
    /** null = show the static thumbnail (restored). */
    dataUrl: string | null;
    /** True while showing the DIMMED nearest bucket awaiting the exact. */
    dimmed: boolean;
    /** Bucket index of the currently displayed frame (evict target for
     * img onError); null when showing the static thumb. */
    bucketIdx: number | null;
    /** True while an exact-bucket fetch is in flight (per-video loading
     * cue for the hover-preview). */
    pending: boolean;
    /** True ONLY while a /thumb fetch is actually on the wire (network
     * fetch from Telegram dispatched, not yet settled). Distinct from
     * `pending` (dim-then-exact display state): disk hydration and
     * cached-bucket ticks are `pending` but not `netFetching`. */
    netFetching: boolean;
    /** Fraction of this card's preview frames that are AVAILABLE (session
     * store / disk hydration / network — any source), 0..1. Drives the
     * always-visible determinate top progress bar (user request 2026-09-10:
     * progress bar, not a loading cue — reflects cache completeness, not
     * network activity). Derived at the return site; never set directly. */
    progress?: number;
}

/** Scrub fetch aborters per card-key (latest-wins: a new bucket request
 * aborts the previous). Cleaned on unmount/restore. */
const scrubAborters = new Map<string, AbortController>();

// STORM FIX (Phase 2, 2026-09-09): module-level nonce-bump registry. The
// scrub fetch's staleness guard is a per-instance ref (fetchNonce); a
// module-level cancel (hover-end/unmount via cancelScrubJob) can't reach it
// directly. Mounted scrub hooks register their bump callback here; the bump
// discards DISPLAY updates for superseded fetches without hard-aborting the
// HTTP request (see cancelScrubJob).
const scrubNonceBumps = new Map<string, Set<() => void>>();
/** Defer-retry timers for scrub pacing retries, keyed `{cardKey}:{nonce}`
 * (per-instance nonce counters collide across cards). Cleared on
 * scrub-end/unmount so restores don't leave armed timers re-enqueueing. */
const pendingScrubRetries = new Map<string, ReturnType<typeof setTimeout>>();
/** Per-key callbacks resetting a mounted scrub hook's display to static
 * (fired by evictScrubBucket on corrupt bucket frames). */
const scrubResetTriggers = new Map<string, Set<() => void>>();
/** Per-key callbacks recomputing a card's frame-availability progress
 * (fired by storeBucket/evictScrubBucket — the store is module-level, so
 * instances learn about new frames only through these). */
const scrubProgressTriggers = new Map<string, Set<() => void>>();

function fireProgressTriggers(key: string): void {
    const set = scrubProgressTriggers.get(key);
    if (set) for (const fn of [...set]) fn();
}

function registerScrubReset(key: string, fn: () => void): () => void {
    let set = scrubResetTriggers.get(key);
    if (!set) {
        set = new Set();
        scrubResetTriggers.set(key, set);
    }
    set.add(fn);
    return () => {
        set!.delete(fn);
        if (set!.size === 0) scrubResetTriggers.delete(key);
    };
}

/** Abort + forget the in-flight scrub fetch for a key. */
export function cancelScrubJob(folderId: number | null | undefined, messageId: number): void {
    // STORM FIX (Phase 2, 2026-09-09): nonce-bump ONLY, no ctl.abort().
    // A hard abort kills the /thumb HTTP request mid-flight; the backend's
    // per-message in-flight marker then races the abort (429 livelock), and
    // any killed /stream fallback leaves <5MB fragments that force full
    // Telegram re-bootstraps. The fetch itself is cheap to let finish —
    // its frame lands in the session bucket store (still useful on
    // re-hover). The nonce bump discards the DISPLAY update, which is the
    // only thing hover-end actually needs to cancel.
    const key = thumbKey(folderId, messageId);
    const bumps = scrubNonceBumps.get(key);
    if (bumps) for (const fn of [...bumps]) fn();
    scrubAborters.delete(key);
}

/**
 * Drop one bucket from the store (scrub img onError: corrupt JPEG frame —
 * refetching the same bucket would loop, so drop it). Mounted scrub hooks
 * for this key get their display reset to static via scrubResetTriggers.
 */
export function evictScrubBucket(
    folderId: number | null | undefined,
    messageId: number,
    bucketIdx: number,
): void {
    const key = thumbKey(folderId, messageId);
    scrubBuckets.get(key)?.delete(bucketIdx);
    const set = scrubResetTriggers.get(key);
    if (set) for (const fn of [...set]) fn();
    // Progress bar: a frame went away (corrupt evict) — recompute.
    fireProgressTriggers(key);
}

/**
 * Hover auto-preview for one video card (user revision of Phase 3: glide-
 * scrub REPLACED by hover-to-preview).
 *
 * `onHoverStart()`: begin the auto-advance loop — the preview steps
 * through the video's buckets sequentially (0→47→0…, wrapping) on an
 * interval until the mouse leaves. Mouse POSITION is ignored (no glide
 * needed; the card IS a mini player while hovered). Frames fetch ahead
 * through the unified pool (300ms floor, latest-wins abort, no disk
 * write) and land in the SESSION-long bucket store — re-hovering any
 * video later is instant until the app closes.
 * `onScrubEnd()`: stop the loop + restore-to-static (mouseleave +
 * dragend + pointerdown). Cooldowns per kind; playback pause applies.
 */
export function useVideoScrub(
    file: TelegramFile,
    activeFolderId: number | null,
    enabled: boolean,
    staticReady: boolean,
): {
    scrub: ScrubDisplayState;
    handlers: {
        onHoverStart: () => void;
        onScrubEnd: () => void;
    };
} {
    const folderId = fileFolderId(file, activeFolderId);
    const key = thumbKey(folderId, file.id);
    // Duration discovery: when the listing had none (self-uploaded file),
    // /thumb's probe may land one mid-session — subscribe so canScrub and
    // the bucket math recompute reactively.
    const [discoveredDuration, setDiscoveredDuration] = useState<number | undefined>(() => discoveredDurations.get(key));
    useEffect(() => {
        if (!enabled) return;
        let set = durationSubscribers.get(key);
        if (!set) {
            set = new Set();
            durationSubscribers.set(key, set);
        }
        const fn = (d: number) => setDiscoveredDuration(d);
        set.add(fn);
        return () => {
            set!.delete(fn);
            if (set!.size === 0) durationSubscribers.delete(key);
        };
    }, [key, enabled]);
    const duration = file.duration ?? discoveredDuration;
    const canScrub = enabled && staticReady && scrubBucketCount(duration) > 0;

    const [display, setDisplay] = useState<ScrubDisplayState>({ dataUrl: null, dimmed: false, bucketIdx: null, pending: false, netFetching: false, progress: 0 });
    // Progress bar value: stored frames / total bucket count for this card.
    // Includes every source (network ok, disk hydration, session cache).
    const [progress, setProgress] = useState(0);
    const recomputeProgress = useCallback(() => {
        const n = scrubBucketCount(duration);
        if (n <= 0) { setProgress(0); return; }
        const have = scrubBuckets.get(key)?.size ?? 0;
        setProgress(Math.min(1, have / n));
    }, [duration, key]);
    // Progress bar recompute triggers (Bug-1 fix, 2026-09-10):
    // (1) subscribe to the module-level store — storeBucket/evict fire
    //     scrubProgressTriggers; without this the bar only updated on
    //     display swaps and sat stale at 0% on disk-cached cards;
    // (2) mount/recompute-identity changes (covers hydration settle);
    // (3) hydration completion (disk buckets land via a different path
    //     that calls setDisplay, but be explicit and cheap).
    useEffect(() => {
        recomputeProgress();
        let set = scrubProgressTriggers.get(key);
        if (!set) {
            set = new Set();
            scrubProgressTriggers.set(key, set);
        }
        set.add(recomputeProgress);
        return () => {
            set!.delete(recomputeProgress);
            if (set!.size === 0) scrubProgressTriggers.delete(key);
        };
    }, [key, recomputeProgress]);
    // The auto-advance loop's current bucket (display source of truth);
    // null = not hovering (static thumb shown).
    const [hoverBucket, setHoverBucket] = useState<number | null>(null);
    const fetchNonce = useRef(0);
    // Register this instance's nonce bump so module-level cancelScrubJob
    // can discard display updates without hard-aborting the fetch.
    useEffect(() => {
        const key = thumbKey(folderId, file.id);
        let set = scrubNonceBumps.get(key);
        if (!set) {
            set = new Set();
            scrubNonceBumps.set(key, set);
        }
        const bump = () => { fetchNonce.current++; };
        set.add(bump);
        return () => {
            set.delete(bump);
            if (set.size === 0) scrubNonceBumps.delete(key);
        };
    }, [folderId, file.id]);
    // The interval driving the auto-advance loop (null when idle).
    const loopTimer = useRef<ReturnType<typeof setInterval> | null>(null);
    // Hover-active flag: set on hover start, cleared SYNCHRONOUSLY on
    // scrub-end/reset — guards the hover-bucket effect against straggler
    // ticks whose setHoverBatch lands after the end call (React state
    // batching could otherwise fire requestBucket post-restore, leaving a
    // frame displayed after the mouse left).
    const hovering = useRef(false);
    // Auto-advance cadence: one bucket per tick. 48 buckets ≈ 29s per full
    // loop at 600ms — relaxed enough that the pool's 300ms floor keeps the
    // fetch pipeline ahead of the display.
    const HOVER_STEP_MS = 600;

    const stopLoop = useCallback(() => {
        if (loopTimer.current !== null) {
            clearInterval(loopTimer.current);
            loopTimer.current = null;
        }
    }, []);

    // Loop hygiene: never leak an interval across unmount/re-mount.
    useEffect(() => {
        return () => stopLoop();
    }, [stopLoop]);

    // Corrupt-bucket reset registration: evictScrubBucket fires these so
    // the display drops the broken frame instead of blanking the card.
    // Comprehensive reset: the loop STOPS (an in-flight pipeline feeding a
    // corrupt frame must not immediately re-populate the display), the
    // fetch aborts, and the next hover restarts the preview fresh.
    useEffect(() => {
        if (!enabled) return;
        return registerScrubReset(key, () => {
            hovering.current = false;
            stopLoop();
            fetchNonce.current++;
            cancelScrubJob(folderId, file.id);
            setHoverBucket(null);
            setDisplay({ dataUrl: null, dimmed: false, bucketIdx: null, pending: false, netFetching: false });
        });
    }, [key, enabled, folderId, file.id, stopLoop]);

    // Abort the in-flight scrub fetch + disarm defer-retry timers when the
    // card unmounts (spec §2.8: scrub abort on unmount).
    useEffect(() => {
        return () => {
            const prefix = `${key}:`;
            for (const [id, timer] of [...pendingScrubRetries.entries()]) {
                if (id.startsWith(prefix)) {
                    clearTimeout(timer);
                    pendingScrubRetries.delete(id);
                }
            }
            cancelScrubJob(folderId, file.id);
        };
    }, [key, folderId, file.id]);

    // (No cooldown-expiry watcher effect — lazy expiry in
    // scrubCooldownState() covers it, and an armed timer could delete a
    // NEWER cooldown set mid-flight. P3-review NIT.)

    // LOOKAHEAD PREFETCH (2026-09-11, user-reported lag fix): when the loop
    // serves a CACHED bucket instantly, use the idle per-card slot to fetch
    // the NEXT uncached bucket ahead of the loop's arrival — the first pass
    // over a partially-cached card then lags at most once per gap instead of
    // stalling at every uncached position for a 1-2.4s network round-trip.
    // Fetch-only: never touches the display; shares the per-card slot
    // (scrubAborters) so it can't collide with a display fetch; the ok-path
    // stores + persists exactly like the display fetch.
    const prefetchBucket = useCallback((idx: number) => {
        if (duration === undefined) return;
        const n = scrubBucketCount(duration);
        if (idx < 0 || idx >= n) return;
        if (scrubAborters.has(key)) return;       // slot busy — display fetch wins
        if (scrubBuckets.get(key)?.has(idx)) return; // already cached
        const cd = scrubCooldownState(key);
        if (cd.active) return;                     // in failure cooldown — don't hammer
        const ctl = new AbortController();
        scrubAborters.set(key, ctl);
        // CRITICAL (slot-freedom test catch, 2026-09-11): do NOT bump
        // fetchNonce — that nonce invalidates in-flight DISPLAY fetches
        // (their settle writes get discarded as stale). A lookahead
        // prefetch must be invisible to the display pipeline; staleness
        // for it is simply "did the store already get this bucket".
        const nonce = fetchNonce.current; // read-only snapshot for the job key
        const jobKey = `${key}#s${idx}#${nonce}#p`;
        for (let i = genQueue.length - 1; i >= 0; i--) {
            // Prune only OTHER prefetch jobs (latest-wins among prefetches);
            // never drop a queued display fetch — the loop is waiting on it.
            if (genQueue[i].key.startsWith(`${key}#s`) && genQueue[i].key.endsWith('#p')) {
                genQueue.splice(i, 1);
            }
        }
        const attempt = async (): Promise<void> => {
            const outcome = await fetchTierC({
                folderId,
                messageId: file.id,
                duration,
                seekTime: scrubBucketTime(duration, idx),
                externalSignal: ctl.signal,
                scrub: true,
            });
            if (outcome.kind === 'ok') {
                storeBucket(key, idx, outcome.dataUrl);
                persistScrubBucket(folderId, file.id, idx, outcome.dataUrl);
            }
            // No display writes — the loop's own requestBucket handles
            // display when it arrives at this bucket (it'll be cached).
            if (outcome.kind === 'defer') {
                // Lookahead is opportunistic: never retry-loop a deferred
                // prefetch (the loop's own fetch path owns retries).
                return;
            }
        };
        const guardedAttempt = async (): Promise<void> => {
            try { await attempt(); } finally {
                if (scrubAborters.get(key) === ctl) scrubAborters.delete(key);
            }
        };
        enqueueGeneration(jobKey, guardedAttempt);
    }, [key, folderId, file.id, duration]);

    const requestBucket = useCallback((idx: number) => {
        if (duration === undefined) return;
        const n = scrubBucketCount(duration);
        if (n <= 0) return;
        // `duration` here is the effective one (listing ?? discovered).

        // Auto-advance cadence is cooperative, NOT superseding: the backend
        // serializes /thumb per message (429 + in-flight marker until the
        // ffmpeg settles). Aborting each tick's fetch to supersede the last
        // one livelocks against that marker (abort races the marker clear;
        // every subsequent tick eats 429 → cooldown → repeat — observed
        // live). So: only supersede when a fetch for a DIFFERENT bucket is
        // actually in flight AND the loop has moved on; sequential prefetch
        // (same pace as display) lets each fetch complete. Hover-end still
        // aborts hard.
        if (scrubAborters.has(key)) return; // a fetch for this card is already in flight — the loop will re-request the bucket it lands on
        // Dim-then-exact (spec §2.5): nearest cached bucket shows instantly
        // at 40% dim + blur while the exact bucket is pending; if the exact
        // is already cached, show it un-dimmed immediately. This display
        // happens BEFORE the cooldown gate (P3-review: cached regions must
        // stay scrubbable even while fetches for this card are in a failure
        // cooldown — no dead scrub over cached content).
        const exact = scrubBuckets.get(key)?.get(idx);
        const near = nearestBucket(key, idx);
        if (exact !== undefined) {
            setDisplay((prev) => ({ ...prev, dataUrl: exact, dimmed: false, bucketIdx: idx, pending: false }));
        } else {
            // No exact bucket yet: dim the nearest if cached, and mark
            // pending either way (a fetch is about to go out).
            setDisplay((prev) => {
                if (near >= 0) {
                    const nearUrl = scrubBuckets.get(key)?.get(near);
                    if (nearUrl !== undefined) {
                        return { ...prev, dataUrl: nearUrl, dimmed: true, bucketIdx: near, pending: true };
                    }
                }
                return { ...prev, dataUrl: null, dimmed: false, bucketIdx: null, pending: true };
            });
        }
        if (exact !== undefined) return; // nothing to fetch

        // Cooldown gate (per-kind, spec edge 3 / frontend-P2) — fetch-side
        // only: cached buckets above display regardless of cooldown state.
        const cd = scrubCooldownState(key);
        if (cd.active) return;

        // Claim the per-card fetch slot ONLY now — a real fetch is about to
        // be enqueued (its finally-guard releases the slot on every exit).
        // Claiming before the cached-bucket/cooldown early-returns above
        // STICKS the slot forever: those returns never enqueue anything,
        // so the finally never runs, and every later tick trips the guard.
        // Symptom: preview freezes on one frame after any tick lands on a
        // cached bucket — i.e. every re-hover of an already-hovered card.
        const ctl = new AbortController();
        scrubAborters.set(key, ctl);
        const nonce = ++fetchNonce.current;

        // Fetch the exact bucket through the unified pool (scrub mode).
        // Job key carries a nonce: the pool's key-dedupe would otherwise
        // drop this request while a sibling job (static generation or an
        // aborted prior bucket for the same card) is still in flight.
        const scrubJobKey = `${key}#s${idx}#${nonce}`;
        // Prune superseded scrub jobs still QUEUED for this card (latest-
        // wins; in-flight ones settle via their aborted signal).
        for (let i = genQueue.length - 1; i >= 0; i--) {
            if (genQueue[i].key.startsWith(`${key}#s`)) genQueue.splice(i, 1);
        }
        const attempt = async (): Promise<void> => {
            const outcome = await fetchTierC({
                folderId,
                messageId: file.id,
                duration,
                seekTime: scrubBucketTime(duration, idx),
                externalSignal: ctl.signal,
                scrub: true,
            });
            // F1: STORE the frame before any staleness guard. The transfer
            // was fully paid; the bucket belongs to the CARD, not to this
            // hover — a frame landing after scrub-end (or superseded by a
            // later bucket) still populates the session cache so the next
            // hover serves it instantly (was: discarded on nonce mismatch,
            // ~2 duplicate refetches per long-video session observed live).
            if (outcome.kind === 'ok') {
                storeBucket(key, idx, outcome.dataUrl);
                // F4: persist to the disk LRU (survives restarts). Best-effort.
                persistScrubBucket(folderId, file.id, idx, outcome.dataUrl);
            }
            // Stale response: a newer bucket request or scrub-end superseded
            // this one — apply nothing to the DISPLAY (cache above is kept).
            if (nonce !== fetchNonce.current) return;
            if (ctl.signal.aborted) return;
            switch (outcome.kind) {
                case 'ok':
                    scrubCooldowns.delete(key);
                    if (outcome.duration !== undefined) {
                        // Only adopt when the listing had nothing better —
                        // a real DocumentAttributeVideo duration wins.
                        if (file.duration == null && discoveredDurations.get(key) == null) {
                            publishDiscoveredDuration(key, outcome.duration);
                        }
                    }
                    setDisplay((prev) => ({ ...prev, dataUrl: outcome.dataUrl, dimmed: false, bucketIdx: idx, pending: false }));
                    return;
                case 'defer': {
                    // Pacing floor not met yet — retry via the POOL (never
                    // call attempt() directly: the unified ≤2 cap must hold
                    // for scrub retries too, or two cards' defer timers can
                    // stack 4 concurrent fetches).
                    const retryDelay = Math.max(50, outcome.dueAt - Date.now());
                    const retryId = `${key}:${nonce}`;
                    const retryTimer = setTimeout(() => {
                        pendingScrubRetries.delete(retryId);
                        if (nonce !== fetchNonce.current || ctl.signal.aborted) return;
                        // P2-1 fix (review): run the GUARDED attempt so the
                        // netFetching progress line stays lit for defer-retries
                        // (raw attempt ran the wire fetch with the line off).
                        enqueueGeneration(`${key}#s${idx}#${nonce}#r`, guardedAttempt);
                    }, retryDelay);
                    pendingScrubRetries.set(retryId, retryTimer);
                    return;
                }
                case 'busy':
                    // Playback started mid-scrub — yield the display back to
                    // the static thumb (spec §0 "Yield to playback").
                    setDisplay({ dataUrl: null, dimmed: false, bucketIdx: null, pending: false, netFetching: false });
                    setHoverBucket(null);
                    return;
                case 'retryable':
                    // Restore static (P3-review: the dimmed wrong-position
                    // frame must not stay stuck when the fetch gives up) and
                    // cool down honoring the server's Retry-After.
                    setDisplay({ dataUrl: null, dimmed: false, bucketIdx: null, pending: false, netFetching: false });
                    scrubCooldowns.set(key, {
                        until: Date.now() + (outcome.retryAfterMs ?? SCRUB_RETRY_COOLDOWN_MS),
                        definitive: false,
                    });
                    return;
                case 'failed':
                    setDisplay({ dataUrl: null, dimmed: false, bucketIdx: null, pending: false, netFetching: false });
                    scrubCooldowns.set(key, { until: Date.now() + SCRUB_FAIL_COOLDOWN_MS, definitive: true });
                    return;
                case 'cancelled':
                    return; // superseded by a newer request
            }
        };
        // Cooperative-cadence cleanup: free the per-card fetch slot when
        // this request settles (ok/defer/retryable/failed/cancelled ALL
        // pass through here after the await) — the in-flight guard in
        // requestBucket would otherwise block every future request.
        const settled = attempt;
        const guardedAttempt = async (): Promise<void> => {
            // netFetching: TRUE for the whole dispatch→settle window (the
            // timer re-enqueue path runs this too, so defer-retries keep
            // the line lit). Cleared in the finally on EVERY exit.
            setDisplay((prev) => (prev.netFetching ? prev : { ...prev, netFetching: true }));
            try {
                await settled();
            } finally {
                setDisplay((prev) => (prev.netFetching ? { ...prev, netFetching: false } : prev));
                // Only clear OUR controller (a newer request may have
                // replaced the slot after a hard cancel).
                if (scrubAborters.get(key) === ctl) scrubAborters.delete(key);
            }
        };
        enqueueGeneration(scrubJobKey, guardedAttempt);
    }, [key, folderId, file.id, duration]);

    const onHoverStart = useCallback(() => {
        if (!canScrub) return;
        if (duration === undefined) return;
        const n = scrubBucketCount(duration);
        if (n <= 0) return;
        // Already looping — nothing to do.
        if (loopTimer.current !== null) return;
        // F4: rehydrate from the disk LRU on the first hover of the session,
        // AWAITED before the first step so disk-cached frames display
        // instantly instead of losing a race to a network fetch of the same
        // bucket (no-op once hydrated; session cache takes precedence).
        hovering.current = true;
        void hydrateScrubBucketsFromDisk(key, folderId, file.id).finally(() => {
            // Re-check: the hover may have ended while hydrating.
            if (!hovering.current) return;
            if (loopTimer.current !== null) return; // loop already running
            const n2 = scrubBucketCount(duration);
            if (n2 <= 0) return;
            setHoverBucket(0);
            loopTimer.current = setInterval(() => {
                setHoverBucket((prev) => (prev === null ? 0 : (prev + 1) % n2));
            }, HOVER_STEP_MS);
        });
    }, [canScrub, duration]);

    const onScrubEnd = useCallback(() => {
        // Restore-to-static (mouseleave + dragend + pointerdown all route
        // here): stop the loop, disarm retry timers, abort in-flight.
        hovering.current = false;
        stopLoop();
        fetchNonce.current++;
        // Disarm THIS card's defer-retry timers + abort the in-flight fetch.
        const prefix = `${key}:`;
        for (const [id, timer] of [...pendingScrubRetries.entries()]) {
            if (id.startsWith(prefix)) {
                clearTimeout(timer);
                pendingScrubRetries.delete(id);
            }
        }
        cancelScrubJob(folderId, file.id);
        setHoverBucket(null);
        setDisplay({ dataUrl: null, dimmed: false, bucketIdx: null, pending: false, netFetching: false });
    }, [key, folderId, file.id, stopLoop]);

    // Hover-bucket effect: fetch/display each bucket as the loop advances.
    // The `hovering` ref gates stragglers: a tick's setHoverBucket landing
    // after scrub-end (state batching) must NOT re-arm a fetch.
    useEffect(() => {
        if (!canScrub || hoverBucket === null) return;
        if (!hovering.current) return;
        requestBucket(hoverBucket);
        // LOOKAHEAD: current bucket cached (instant display) → prefetch the
        // next uncached bucket ahead of the loop. Scan up to LOOKAHEAD_MAX
        // positions ahead; the per-card slot guard naturally limits to one
        // in-flight prefetch at a time.
        const LOOKAHEAD_MAX = 3;
        const n = scrubBucketCount(duration);
        if (n > 0 && scrubBuckets.get(key)?.has(hoverBucket)) {
            let prefetched = 0;
            for (let ahead = 1; ahead <= LOOKAHEAD_MAX && prefetched < 1; ahead++) {
                const next = (hoverBucket + ahead) % n;
                if (!scrubBuckets.get(key)?.has(next)) {
                    prefetchBucket(next);
                    prefetched++;
                }
            }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [hoverBucket, canScrub]);

    // Progress bar semantics (user decision 2026-09-10): while HOVERING the
    // bar tracks the LOOP POSITION — (current bucket + 1) / total — so it
    // progresses with the frames and wraps when the loop restarts. When not
    // hovering it rests on cache-completeness (available frames / total).
    const nBuckets = scrubBucketCount(duration);
    const loopProgress = hoverBucket !== null && nBuckets > 0
        ? Math.min(1, (hoverBucket + 1) / nBuckets)
        : progress;
    return { scrub: { ...display, progress: loopProgress }, handlers: { onHoverStart, onScrubEnd } };
}

export interface VideoCardThumbState {
    status: ThumbStatus;
    dataUrl?: string;
    /** Effective duration: the listing's, else the container-probed one
     * discovered by /thumb's ffprobe (self-uploaded files have no
     * DocumentAttributeVideo → listing says null). */
    duration?: number;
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
    // Discovered-duration adoption: when /thumb's ffprobe lands a duration
    // for a listing-null file, re-render with it (badge + scrub unlock).
    const [discoveredDuration, setDiscoveredDuration] = useState<number | undefined>(() => discoveredDurations.get(key));
    useEffect(() => {
        if (!enabled) return;
        let set = durationSubscribers.get(key);
        if (!set) {
            set = new Set();
            durationSubscribers.set(key, set);
        }
        const fn = (d: number) => setDiscoveredDuration(d);
        set.add(fn);
        return () => {
            set!.delete(fn);
            if (set!.size === 0) durationSubscribers.delete(key);
        };
    }, [key, enabled]);

    // Effective duration: the listing's own value wins; discovered fills
    // the null-listing gap (self-uploaded videos).
    const effectiveDuration = file.duration ?? discoveredDuration;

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
            // Even a failed thumb can still learn its duration — the probe
            // path is independent of thumbnail generation entirely.
            if (effectiveDuration === undefined) {
                enqueueDurationProbe(folderId, file.id);
            }
            return;
        }
        const cached = memCacheGet(key);
        if (cached !== undefined) {
            setState({ status: 'ready', dataUrl: cached });
            // Duration bootstrap (listing gap): a cache-served card never
            // touches /thumb, so a self-uploaded video would never learn
            // its duration. Fire the DEDICATED /duration probe (cheap
            // ffprobe header read — decoupled from thumbnail generation,
            // pacing, and its failure marks) when the listing gave none
            // and no discovery has landed yet.
            if (effectiveDuration === undefined) {
                enqueueDurationProbe(folderId, file.id);
            }
            return;
        }
        setState({ status: 'generating' });
        ensureDocListener();
        // STORM FIX (Phase 2, 2026-09-09): NO first-time duration probe.
        // /thumb's ok-path already publishes the container-probed duration
        // (same ffprobe pass — zero extra bytes). Firing the dedicated
        // /duration probe concurrently was the request pair that fed the
        // cold-open download storm. The dedicated probe remains for the
        // cache-served and failed paths below (no /thumb fetch happens
        // there, so the duration would otherwise never land).

        // The full generation attempt, re-runnable: deferrals (pacing,
        // budget, playback, retryable 503/429) re-schedule THIS closure
        // without holding a pool slot.
        const attempt = async (): Promise<void> => {
            const settle = (s: VideoCardThumbState) => publishSettle(key, s);

            const runTierC = async (): Promise<void> => {
                const outcome = await fetchTierC({
                    folderId,
                    messageId: file.id,
                    // Effective duration: enables the backend's seek clamp
                    // on repeat generations once a probe has landed one.
                    duration: effectiveDuration,
                });
                switch (outcome.kind) {
                    case 'ok':
                        memCacheSet(key, outcome.dataUrl);
                        retryCounts.delete(key);
                        forceTierC.delete(key);
                        failRecoveryCounts.delete(key);
                        if (outcome.duration !== undefined && file.duration == null) {
                            // Listing had no duration (self-uploaded file):
                            // adopt the container-probed one. The card's
                            // duration-subscriber re-renders the chip and
                            // scrub unlocks.
                            publishDiscoveredDuration(key, outcome.duration);
                        }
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
                        scheduleRequeue(key, outcome.retryAfterMs ?? TIER_C_RETRY_DELAY_MS, attempt);
                        settle({ status: 'generating' });
                        return;
                    }
                    case 'failed': {
                        // Recovery ladder (user QA: a first-time fetch failure
                        // was session-permanent — no retries). Definitive
                        // failures now retry on a bounded backoff schedule
                        // (30s, 60s, 120s); only after 3 failed recovery
                        // attempts does the card settle to 'failed' for the
                        // session. A remount re-arms the ladder.
                        const n = (failRecoveryCounts.get(key) ?? 0) + 1;
                        if (n > 3) {
                            failRecoveryCounts.delete(key);
                            failedKeys.add(key);
                            settle({ status: 'failed' });
                            return;
                        }
                        failRecoveryCounts.set(key, n);
                        const delayMs = 30_000 * Math.pow(2, n - 1); // 30s, 60s, 120s
                        scheduleRequeue(key, delayMs, attempt);
                        settle({ status: 'generating' });
                        return;
                    }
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

    return { ...state, ...(effectiveDuration !== undefined ? { duration: effectiveDuration } : {}) };
}

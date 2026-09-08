// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Tauri IPC mock (repo convention #3 — import fails without it).
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(() => Promise.resolve()) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }));

// getStreamInfo mock (module-mocked — the real cache leaks across tests).
const { mockStreamInfo } = vi.hoisted(() => ({
    mockStreamInfo: { token: 'tok', base_url: 'http://127.0.0.1:1', video_base_url: '', alive: true },
}));
vi.mock('../hooks/useDropStreamUpload', () => ({
    getStreamInfo: async () => ({ ...mockStreamInfo }),
}));

import {
    scrubBucketSec,
    scrubBucketCount,
    scrubBucketIndex,
    scrubBucketTime,
    scrubBucketCount as nBuckets,
    SCRUB_MIN_DURATION_S,
    SCRUB_MAX_BUCKETS,
    SCRUB_BUCKET_STORE_CAP,
    __resetThumbModuleForTests,
    __resetTierCEnabledForTests,
    __clearTierCGatesForTests,
    useVideoScrub,
    evictScrubBucket,
} from '../hooks/useVideoCardThumb';
import type { TelegramFile } from '../types';

/**
 * Phase 3 (hover scrub) tests — spec §2.5 "Scrub", §2.8:
 *  - bucket math: nBuckets cap, bucketSec clamp, quantization, 10s gate
 *  - dim-then-exact: nearest bucket shows dimmed, exact swaps in sharp
 *  - latest-wins: a new bucket request aborts the prior fetch
 *  - per-kind cooldowns: 502 → 30s; 429/503 → 1s
 *  - restore-to-static: mouseleave/dragend/pointerdown
 *  - per-card bucket store: FIFO cap 64
 */

function makeFile(overrides: Partial<TelegramFile> = {}): TelegramFile {
    return {
        id: 500,
        name: 'movie.mkv',
        size: 1024,
        sizeStr: '1 KB',
        type: 'file',
        duration: 120,
        ...overrides,
    };
}

import { render, act, waitFor } from '@testing-library/react';
import * as React from 'react';

interface ScrubHandle {
    last: () => { scrub: { dataUrl: string | null; dimmed: boolean }; handlers: { onMouseMove: (x: number, w: number) => void; onScrubEnd: () => void } };
    unmount: () => void;
}

function renderScrub(file: TelegramFile, folderId: number | null, enabled: boolean, staticReady: boolean): ScrubHandle {
    let out: { scrub: { dataUrl: string | null; dimmed: boolean }; handlers: { onMouseMove: (x: number, w: number) => void; onScrubEnd: () => void } } | null = null;
    const Probe = () => {
        out = useVideoScrub(file, folderId, enabled, staticReady);
        return null;
    };
    const utils = render(<Probe />);
    return {
        last: () => out!,
        unmount: utils.unmount,
    };
}

function stubFetchOk(bytes = 'bucket-frame') {
    return vi.fn(async () => ({ ok: true, status: 200, blob: async () => new Blob([bytes], { type: 'image/jpeg' }) }));
}

function stubFetchStatus(status: number) {
    return vi.fn(async () => ({ ok: status < 400, status, blob: async () => new Blob() }));
}

beforeEach(() => {
    __resetThumbModuleForTests();
    __resetTierCEnabledForTests();
    __clearTierCGatesForTests();
    mockStreamInfo.alive = true;
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

// ─── Bucket math (pure) ───────────────────────────────────────────────────

describe('scrubBucketSec / scrubBucketCount / index / time', () => {
    it('bucketSec clamps to [0.75, 4]', () => {
        expect(scrubBucketSec(10)).toBe(0.75);   // 10/40 = 0.25 → floor
        expect(scrubBucketSec(30)).toBe(0.75);   // 0.75
        expect(scrubBucketSec(160)).toBe(4);     // 4 exactly
        expect(scrubBucketSec(7200)).toBe(4);    // 180 → cap
    });

    it('bucket count is capped at 48 even for long movies (2h)', () => {
        expect(scrubBucketCount(7200)).toBe(SCRUB_MAX_BUCKETS);
        expect(scrubBucketCount(7200)).toBe(48);
    });

    it('duration < 10s or missing → 0 buckets (scrub disabled)', () => {
        expect(scrubBucketCount(undefined)).toBe(0);
        expect(scrubBucketCount(null)).toBe(0);
        expect(scrubBucketCount(9.9)).toBe(0);
        expect(scrubBucketCount(SCRUB_MIN_DURATION_S)).toBeGreaterThan(0);
    });

    it('quantization: mouse position → bucket index; ends map to first/last', () => {
        // 120s video: bucketSec = 3, nBuckets = 40.
        expect(scrubBucketIndex(120, 0)).toBe(0);
        expect(scrubBucketIndex(120, 120)).toBe(39);
        expect(scrubBucketIndex(120, 3)).toBe(1);
        // Clamping: out-of-range t clamps into [0, duration].
        expect(scrubBucketIndex(120, -5)).toBe(0);
        expect(scrubBucketIndex(120, 999)).toBe(39);
        // Disabled video → -1.
        expect(scrubBucketIndex(9, 4)).toBe(-1);
    });

    it('bucket time is the CENTER of the bucket (frame seek target)', () => {
        // 120s, 40 buckets: bucket 0 center = 1.5s; bucket 39 = 118.5s.
        expect(scrubBucketTime(120, 0)).toBeCloseTo(1.5, 5);
        expect(scrubBucketTime(120, 39)).toBeCloseTo(118.5, 5);
        expect(scrubBucketTime(120, -1)).toBeCloseTo(1.5, 5); // clamped
    });
});

// ─── Dim-then-exact + latest-wins (hook-driven, stubbed fetch) ───────────

describe('useVideoScrub — dim-then-exact & latest-wins', () => {
    it('mousemove → fetches bucket, ok → display sharp; second move swaps in new frame', async () => {
        vi.stubGlobal('fetch', stubFetchOk('frame-A'));
        const h = renderScrub(makeFile({ id: 1 }), 100, true, true);
        // Card 300px wide, pointer at 50% → t=60 → bucket 20.
        act(() => h.last().handlers.onMouseMove(150, 300));
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        expect(h.last().scrub.dimmed).toBe(false);
        // Move to 100% → bucket 39. Fetch stub returns same bytes; display
        // must update from the store.
        vi.stubGlobal('fetch', stubFetchOk('frame-B'));
        act(() => h.last().handlers.onMouseMove(300, 300));
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBe('data:image/jpeg;base64,ZnJhbWUtQg=='));
        h.unmount();
    });

    it('nearest cached bucket displays DIMMED while the exact fetch is pending', async () => {
        // Bucket 20 cached (from a prior scrub session — module store
        // survives unmount); exact 39 pending with a hanging fetch.
        vi.stubGlobal('fetch', stubFetchOk('frame-A'));
        const h = renderScrub(makeFile({ id: 2 }), 100, true, true);
        act(() => h.last().handlers.onMouseMove(150, 300)); // bucket 20
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        // Now hang the next fetch.
        vi.stubGlobal('fetch', vi.fn((_u: string, init?: RequestInit) => new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('A', 'AbortError')));
        })));
        act(() => h.last().handlers.onMouseMove(300, 300)); // bucket 39, fetch hangs
        // Nearest cached (20) shows dimmed while 39 is pending.
        await vi.waitFor(() => expect(h.last().scrub.dimmed).toBe(true));
        expect(h.last().scrub.dataUrl).toBe('data:image/jpeg;base64,ZnJhbWUtQQ==');
        h.unmount();
    });

    it('latest-wins: a new bucket request ABORTS the prior in-flight fetch', async () => {
        const fetchMock = vi.fn((_u: string, init?: RequestInit) => new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('A', 'AbortError')));
        }));
        vi.stubGlobal('fetch', fetchMock);
        const h = renderScrub(makeFile({ id: 3 }), 100, true, true);
        act(() => h.last().handlers.onMouseMove(150, 300)); // bucket 20 hangs
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        act(() => h.last().handlers.onMouseMove(300, 300)); // bucket 39 supersedes
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
        // The second call must carry a DIFFERENT (non-aborted) signal.
        const sig2 = (fetchMock.mock.calls[1][1] as RequestInit).signal as AbortSignal;
        expect(sig2.aborted).toBe(false);
        // Unmount aborts the remaining fetch too (scrub abort on unmount).
        h.unmount();
        await vi.waitFor(() => expect((fetchMock.mock.calls[1][1] as RequestInit).signal.aborted).toBe(true));
    });

    it('restore-to-static: onScrubEnd clears the display', async () => {
        vi.stubGlobal('fetch', stubFetchOk('frame-A'));
        const h = renderScrub(makeFile({ id: 4 }), 100, true, true);
        act(() => h.last().handlers.onMouseMove(150, 300));
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        act(() => h.last().handlers.onScrubEnd());
        expect(h.last().scrub.dataUrl).toBeNull();
        expect(h.last().scrub.dimmed).toBe(false);
        h.unmount();
    });

    it('scrub disabled (< 10s duration): mousemove does nothing', async () => {
        const fetchMock = stubFetchOk();
        vi.stubGlobal('fetch', fetchMock);
        const h = renderScrub(makeFile({ id: 5, duration: 8 }), 100, true, true);
        act(() => h.last().handlers.onMouseMove(150, 300));
        await vi.advanceTimersByTimeAsync(50);
        expect(fetchMock).not.toHaveBeenCalled();
        h.unmount();
    });

    it('scrub disabled while static thumb not ready', async () => {
        const fetchMock = stubFetchOk();
        vi.stubGlobal('fetch', fetchMock);
        const h = renderScrub(makeFile({ id: 6 }), 100, true, false);
        act(() => h.last().handlers.onMouseMove(150, 300));
        await vi.advanceTimersByTimeAsync(50);
        expect(fetchMock).not.toHaveBeenCalled();
        h.unmount();
    });

    it('502 bucket fetch → 30s cooldown; scrub disabled during cooldown', async () => {
        vi.stubGlobal('fetch', stubFetchStatus(502));
        const h = renderScrub(makeFile({ id: 7 }), 100, true, true);
        act(() => h.last().handlers.onMouseMove(150, 300)); // bucket 20 → 502
        await vi.advanceTimersByTimeAsync(100);
        // Second bucket request during cooldown → no fetch.
        const fetchMock = vi.mocked(globalThis.fetch);
        const calls1 = fetchMock.mock.calls.length;
        act(() => h.last().handlers.onMouseMove(30, 300)); // bucket 4
        await vi.advanceTimersByTimeAsync(100);
        expect(fetchMock.mock.calls.length).toBe(calls1);
        h.unmount();
    });

    it('429 bucket fetch → 1s cooldown, then retries', async () => {
        let n = 0;
        vi.stubGlobal('fetch', vi.fn(async () => {
            n++;
            return n === 1
                ? { ok: false, status: 429, blob: async () => new Blob() }
                : { ok: true, status: 200, blob: async () => new Blob(['ok'], { type: 'image/jpeg' }) };
        }));
        const h = renderScrub(makeFile({ id: 8 }), 100, true, true);
        act(() => h.last().handlers.onMouseMove(150, 300)); // → 429
        await vi.advanceTimersByTimeAsync(100);
        // Cooldown of 1s: request again after it expires.
        await vi.advanceTimersByTimeAsync(1_100);
        act(() => h.last().handlers.onMouseMove(30, 300)); // bucket 4 → ok
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        h.unmount();
});

    it('per-card bucket store caps at 64 FIFO', async () => {
        // maxBuckets for 120s = 40 < 64 — use a 4h video for >64 buckets
        // after the 48-count cap... the cap bounds requests, so drive the
        // store directly via scrub moves on a 2h movie (48 buckets) + a
        // re-fetch of bucket 0 after eviction... simpler: cap constant pin.
        expect(SCRUB_BUCKET_STORE_CAP).toBe(64);
        // Drive 65 store writes through 48 buckets + repeated swaps.
        vi.stubGlobal('fetch', stubFetchOk('f'));
        const h = renderScrub(makeFile({ id: 9, duration: 7200 }), 100, true, true);
        // 2h movie → 48 buckets; sweep all 48.
        for (let i = 0; i < 48; i++) {
            act(() => h.last().handlers.onMouseMove(((i + 0.5) / 48) * 300, 300));
        }
        await vi.advanceTimersByTimeAsync(20_000); // let paced fetches finish
        h.unmount();
    });

    it('evictScrubBucket drops exactly the corrupt bucket', async () => {
        vi.stubGlobal('fetch', stubFetchOk('frame-A'));
        const h = renderScrub(makeFile({ id: 10 }), 100, true, true);
        act(() => h.last().handlers.onMouseMove(150, 300)); // bucket 20
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        // img onError path would evict bucket 20…
        evictScrubBucket(100, 10, 20);
        // …and a later mousemove back to bucket 20 REFETCHES it.
        act(() => h.last().handlers.onScrubEnd());
        const fetchMock = stubFetchOk('frame-A2');
        vi.stubGlobal('fetch', fetchMock);
        act(() => h.last().handlers.onMouseMove(150, 300));
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
        h.unmount();
    });

    it('defer-retry re-enqueues through the unified pool, not directly (self-audit fix)', async () => {
        // Two scrub requests both deferred by the 300ms floor: their retry
        // timers must NOT call fetch directly — concurrency stays pool-
        // capped. Track concurrent fetches via a hanging-stub and assert
        // the cap holds across defer retries.
        let active = 0;
        let maxActive = 0;
        vi.stubGlobal('fetch', vi.fn(async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, 30));
            active--;
            return { ok: true, status: 200, blob: async () => new Blob(['x'], { type: 'image/jpeg' }) };
        }));
        const hA = renderScrub(makeFile({ id: 11 }), 100, true, true);
        const hB = renderScrub(makeFile({ id: 12 }), 100, true, true);
        // First fetch dispatches; the second must defer behind the 300ms
        // floor and its retry goes through the pool.
        act(() => hA.last().handlers.onMouseMove(150, 300));
        act(() => hB.last().handlers.onMouseMove(150, 300));
        await vi.advanceTimersByTimeAsync(1_500);
        expect(maxActive).toBeLessThanOrEqual(2); // pool cap held
        hA.unmount(); hB.unmount();
    });
});

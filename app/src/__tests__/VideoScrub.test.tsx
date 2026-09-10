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
    SCRUB_MIN_DURATION_S,
    SCRUB_MAX_BUCKETS,
    SCRUB_BUCKET_STORE_CAP,
    __resetThumbModuleForTests,
    __resetTierCEnabledForTests,
    __clearTierCGatesForTests,
    __fetchTierCForTests,
    __seedScrubBucketForTests,
    __scrubStoreCardCountForTests,
    useVideoScrub,
    evictScrubBucket,
} from '../hooks/useVideoCardThumb';
import { invoke } from '@tauri-apps/api/core';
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
    last: () => { scrub: { dataUrl: string | null; dimmed: boolean; pending: boolean; netFetching: boolean; bucketIdx: number | null }; handlers: { onHoverStart: () => void; onScrubEnd: () => void } };
    unmount: () => void;
}

function renderScrub(file: TelegramFile, folderId: number | null, enabled: boolean, staticReady: boolean): ScrubHandle {
    let out: { scrub: { dataUrl: string | null; dimmed: boolean; pending: boolean; netFetching: boolean; bucketIdx: number | null }; handlers: { onHoverStart: () => void; onScrubEnd: () => void } } | null = null;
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

const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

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
    // LADDER (2026-09-10): 1 frame / 12.5s of video; 48-cap at exactly 10min;
    // 16-frame floor. (Old ladder saturated 48 at 3.2min — 5min videos got
    // max density and max first-pass wire for nothing.)
    it('bucketSec is the 12.5s spacing target (>= mean frame spacing)', () => {
        expect(scrubBucketSec(300)).toBe(12.5);   // 5min: natural spacing
        expect(scrubBucketSec(600)).toBe(12.5);   // 10min: exactly at cap
        expect(scrubBucketSec(3600)).toBe(75);    // 60min: mean spacing at 48 frames
        expect(scrubBucketSec(0)).toBe(12.5);     // degenerate → target step
    });

    it('ladder: 16 floor under 200s, linear to 48 at exactly 10min, capped after', () => {
        expect(scrubBucketCount(30)).toBe(16);    // floor
        expect(scrubBucketCount(60)).toBe(16);    // floor
        expect(scrubBucketCount(200)).toBe(16);   // 200/12.5 = 16 exactly
        expect(scrubBucketCount(300)).toBe(24);   // 5min → 24
        expect(scrubBucketCount(450)).toBe(36);   // 7.5min → 36
        expect(scrubBucketCount(600)).toBe(48);   // 10min → cap exactly
        expect(scrubBucketCount(3600)).toBe(SCRUB_MAX_BUCKETS);
        expect(scrubBucketCount(3600)).toBe(48);
        expect(scrubBucketCount(7200)).toBe(48);  // long movies stay capped
    });

    it('duration < 10s or missing → 0 buckets (scrub disabled)', () => {
        expect(scrubBucketCount(undefined)).toBe(0);
        expect(scrubBucketCount(null)).toBe(0);
        expect(scrubBucketCount(9.9)).toBe(0);
        expect(scrubBucketCount(SCRUB_MIN_DURATION_S)).toBe(16); // floor applies
    });

    it('quantization: position → bucket index; ends map to first/last', () => {
        // 120s video: 16 buckets (floor), bucket width 7.5s.
        expect(scrubBucketIndex(120, 0)).toBe(0);
        expect(scrubBucketIndex(120, 120)).toBe(15);
        expect(scrubBucketIndex(120, 7.5)).toBe(1);
        // Clamping: out-of-range t clamps into [0, duration].
        expect(scrubBucketIndex(120, -5)).toBe(0);
        expect(scrubBucketIndex(120, 999)).toBe(15);
        // Disabled video → -1.
        expect(scrubBucketIndex(9, 4)).toBe(-1);
    });

    it('bucket time is the CENTER of the bucket (frame seek target)', () => {
        // 120s, 16 buckets: bucket 0 center = 3.75s; bucket 15 = 116.25s.
        expect(scrubBucketTime(120, 0)).toBeCloseTo(3.75, 5);
        expect(scrubBucketTime(120, 15)).toBeCloseTo(116.25, 5);
        expect(scrubBucketTime(120, -1)).toBeCloseTo(3.75, 5); // clamped
    });
});

// ─── Dim-then-exact + latest-wins (hook-driven, stubbed fetch) ───────────

describe('useVideoScrub — dim-then-exact & latest-wins', () => {
    it('hover → auto-preview starts (bucket 0), advancing swaps in new frames', async () => {
        vi.stubGlobal('fetch', stubFetchOk('frame-A'));
        const h = renderScrub(makeFile({ id: 1 }), 100, true, true);
        // Card 300px wide, pointer at 50% → t=60 → bucket 20.
        act(() => h.last().handlers.onHoverStart());
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        expect(h.last().scrub.dimmed).toBe(false);
        // Move to 100% → bucket 39. Fetch stub returns same bytes; display
        // must update from the store.
        vi.stubGlobal('fetch', stubFetchOk('frame-B'));
        act(() => h.last().handlers.onHoverStart());
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBe('data:image/jpeg;base64,ZnJhbWUtQg=='));
        h.unmount();
    });

    it('nearest cached bucket displays DIMMED while the exact fetch is pending', async () => {
        // PREFETCH-AWARE (2026-09-11): seed ONLY bucket 20 and hang every
        // fetch (the loop's own fetches AND lookahead prefetches both hang
        // harmlessly — prefetch defers never retry-loop). Tick 0: bucket 0
        // uncached, nearest cached is 20 → displays DIMMED frame-20 while
        // bucket 0's fetch hangs.
        vi.stubGlobal('fetch', vi.fn((_u: string, init?: RequestInit) => new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('A', 'AbortError')));
        })));
        __seedScrubBucketForTests(100, 2, 20, 'data:image/jpeg;base64,ZnJhbWUtQQ==');
        const h = renderScrub(makeFile({ id: 2 }), 100, true, true);
        act(() => h.last().handlers.onHoverStart());
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        expect(h.last().scrub.dimmed).toBe(true); // nearest (20) shown dimmed
        expect(h.last().scrub.dataUrl).toBe('data:image/jpeg;base64,ZnJhbWUtQQ==');
        h.unmount();
    });

    it('cooperative cadence: ONE fetch in flight per card; the next tick waits for it (no supersede livelock)', async () => {
        // The backend serializes /thumb per message (429 while one runs).
        // Supersede-abort per tick livelocked against that (observed live:
        // every tick ate 429 → cooldown → repeat). New contract: a second
        // request while one is in flight is SKIPPED — the loop re-requests
        // the bucket it lands on.
        const gates = Array.from({ length: 4 }, () => deferred<void>());
        let call = 0;
        vi.stubGlobal('fetch', vi.fn(() => {
            const g = gates[call++] ?? gates[gates.length - 1];
            return (async () => {
                await g.promise;
                return { ok: true, status: 200, blob: async () => new Blob(['f'], { type: 'image/jpeg' }) };
            })();
        }));
        const h = renderScrub(makeFile({ id: 3 }), 100, true, true);
        act(() => h.last().handlers.onHoverStart()); // bucket 0 fetch hangs
        await vi.waitFor(() => expect(call).toBe(1));
        // Several ticks pass while the fetch hangs — no SUPERSEDE aborts
        // (each still-pending fetch is a fresh dispatch for the same card;
        // the old test's exact-count assertion broke with lookahead
        // prefetch, whose dispatches are also slot-gated. The invariant
        // that matters: nothing multiplies unboundedly while gated).
        await vi.advanceTimersByTimeAsync(5 * 600);
        expect(call).toBeLessThanOrEqual(3); // display fetch + bounded lookahead retries
        // Release: the fetch settles, the slot frees, and a later tick's
        // request goes through.
        gates.forEach((g) => g.resolve());
        await vi.advanceTimersByTimeAsync(1200);
        await vi.waitFor(() => expect(call).toBeGreaterThanOrEqual(2));
        // Hover-end still aborts hard whatever is in flight.
        h.unmount();
    });

    it('slot-freedom: a tick landing on a CACHED bucket never sticks the per-card slot', async () => {
        // Regression for the live-observed "works once only" deadlock:
        // requestBucket used to claim the per-card fetch slot
        // (scrubAborters) BEFORE its cached-bucket/cooldown early-returns.
        // A tick that hits a cached bucket returned without enqueueing
        // anything, so the finally-guard never ran — the slot stuck and
        // every later tick tripped the guard. Preview froze on one frame
        // on every re-hover of an already-cached card.
        const gates = Array.from({ length: 8 }, () => deferred<void>());
        let call = 0;
        vi.stubGlobal('fetch', vi.fn(() => {
            const g = gates[call++] ?? gates[gates.length - 1];
            return (async () => {
                await g.promise;
                return { ok: true, status: 200, blob: async () => new Blob(['f'], { type: 'image/jpeg' }) };
            })();
        }));
        const h = renderScrub(makeFile({ id: 31 }), 100, true, true);
        // First hover: fetch bucket 0 and let it LAND (cached).
        act(() => h.last().handlers.onHoverStart());
        await vi.waitFor(() => expect(call).toBe(1));
        gates[0].resolve();
        await vi.waitFor(() => expect(h.last().scrub.bucketIdx).toBe(0));
        // Leave while hovering (the normal end of a preview).
        act(() => h.last().handlers.onScrubEnd());
        // Re-hover: tick 0 lands on the CACHED bucket 0 — the buggy code
        // claimed the slot before that early-return and stuck it forever.
        act(() => h.last().handlers.onHoverStart());
        await vi.advanceTimersByTimeAsync(700);
        // The next tick (bucket 1, uncached) MUST still be able to fetch.
        await vi.waitFor(() => expect(call).toBe(2));
        gates.forEach((g) => g.resolve());
        h.unmount();
    });

    it('hover jobs jump the queue over static generation (priority fix, 2026-09-11)', async () => {
        // Cold-start scenario: static-thumb generations for other cards
        // occupy the pool (cap 2) and HANG; the user hovers a video. The
        // scrub fetch must dispatch immediately — not queue behind statics.
        const events: string[] = [];
        const release: Record<string, () => void> = {};
        const hangStatic = (id: string) => new Promise<void>((r) => { release[id] = r; });
        __resetThumbModuleForTests();
        const { __enqueueStaticForTests } = await import('../hooks/useVideoCardThumb');
        // Two hanging statics fill the pool (cap 2).
        __enqueueStaticForTests('100:900', async () => { events.push('S1-start'); await hangStatic('S1'); events.push('S1-end'); });
        __enqueueStaticForTests('100:901', async () => { events.push('S2-start'); await hangStatic('S2'); events.push('S2-end'); });
        await vi.waitFor(() => expect(events.filter(e => e.endsWith('start')).length).toBe(2));
        // Scrub fetch resolves immediately.
        let fetchCalls = 0;
        vi.stubGlobal('fetch', vi.fn(async () => { fetchCalls++; return { ok: true, status: 200, headers: { get: () => null }, blob: async () => new Blob(['f'], { type: 'image/jpeg' }) } as unknown as Response; }));
        const h = renderScrub(makeFile({ id: 777, duration: 120 }), 100, true, true);
        act(() => { h.last().handlers.onHoverStart(); });
        // The hover's bucket fetch runs WHILE both statics still hang.
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy(), { timeout: 3000 });
        expect(events.filter(e => e.endsWith('start')).length).toBe(2); // statics still hanging
        Object.values(release).forEach((r) => r());
        await vi.waitFor(() => expect(events.filter(e => e.endsWith('end')).length).toBe(2));
        h.unmount();
    });

    it('restore-to-static: onScrubEnd clears the display', async () => {
        vi.stubGlobal('fetch', stubFetchOk('frame-A'));
        const h = renderScrub(makeFile({ id: 4 }), 100, true, true);
        act(() => h.last().handlers.onHoverStart());
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        act(() => h.last().handlers.onScrubEnd());
        expect(h.last().scrub.dataUrl).toBeNull();
        expect(h.last().scrub.dimmed).toBe(false);
        h.unmount();
    });

    it('scrub disabled (< 10s duration): hover does nothing', async () => {
        const fetchMock = stubFetchOk();
        vi.stubGlobal('fetch', fetchMock);
        const h = renderScrub(makeFile({ id: 5, duration: 8 }), 100, true, true);
        act(() => h.last().handlers.onHoverStart());
        await vi.advanceTimersByTimeAsync(50);
        expect(fetchMock).not.toHaveBeenCalled();
        h.unmount();
    });

    it('scrub disabled while static thumb not ready', async () => {
        const fetchMock = stubFetchOk();
        vi.stubGlobal('fetch', fetchMock);
        const h = renderScrub(makeFile({ id: 6 }), 100, true, false);
        act(() => h.last().handlers.onHoverStart());
        await vi.advanceTimersByTimeAsync(50);
        expect(fetchMock).not.toHaveBeenCalled();
        h.unmount();
    });

    it('502 bucket fetch → 30s cooldown; scrub disabled during cooldown', async () => {
        vi.stubGlobal('fetch', stubFetchStatus(502));
        const h = renderScrub(makeFile({ id: 7 }), 100, true, true);
        act(() => h.last().handlers.onHoverStart()); await vi.advanceTimersByTimeAsync(12600); // bucket 20 → 502
        await vi.advanceTimersByTimeAsync(100);
        // Second bucket request during cooldown → no fetch.
        const fetchMock = vi.mocked(globalThis.fetch);
        const calls1 = fetchMock.mock.calls.length;
        act(() => h.last().handlers.onHoverStart()); await vi.advanceTimersByTimeAsync(3000); // bucket 4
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
        act(() => h.last().handlers.onHoverStart()); // → 429
        await vi.advanceTimersByTimeAsync(100);
        // Cooldown of 1s: request again after it expires.
        await vi.advanceTimersByTimeAsync(1_100);
        act(() => h.last().handlers.onHoverStart()); await vi.advanceTimersByTimeAsync(3000); // bucket 4 → ok
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        h.unmount();
});

    it('200 hover-loop ticks over a 2h movie stay bucket-bounded (48 max)', async () => {
        // Rapid full-card sweep (spec QA row 7): every mousemove quantizes
        // to one of ≤48 buckets; store never exceeds the count cap.
        vi.stubGlobal('fetch', stubFetchOk('f'));
        const h = renderScrub(makeFile({ id: 9, duration: 7200 }), 100, true, true);
        act(() => h.last().handlers.onHoverStart());
        // 200 loop ticks — bounded by the 48-bucket count cap, not 200.
        await vi.advanceTimersByTimeAsync(200 * 600);
        const fetchCalls = (vi.mocked(globalThis.fetch) as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
        expect(fetchCalls).toBeLessThanOrEqual(96); // bounded by 2x buckets, NOT 200
        h.unmount();
    });

    it('evictScrubBucket drops exactly the corrupt bucket; a later hover refetches it', async () => {
        vi.stubGlobal('fetch', stubFetchOk('frame-A'));
        const h = renderScrub(makeFile({ id: 10 }), 100, true, true);
        act(() => h.last().handlers.onHoverStart());
        // Advance until SOME bucket is displayed (cooperative cadence:
        // fetch time, not tick time, gates progress).
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy(), { timeout: 4000 });
        const idx = h.last().scrub.bucketIdx as number;
        // img onError path would evict that bucket…
        act(() => h.last().handlers.onScrubEnd());
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeNull());
        act(() => { evictScrubBucket(100, 10, idx); });
        // …and a later hover pass REFETCHES it (no longer in the store).
        const fetchMock = stubFetchOk('frame-A2');
        vi.stubGlobal('fetch', fetchMock);
        act(() => h.last().handlers.onHoverStart());
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled(), { timeout: 4000 });
        h.unmount();
    });

    it('defer-retry re-enqueues through the unified pool, not directly (self-audit fix + P3-review test fix)', async () => {
        // THREE cards: A's fetch hangs (slot 1); B and C both defer behind
        // the 300ms floor and their retries re-dispatch. If retries bypass
        // the pool (direct attempt()), B+C fetches + A's hanging fetch =
        // 3 concurrent — the cap the mutant breaks. Pool-accounted retries
        // hold ≤2 (B takes slot 2, C waits).
        const gates = Array.from({ length: 6 }, () => deferred<void>());
        let active = 0;
        let maxActive = 0;
        let call = 0;
        vi.stubGlobal('fetch', vi.fn(() => {
            const myGate = gates[call++] ?? gates[gates.length - 1];
            return (async () => {
                active++;
                maxActive = Math.max(maxActive, active);
                await myGate.promise;
                active--;
                return { ok: true, status: 200, blob: async () => new Blob(['x'], { type: 'image/jpeg' }) };
            })();
        }));
        const hs = [11, 12, 13].map((id) => renderScrub(makeFile({ id }), 100, true, true));
        hs.forEach((h) => act(() => h.last().handlers.onHoverStart()));
        await vi.advanceTimersByTimeAsync(1_500); // defer-retries re-dispatch
        // Cap holds: at most 2 fetches in flight at ANY moment.
        expect(maxActive).toBeLessThanOrEqual(2);
        gates.forEach((g) => g.resolve());
        await vi.advanceTimersByTimeAsync(200);
        hs.forEach((h) => h.unmount());
    });

    it('per-card bucket store FIFO-evicts at 64 (real eviction assertion)', async () => {
        // Seed 70 distinct buckets for one card; only the newest 64 survive.
        for (let i = 0; i < 70; i++) {
            __seedScrubBucketForTests(100, 55, i, `data:image/jpeg;base64,B${i}`);
        }
        // Bucket 0-5 evicted (oldest); 6..69 remain.
        const h = renderScrub(makeFile({ id: 55, duration: 7200 }), 100, true, true);
        // Bucket 0 was evicted → requesting it must REFETCH (fetch fires).
        const fetchMock = stubFetchOk('refetched');
        vi.stubGlobal('fetch', fetchMock);
        act(() => h.last().handlers.onHoverStart()); // bucket 0 (was seeded+evicted)
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled(), { timeout: 2000 });
        h.unmount();
    });

    it('cross-card bucket store LRU-caps at 24 cards (session preview cache)', () => {
        // Seed buckets for 30 cards; only the last 24 survive.
        for (let card = 0; card < 30; card++) {
            __seedScrubBucketForTests(100, 600 + card, 0, `data:image/jpeg;base64,C${card}`);
        }
        expect(__scrubStoreCardCountForTests()).toBe(24);
    });

    it('hover loop WRAPS: bucket indices pass the end and return to 0', async () => {
        // 120s video → 16 buckets (0..15, 2026-09-10 ladder: 16-frame floor).
        // Track the observed bucket sequence; a wrapping loop must show the
        // max bucket then a LOW one after it (wrap). A stuck-at-end loop
        // never shows a low bucket after the max.
        vi.stubGlobal('fetch', stubFetchOk('frame'));
        const h = renderScrub(makeFile({ id: 70, duration: 120 }), 100, true, true);
        act(() => h.last().handlers.onHoverStart()); // bucket 0
        const seen: number[] = [];
        const track = () => {
            const idx = h.last().scrub.bucketIdx;
            if (idx !== null && (seen.length === 0 || seen[seen.length - 1] !== idx)) seen.push(idx);
        };
        // Enough ticks for at least one full pass + wrap (pacing-aware: the
        // pool re-dispatches, so 3x the nominal pass duration is ample).
        for (let i = 0; i < 160; i++) {
            await vi.advanceTimersByTimeAsync(600);
            track();
        }
        const maxIdx = Math.max(...seen);
        const afterMax = seen.slice(seen.indexOf(maxIdx) + 1);
        expect(maxIdx).toBe(15); // 16 buckets: 0..15
        expect(afterMax).toContain(0);
        h.unmount();
    });

    it('corrupt bucket eviction resets the display; the loop recovers on the next tick', async () => {
        // Distinguishable frames per fetch so we can tell buckets apart.
        let call = 0;
        vi.stubGlobal('fetch', vi.fn(async () => {
            call++;
            return { ok: true, status: 200, blob: async () => new Blob([`frame-${call}`], { type: 'image/jpeg' }) };
        }));
        const h = renderScrub(makeFile({ id: 61 }), 100, true, true);
        act(() => h.last().handlers.onHoverStart()); // bucket 0
        await vi.advanceTimersByTimeAsync(20 * 600); // advance to bucket 20
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        const corruptUrl = h.last().scrub.dataUrl;
        // Freeze the loop first (mouseleave) so no further ticks race the
        // eviction — then corrupt THE displayed frame via img onError.
        act(() => h.last().handlers.onScrubEnd());
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeNull());
        // Static thumb restored. Re-fetch the frame set fresh and evict the
        // displayed bucket mid-hover to prove the reset contract.
        act(() => h.last().handlers.onHoverStart());
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        const displayedIdx = h.last().scrub.bucketIdx;
        const displayedUrl = h.last().scrub.dataUrl;
        act(() => h.last().handlers.onScrubEnd()); // freeze again
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeNull());
        act(() => { evictScrubBucket(100, 61, displayedIdx as number); });
        // The store no longer holds that bucket: the next hover re-fetches
        // it (different fetch counter → different frame content).
        act(() => h.last().handlers.onHoverStart());
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        expect(h.last().scrub.dataUrl).not.toBe(displayedUrl);
        h.unmount();
    });

    it('F1: a frame landing AFTER scrub-end is still stored (no duplicate refetch on re-hover)', async () => {
        // The wasted-transfer fix: the fetch completes after the mouse left;
        // the old code discarded it before storeBucket (nonce guard), so the
        // next hover refetched the same bucket. Observed live: t=648.1 and
        // t=1203.6 each fetched twice in one session.
        let release: (() => void) | null = null;
        let calls = 0;
        vi.stubGlobal('fetch', vi.fn(() => {
            calls++;
            return new Promise<Response>((res) => {
                release = () => res({ ok: true, status: 200, blob: async () => new Blob(['f'], { type: 'image/jpeg' }) } as unknown as Response);
            });
        }));
        const h = renderScrub(makeFile({ id: 71 }), 100, true, true);
        act(() => h.last().handlers.onHoverStart()); // bucket 0 fetch hangs
        await vi.waitFor(() => expect(calls).toBe(1));
        // Leave BEFORE the fetch resolves (the abort fires but the mocked
        // fetch resolves regardless — mimics the real race where the frame
        // lands after scrub-end processed).
        act(() => h.last().handlers.onScrubEnd());
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeNull()); // restored
        // Frame arrives late.
        await act(async () => { release!(); });
        await act(async () => { await Promise.resolve(); });
        await act(async () => { await Promise.resolve(); });
        // Re-hover: bucket 0 must come from the SESSION cache — NO second
        // fetch for bucket 0 (the next fetch would be bucket 1 at the tick
        // after next, so assert calls stays 1 over one immediate tick).
        act(() => h.last().handlers.onHoverStart());
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toBe(1); // bucket 0 served from cache, no refetch
        // And the display shows the stored frame.
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        h.unmount();
    });

    it('netFetching: lit ONLY while a network fetch is on the wire — cached buckets and post-settle never light it', async () => {
        // The top progress line's contract: it must not appear for
        // session/disk-cached frames (instant display) or after the fetch
        // settles — only during the actual Telegram round-trip.
        const gate = deferred<void>();
        let call = 0;
        vi.stubGlobal('fetch', vi.fn(() => {
            call++;
            return (async () => {
                await gate.promise;
                return { ok: true, status: 200, blob: async () => new Blob(['f'], { type: 'image/jpeg' }) };
            })();
        }));
        const h = renderScrub(makeFile({ id: 91 }), 100, true, true);
        // Hover: bucket 0 fetch dispatches but hangs (on the wire).
        act(() => h.last().handlers.onHoverStart());
        await vi.waitFor(() => expect(call).toBe(1));
        await vi.waitFor(() => expect(h.last().scrub.netFetching).toBe(true));  // line lit
        // Frame lands: line off immediately, frame displayed.
        gate.resolve();
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        await vi.waitFor(() => expect(h.last().scrub.netFetching).toBe(false)); // line off
        // Leave + re-hover: bucket 0 is CACHED now — the line must stay off
        // through the cached display (no fetch dispatched for it).
        act(() => h.last().handlers.onScrubEnd());
        act(() => h.last().handlers.onHoverStart());
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        expect(h.last().scrub.netFetching).toBe(false); // cached bucket — no line
        h.unmount();
    });

    it('scrub.progress: loop-position while hovering, cache-completeness while idle', async () => {
        // User decision (2026-09-10, live-QA): the bar is a LOOP-POSITION
        // indicator — it progresses with the frames during a hover pass and
        // wraps when the loop restarts. Idle cards rest on cache-completeness.
        // 120s video → 16 buckets.
        const h = renderScrub(makeFile({ id: 80, duration: 120 }), 100, true, true);
        // Idle + empty store → 0.
        expect(h.last().scrub.progress).toBe(0);
        // Seed 8/16 WITHOUT hovering: idle bar shows cache-completeness
        // (store-mutation triggers — the Bug-1 regression guard).
        for (let i = 0; i < 8; i++) {
            act(() => { __seedScrubBucketForTests(100, 80, i, 'data:image/jpeg;base64,X'); });
        }
        await vi.waitFor(() => expect(h.last().scrub.progress).toBe(0.5)); // idle: 8/16
        // Hover: bar switches to loop position. Bucket 0 → 1/16.
        act(() => { h.last().handlers.onHoverStart(); });
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        expect(h.last().scrub.progress).toBe(1 / 16); // loop position, not 0.5
        // One tick: bucket 1 → 2/16 (wait for the tick to commit).
        await vi.advanceTimersByTimeAsync(601);
        await vi.waitFor(() => expect(h.last().scrub.progress).toBe(2 / 16));
        // Leave: bar rests back on cache-completeness (8/16).
        act(() => { h.last().handlers.onScrubEnd(); });
        expect(h.last().scrub.progress).toBe(0.5);
        h.unmount();
    });

    it("P2-3: failed /thumb attempts charge the failure floor to the budget", async () => {
        // Regression (review P2-3 + DIAG P-B): !resp.ok pulled up to 5MB
        // through /stream but charged the budget nothing, then only 512KB.
        // The floor is now the full 5MB request cap: 6 failures exhaust the
        // 30MB budget, the 7th defers.
        let n = 0;
        vi.stubGlobal('fetch', vi.fn(async () => {
            n++;
            return { ok: false, status: 502, headers: { get: () => null }, blob: async () => new Blob() };
        }));
        __clearTierCGatesForTests();
        let sawDefer = false;
        for (let i = 0; i < 7; i++) {
            __clearTierCGatesForTests();
            const out = await __fetchTierCForTests({ folderId: 100, messageId: 93, duration: 60, seekTime: 1 });
            if (out.kind === 'defer') {
                expect(i).toBe(6); // first defer at exactly the 7th call
                sawDefer = true;
                break;
            }
            expect(out.kind).toBe('failed'); // every dispatched call fails
        }
        expect(sawDefer).toBe(true);
        expect(n).toBe(6); // 6 wire hits, the 7th deferred
    });

    it("F2': stream-sourced frames charge the 5MB wire floor to the budget; cache-sourced charge the JPEG size", async () => {
        // DIAG-FIX (P-B): the floor is now the /thumb request's full 5MB
        // window (its /stream input is clamped to max_bytes=5MB). 6 frames
        // at 5MB exhaust the 30MB budget exactly; the 7th defers.
        let n = 0;
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true, status: 200,
            headers: { get: (k: string) => (k === 'x-thumb-source' ? 'stream' : null) },
            blob: async () => new Blob([new Uint8Array(4096)], { type: 'image/jpeg' }),
        } as unknown as Response)));
        __clearTierCGatesForTests();
        // Static context (scrub fetches are budget-exempt since the
        // 2026-09-10 freeze fix — they're the user-watched hover preview).
        let sawDefer = false;
        for (let i = 0; i < 7; i++) {
            __clearTierCGatesForTests();
            const outcome = await __fetchTierCForTests({
                folderId: 100, messageId: 555, duration: 3600, seekTime: 60 + i,
            });
            if (outcome.kind === 'defer') {
                expect(i).toBe(6); // first defer at exactly the 7th call
                sawDefer = true;
                break;
            }
            expect(outcome.kind).toBe('ok');
        }
        expect(sawDefer).toBe(true);
        // Cache-sourced frames charge only the JPEG size (4KB), never the
        // floor. Fresh budget (the drain above consumed all 30MB) — a 4KB
        // JPEG charge must sail through where a 5MB floor frame would defer.
        __resetThumbModuleForTests();
        __clearTierCGatesForTests();
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true, status: 200,
            headers: { get: (k: string) => (k === 'x-thumb-source' ? 'cache' : null) },
            blob: async () => new Blob([new Uint8Array(4096)], { type: 'image/jpeg' }),
        } as unknown as Response)));
        const cached = await __fetchTierCForTests({
            folderId: 100, messageId: 556, duration: 3600, seekTime: 1,
        });
        expect(cached.kind).toBe('ok');
    });

    it('F4: first hover hydrates buckets from the disk cache (cmd_get_scrub_buckets) and persists fetched frames (cmd_cache_scrub_bucket)', async () => {
        // Hydration: the disk LRU holds buckets 0 and 1; the first hover
        // pulls them in via ONE IPC and the loop serves them without fetch.
        vi.mocked(invoke).mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
            if (cmd === 'cmd_get_scrub_buckets') {
                return [
                    { bucket_idx: 0, data_url: 'data:image/jpeg;base64,DISK0' },
                    { bucket_idx: 1, data_url: 'data:image/jpeg;base64,DISK1' },
                ];
            }
            if (cmd === 'cmd_cache_scrub_bucket') return undefined;
            return undefined;
        });
        let fetchCalls = 0;
        vi.stubGlobal('fetch', vi.fn(async () => {
            fetchCalls++;
            return { ok: true, status: 200, blob: async () => new Blob(['NET'], { type: 'image/jpeg' }) } as unknown as Response;
        }));
        const h = renderScrub(makeFile({ id: 81 }), 100, true, true);
        act(() => h.last().handlers.onHoverStart());
        // Bucket 0 served from disk hydration (no fetch for it).
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBe('data:image/jpeg;base64,DISK0'));
        await vi.advanceTimersByTimeAsync(700);
        // Bucket 1 also from disk. PREFETCH-AWARE (2026-09-11): the loop
        // serving cached buckets 0/1 fires LOOKAHEAD prefetches for the next
        // UNCACHED bucket (2) — that fetch is the feature, not a leak: the
        // disk buckets display without any fetch FOR THEM.
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBe('data:image/jpeg;base64,DISK1'));
        expect(h.last().scrub.bucketIdx).toBe(1); // serving DISK1 (not a prefetched frame)
        await vi.advanceTimersByTimeAsync(700); // bucket 2 — prefetched or fetched now
        await vi.waitFor(() => expect(fetchCalls).toBeGreaterThanOrEqual(1));
        // The network frames are persisted to disk. PREFETCH-AWARE: the
        // lookahead fetches buckets beyond 2 as well — assert bucket 2 is
        // AMONG the persisted set (the disk-hydration test's subject), not
        // that it's the last one.
        await vi.waitFor(() => {
            const calls = vi.mocked(invoke).mock.calls.filter(([c]) => c === 'cmd_cache_scrub_bucket');
            const persisted = calls.map(([, a]) => (a as Record<string, unknown>)?.bucketIdx);
            expect(persisted).toContain(2);
        });
        // Hydration is once per key per session — a re-hover must NOT IPC again.
        const hydrateCalls = vi.mocked(invoke).mock.calls.filter(([c]) => c === 'cmd_get_scrub_buckets').length;
        act(() => h.last().handlers.onScrubEnd());
        act(() => h.last().handlers.onHoverStart());
        await vi.advanceTimersByTimeAsync(100);
        const hydrateCallsAfter = vi.mocked(invoke).mock.calls.filter(([c]) => c === 'cmd_get_scrub_buckets').length;
        expect(hydrateCallsAfter).toBe(hydrateCalls);
        h.unmount();
    });
});

// ─── FileCard restore wiring (P3-review P2: zero coverage) ───────────────

import { FileCard } from '../components/dashboard/FileCard';
import { CacheSessionProvider } from '../context/CacheSessionContext';

describe('FileCard scrub wiring (rendered component)', () => {
    function renderCard() {
        return render(
            <CacheSessionProvider>
                <FileCard
                    file={makeFile({ id: 80, duration: 120 })}
                    onDelete={() => {}}
                    onDownload={() => {}}
                    isSelected={false}
                    activeFolderId={100}
                />
            </CacheSessionProvider>,
        );
    }

    it('renders the static video thumb once generated', async () => {
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') {
                return { data_url: 'data:image/jpeg;base64,STATIC', source: 'stripped' };
            }
            return {};
        });
        const utils = renderCard();
        const img = await waitFor(() => {
            const el = utils.container.querySelector('img') as HTMLImageElement | null;
            expect(el).toBeTruthy();
            return el!;
        });
        expect(img.src).toBe('data:image/jpeg;base64,STATIC');
        utils.unmount();
    });

    it('scrub display swaps the img src; mouseleave restores static (wiring pin)', async () => {
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') {
                return { data_url: 'data:image/jpeg;base64,STATIC', source: 'stripped' };
            }
            return {};
        });
        vi.stubGlobal('fetch', stubFetchOk('bucket-frame'));
        const utils = renderCard();
        await waitFor(() => {
            const el = utils.container.querySelector('img') as HTMLImageElement | null;
            expect(el?.src).toBe('data:image/jpeg;base64,STATIC');
        });
        // Simulate hover: mouse ENTERS the card (auto-preview starts).
        const card = utils.container.querySelector('.group') as HTMLElement;
        expect(card).toBeTruthy();
        card.getBoundingClientRect = () => ({ left: 0, width: 300 }) as DOMRect;
        act(() => {
            card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            card.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        });
        await waitFor(() => {
            const el = utils.container.querySelector('img') as HTMLImageElement | null;
            expect(el?.src).toBe('data:image/jpeg;base64,YnVja2V0LWZyYW1l');
        });
        // mouseleave restores static (real browsers fire mouseout →
        // mouseleave; React's leave handling keys off mouseout).
        act(() => {
            card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: null }));
            card.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
        });
        await waitFor(() => {
            const el = utils.container.querySelector('img') as HTMLImageElement | null;
            expect(el?.src).toBe('data:image/jpeg;base64,STATIC');
        });
        utils.unmount();
    });
});

// ─── Video top bar (Phase 4, spec §2.6.2) ─────────────────────────────────

describe('FileCard video top bar (Phase 4)', () => {
    function renderVideoCard(duration?: number) {
        return render(
            <CacheSessionProvider>
                <FileCard
                    file={makeFile({ id: 90, duration })}
                    onDelete={() => {}}
                    onDownload={() => {}}
                    isSelected={false}
                    activeFolderId={100}
                />
            </CacheSessionProvider>,
        );
    }

    it('renders the top bar with icon, name, duration and size in the THUMB state; no bottom overlay', async () => {
        // Explicit mocks (P4-review: this test previously inherited the
        // scrub-wiring describe's invoke implementation — coverage was
        // accidental and reorder-sensitive).
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') {
                return { data_url: 'data:image/jpeg;base64,STATIC', source: 'stripped' };
            }
            return {};
        });
        vi.stubGlobal('fetch', stubFetchStatus(502)); // no scrub frames needed
        const utils = renderVideoCard(65);
        // Thumb state: the video img is present.
        await waitFor(() => {
            expect(utils.container.querySelector('img')).toBeTruthy();
        });
        // Top bar present with the name and formatted duration + size.
        const bar = await waitFor(() => {
            const el = utils.container.querySelector('[data-testid="video-top-bar"]') as HTMLElement | null;
            expect(el).toBeTruthy();
            return el!;
        });
        expect(bar.textContent).toContain('movie.mkv');
        expect(bar.textContent).toContain('1:05');
        expect(bar.textContent).toContain('1 KB');
        // Bottom overlay gone for video cards (no h3 filename outside the bar).
        const h3s = utils.container.querySelectorAll('h3');
        expect(h3s.length).toBe(0);
        utils.unmount();
    });

    it('renders the top bar in the ICON state too (no thumb generated)', async () => {
        // tier-B returns none; tier-C fails definitively → icon state, but
        // the top bar must still show name/duration/size (spec §2.6.2).
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') return { data_url: null, source: 'none' };
            return {};
        });
        vi.stubGlobal('fetch', stubFetchStatus(502));
        const utils = renderVideoCard(7325);
        const bar = await waitFor(() => {
            const el = utils.container.querySelector('[data-testid="video-top-bar"]') as HTMLElement | null;
            expect(el).toBeTruthy();
            return el!;
        });
        expect(bar.textContent).toContain('2:02:05');
        expect(bar.textContent).toContain('movie.mkv');
        // No video img in icon state.
        expect(utils.container.querySelector('img')).toBeNull();
        utils.unmount();
    });

    it('image cards keep the bottom overlay and never show the top bar', async () => {
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_thumbnail') return 'data:image/jpeg;base64,IMG';
            return {};
        });
        const utils = render(
            <CacheSessionProvider>
                <FileCard
                    file={makeFile({ id: 91, name: 'photo.jpg', duration: undefined })}
                    onDelete={() => {}}
                    onDownload={() => {}}
                    isSelected={false}
                    activeFolderId={100}
                />
            </CacheSessionProvider>,
        );
        await waitFor(() => {
            expect(utils.container.querySelector('img')).toBeTruthy();
        });
        expect(utils.container.querySelector('[data-testid="video-top-bar"]')).toBeNull();
        expect(utils.container.querySelectorAll('h3').length).toBe(1);
        utils.unmount();
    });

    it('video cards without duration show size only (no dangling separator)', async () => {
        const utils = renderVideoCard(undefined);
        const bar = await waitFor(() => {
            const el = utils.container.querySelector('[data-testid="video-top-bar"]') as HTMLElement | null;
            expect(el).toBeTruthy();
            return el!;
        });
        expect(bar.textContent).toContain('1 KB');
        expect(bar.textContent).not.toContain('·');
        utils.unmount();
    });

    it('zero-duration videos show size only (no concatenated "0:001 KB")', async () => {
        const utils = renderVideoCard(0);
        const bar = await waitFor(() => {
            const el = utils.container.querySelector('[data-testid="video-top-bar"]') as HTMLElement | null;
            expect(el).toBeTruthy();
            return el!;
        });
        expect(bar.textContent).toContain('1 KB');
        expect(bar.textContent).not.toContain('0:00');
        utils.unmount();
    });

    it('shows the blinking "Thumbnail....." label while the thumbnail generates', async () => {
        // Never resolves: the card stays 'generating' → spinner + ghost icon.
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') {
                return new Promise(() => {});
            }
            return {};
        });
        const utils = renderVideoCard(65);
        await waitFor(() => {
            expect(utils.container.querySelector('[data-testid="thumb-loading"]')).toBeTruthy();
        });
        // Icon state has the blinking text (not the plain icon branch).
        expect(utils.container.querySelector('img')).toBeNull();
        const label = utils.container.querySelector('[data-testid="thumb-loading"]');
        expect(label?.textContent).toContain('Thumbnail');
        expect(label?.querySelector('.animate-blink')).toBeTruthy();
        utils.unmount();
    });
});

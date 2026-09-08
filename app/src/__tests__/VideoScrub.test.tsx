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

    it('scrub mousemove storm over a 2h movie stays bucket-bounded (48 max)', async () => {
        // Rapid full-card sweep (spec QA row 7): every mousemove quantizes
        // to one of ≤48 buckets; store never exceeds the count cap.
        vi.stubGlobal('fetch', stubFetchOk('f'));
        const h = renderScrub(makeFile({ id: 9, duration: 7200 }), 100, true, true);
        let fetchCalls = 0;
        for (let i = 0; i < 200; i++) {
            const x = (i / 199) * 300; // sweep 0→300px
            act(() => h.last().handlers.onMouseMove(x, 300));
        }
        await vi.advanceTimersByTimeAsync(5_000);
        fetchCalls = (vi.mocked(globalThis.fetch) as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
        // 48 distinct buckets max → at most 48 distinct fetch requests
        // (plus retry re-dispatches) — bounded, not 200.
        expect(fetchCalls).toBeLessThanOrEqual(60);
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
        hs.forEach((h) => act(() => h.last().handlers.onMouseMove(150, 300)));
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
        act(() => h.last().handlers.onMouseMove(((0 + 0.5) / 48) * 300, 300));
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled(), { timeout: 2000 });
        h.unmount();
    });

    it('cross-card bucket store LRU-caps at 8 cards (P3-review P2)', () => {
        // Seed buckets for 10 cards; only the last 8 survive.
        for (let card = 0; card < 10; card++) {
            __seedScrubBucketForTests(100, 600 + card, 0, `data:image/jpeg;base64,C${card}`);
        }
        expect(__scrubStoreCardCountForTests()).toBe(8);
    });

    it('corrupt bucket eviction resets the mounted display to static (no blank card)', async () => {
        vi.stubGlobal('fetch', stubFetchOk('frame-A'));
        const h = renderScrub(makeFile({ id: 61 }), 100, true, true);
        act(() => h.last().handlers.onMouseMove(150, 300)); // bucket 20 ok
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeTruthy());
        // img onError → evictScrubBucket: display must clear to static.
        evictScrubBucket(100, 61, 20);
        await vi.waitFor(() => expect(h.last().scrub.dataUrl).toBeNull());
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
        // Simulate hover-scrub: mousemove across the middle of the card.
        const card = utils.container.querySelector('.group') as HTMLElement;
        expect(card).toBeTruthy();
        card.getBoundingClientRect = () => ({ left: 0, width: 300 }) as DOMRect;
        act(() => {
            card.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 150 }));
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

    it('shows the per-video loading spinner while the thumbnail generates', async () => {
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
        // Icon state has the spinner (not the plain icon branch).
        expect(utils.container.querySelector('img')).toBeNull();
        utils.unmount();
    });
});

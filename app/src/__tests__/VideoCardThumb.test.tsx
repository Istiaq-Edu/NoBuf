// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Tauri IPC mock (repo convention #3 — import fails without it).
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(() => Promise.resolve()) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }));

import {
    thumbKey,
    fileFolderId,
    formatDuration,
    staticThumbTime,
    setPlaybackBusy,
    isPlaybackBusy,
    __resetThumbModuleForTests,
    __invalidateFolderForTests,
    __resetTierCEnabledForTests,
    __seedTierCSpendForTests,
    evictThumbKey,
    useVideoCardThumb,
    THUMB_POOL_MAX_CONCURRENT,
} from '../hooks/useVideoCardThumb';
import { invoke } from '@tauri-apps/api/core';
import type { TelegramFile } from '../types';

/**
 * Video grid-thumbnail hook tests (video_thumb spec §2.8, Phase 2).
 *
 * Covers the spec's five Phase-2 test classes:
 *  1. composite keying (the cross-peer collision regression — frontend P0)
 *  2. unified pool concurrency + playback gate
 *  3. StrictMode double-mount dedupe (fire-and-forget generation)
 *  4. failure/none caching semantics
 *  5. folder invalidation on documents-changed (uploads-only)
 * plus the pure-helper truth tables (staticThumbTime clamp, formatDuration).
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

const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

beforeEach(() => {
    __resetThumbModuleForTests();
    __resetTierCEnabledForTests();
    vi.clearAllMocks();
    vi.mocked(invoke).mockImplementation(() => Promise.resolve());
});

afterEach(() => {
    vi.restoreAllMocks();
});

// ─── Pure helpers ─────────────────────────────────────────────────────────

describe('thumbKey composite keying', () => {
    it('builds {folderKey}:{messageId}', () => {
        expect(thumbKey(100, 42)).toBe('100:42');
        expect(thumbKey(null, 42)).toBe('home:42');
        expect(thumbKey(undefined, 42)).toBe('home:42');
    });

    it('distinct folders with the same message id produce distinct keys (frontend P0)', () => {
        // Saved Messages msg 500 vs channel 200 msg 500 — different media.
        expect(thumbKey(null, 500)).not.toBe(thumbKey(200, 500));
        expect(thumbKey(100, 500)).not.toBe(thumbKey(200, 500));
    });
});

describe('fileFolderId — source peer first', () => {
    it('uses the file\'s own folder_id when present (search view)', () => {
        const f = makeFile({ folder_id: 777 });
        expect(fileFolderId(f, null)).toBe(777);
        // Even when a view-context folder is also set, the file's own wins.
        expect(fileFolderId(f, 999)).toBe(777);
    });

    it('falls back to view context, then null (home)', () => {
        expect(fileFolderId(makeFile(), 42)).toBe(42);
        expect(fileFolderId(makeFile(), null)).toBeNull();
    });
});

describe('staticThumbTime', () => {
    it('returns 1s when duration is missing/invalid (never blind t=10)', () => {
        expect(staticThumbTime(undefined)).toBe(1);
        expect(staticThumbTime(null)).toBe(1);
        expect(staticThumbTime(0)).toBe(1);
        expect(staticThumbTime(-5)).toBe(1);
        expect(staticThumbTime(NaN)).toBe(1);
    });

    it('seeks 10% of duration clamped to [1, duration-0.5]', () => {
        expect(staticThumbTime(120)).toBeCloseTo(12, 5);   // 10% of 2min
        expect(staticThumbTime(6000)).toBeCloseTo(600, 5); // 10% of 100min
        // Short videos: 10% < 1s → floor at 1s.
        expect(staticThumbTime(8)).toBe(1);
        // Clamp ceiling: 10% past duration-0.5 → cap (sub-second video).
        expect(staticThumbTime(1.2)).toBeCloseTo(0.7, 5);  // min(0.12→1, 0.7)=0.7
    });
});

describe('formatDuration', () => {
    it('formats m:ss and h:mm:ss', () => {
        expect(formatDuration(0)).toBe('0:00');
        expect(formatDuration(65)).toBe('1:05');
        expect(formatDuration(3600)).toBe('1:00:00');
        expect(formatDuration(7325)).toBe('2:02:05');
    });

    it('returns empty string for invalid input (NaN guard)', () => {
        expect(formatDuration(NaN)).toBe('');
        expect(formatDuration(-1)).toBe('');
        expect(formatDuration(Infinity)).toBe('');
    });
});

// ─── Module state: playback gate, eviction, invalidation ─────────────────

describe('playback-busy signal', () => {
    it('defaults to idle and toggles', () => {
        expect(isPlaybackBusy()).toBe(false);
        setPlaybackBusy(true);
        expect(isPlaybackBusy()).toBe(true);
        setPlaybackBusy(false);
        expect(isPlaybackBusy()).toBe(false);
    });
});

describe('__invalidateFolderForTests (documents-changed semantics)', () => {
    it('clears only the event folder\'s keys', async () => {
        vi.mocked(invoke).mockResolvedValueOnce({ data_url: 'data:image/jpeg;base64,AAA', source: 'stripped' });
        const hook = renderHook(makeFile({ id: 1 }), 100, true);
        await vi.waitFor(() => expect(hook.lastState().status).toBe('ready'));
        expect(hook.lastState().dataUrl).toBe('data:image/jpeg;base64,AAA');

        // A different folder's cached entry must survive.
        vi.mocked(invoke).mockResolvedValueOnce({ data_url: 'data:image/jpeg;base64,BBB', source: 'stripped' });
        const hook2 = renderHook(makeFile({ id: 2, folder_id: 200 }), null, true);
        await vi.waitFor(() => expect(hook2.lastState().status).toBe('ready'));

        __invalidateFolderForTests(100);
        // folder-100 entry gone → next mount re-generates.
        vi.mocked(invoke).mockResolvedValueOnce({ data_url: 'data:image/jpeg;base64,NEW', source: 'stripped' });
        const hook3 = renderHook(makeFile({ id: 1, folder_id: 100 }), 100, true);
        await vi.waitFor(() => expect(hook3.lastState().dataUrl).toBe('data:image/jpeg;base64,NEW'));
        // folder-200 entry still cached → invoke NOT called for it.
        const before = vi.mocked(invoke).mock.calls.length;
        const hook4 = renderHook(makeFile({ id: 2, folder_id: 200 }), null, true);
        await vi.waitFor(() => expect(hook4.lastState().status).toBe('ready'));
        expect(vi.mocked(invoke).mock.calls.length).toBe(before);
        expect(hook4.lastState().dataUrl).toBe('data:image/jpeg;base64,BBB');
    });
});

describe('evictThumbKey (img onError path, spec edge 5)', () => {
    it('evicts exactly the targeted key from the memory cache', async () => {
        vi.mocked(invoke).mockResolvedValue({ data_url: 'data:image/jpeg;base64,AAA', source: 'stripped' });
        const a = renderHook(makeFile({ id: 1 }), 100, true);
        const b = renderHook(makeFile({ id: 2 }), 100, true);
        await vi.waitFor(() => expect(a.lastState().status).toBe('ready'));
        await vi.waitFor(() => expect(b.lastState().status).toBe('ready'));

        evictThumbKey(100, 1);
        // Key 1 regenerates; key 2 stays cached (no new invoke for it).
        const callsBefore = vi.mocked(invoke).mock.calls.length;
        const a2 = renderHook(makeFile({ id: 1 }), 100, true);
        await vi.waitFor(() => expect(a2.lastState().status).toBe('ready'));
        expect(vi.mocked(invoke).mock.calls.length).toBeGreaterThan(callsBefore);
        const b2 = renderHook(makeFile({ id: 2 }), 100, true);
        await vi.waitFor(() => expect(b2.lastState().status).toBe('ready'));
        expect(vi.mocked(invoke).mock.calls.length).toBe(callsBefore + 1); // only a2's regen
    });

    it('evicts the SOURCE-peer key for search-view files (file.folder_id ≠ view context)', async () => {
        // Regression (P2-review self-audit): FileCard's onError must evict
        // by fileFolderId(file, view) — for a search card (folder_id=200,
        // activeFolderId=null) the cache key is 200:id, NOT home:id.
        vi.mocked(invoke).mockResolvedValue({ data_url: 'data:image/jpeg;base64,AAA', source: 'stripped' });
        const h = renderHook(makeFile({ id: 5, folder_id: 200 }), null, true);
        await vi.waitFor(() => expect(h.lastState().status).toBe('ready'));

        // The WRONG key (view-context-only) must NOT evict the entry…
        evictThumbKey(null, 5);
        const callsBefore = vi.mocked(invoke).mock.calls.length;
        const h2 = renderHook(makeFile({ id: 5, folder_id: 200 }), null, true);
        await vi.waitFor(() => expect(h2.lastState().status).toBe('ready'));
        expect(vi.mocked(invoke).mock.calls.length).toBe(callsBefore); // served from cache

        // …the SOURCE-peer key MUST.
        evictThumbKey(fileFolderId(makeFile({ folder_id: 200 }), null), 5);
        const h3 = renderHook(makeFile({ id: 5, folder_id: 200 }), null, true);
        await vi.waitFor(() => expect(h3.lastState().status).toBe('ready'));
        expect(vi.mocked(invoke).mock.calls.length).toBe(callsBefore + 1); // regenerated
    });
});

// ─── Pool behavior via the hook (drives the real enqueue path) ────────────

/**
 * Minimal hook driver: mounts the hook on a stub component so tests exercise
 * the SHIPPED useVideoCardThumb (not a local copy — local-copy trap).
 */
import { render, act, waitFor } from '@testing-library/react';
import * as React from 'react';

interface HookHandle {
    lastState: () => { status: string; dataUrl?: string };
    rerender: (file: TelegramFile, folderId: number | null, enabled: boolean) => void;
    unmount: () => void;
    mounts: () => number;
}

function renderHook(file: TelegramFile, folderId: number | null, enabled: boolean): HookHandle {
    let state: { status: string; dataUrl?: string } = { status: 'idle' };
    let mounts = 0;
    const Probe = ({ f, fid, en }: { f: TelegramFile; fid: number | null; en: boolean }) => {
        mounts++;
        state = useVideoCardThumb(f, fid, en);
        return null;
    };
    const utils = render(<Probe f={file} fid={folderId} en={enabled} />);
    return {
        lastState: () => state,
        rerender: (f, fid, en) => utils.rerender(<Probe f={f} fid={fid} en={en} />),
        unmount: utils.unmount,
        mounts: () => mounts,
    };
}

describe('unified generation pool', () => {
    it(`caps concurrent generations at ${THUMB_POOL_MAX_CONCURRENT}`, async () => {
        const gates = Array.from({ length: 5 }, () => deferred<void>());
        let active = 0;
        let maxActive = 0;
        vi.mocked(invoke).mockImplementation(async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            await gates[0].promise; // all jobs await the same gate
            active--;
            return { data_url: 'data:image/jpeg;base64,X', source: 'stripped' };
        });
        const hooks = [1, 2, 3, 4, 5].map((i) =>
            renderHook(makeFile({ id: i }), 100, true),
        );
        await vi.waitFor(() => expect(maxActive).toBe(THUMB_POOL_MAX_CONCURRENT));
        // Release; everything settles.
        gates.forEach((g) => g.resolve());
        await vi.waitFor(() =>
            expect(hooks.every((h) => h.lastState().status === 'ready')).toBe(true),
        );
        expect(maxActive).toBe(THUMB_POOL_MAX_CONCURRENT);
        hooks.forEach((h) => h.unmount());
    });

    it('pauses dispatch while playback is busy and resumes after', async () => {
        const gate = deferred<void>();
        let started = 0;
        vi.mocked(invoke).mockImplementation(async () => {
            started++;
            await gate.promise;
            return { data_url: 'data:image/jpeg;base64,X', source: 'stripped' };
        });
        const h = renderHook(makeFile({ id: 10 }), 100, true);
        await vi.waitFor(() => expect(started).toBe(1));
        // Busy: second card queues but must not start.
        setPlaybackBusy(true);
        const h2 = renderHook(makeFile({ id: 11 }), 100, true);
        await new Promise((r) => setTimeout(r, 50));
        expect(started).toBe(1);
        // Idle: dispatch resumes.
        setPlaybackBusy(false);
        await vi.waitFor(() => expect(started).toBe(2));
        gate.resolve();
        await vi.waitFor(() =>
            expect(h.lastState().status === 'ready' && h2.lastState().status === 'ready').toBe(true),
        );
        h.unmount(); h2.unmount();
    });
});

describe('StrictMode double-mount (fire-and-forget dedupe)', () => {
    it('enqueues exactly one generation per key across double mounts', async () => {
        let invokeCount = 0;
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') invokeCount++;
            return { data_url: 'data:image/jpeg;base64,OK', source: 'stripped' };
        });
        const h = renderHook(makeFile({ id: 20 }), 100, true);
        // Simulate StrictMode: unmount (detach) + immediate remount.
        h.unmount();
        const h2 = renderHook(makeFile({ id: 20 }), 100, true);
        await vi.waitFor(() => expect(h2.lastState().status).toBe('ready'));
        // The module queue deduped by key: one generation ran in total.
        expect(invokeCount).toBe(1);
        h2.unmount();
    });
});

describe('failure semantics (spec §2.5)', () => {
    it('caches source:"none" results for the session (no re-probe on remount)', async () => {
        let invokeCount = 0;
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') invokeCount++;
            return { data_url: null, source: 'none' };
        });
        // fetch for tier-C will also fail (fetch not stubbed → rejects or 404s
        // in node; the hook catches and treats as null).
        const h = renderHook(makeFile({ id: 30 }), 100, true);
        await vi.waitFor(() => expect(['none', 'failed']).toContain(h.lastState().status));
        h.unmount();
        const h2 = renderHook(makeFile({ id: 30 }), 100, true);
        await new Promise((r) => setTimeout(r, 30));
        // No new generation — the session cache answered.
        expect(invokeCount).toBe(1);
        h2.unmount();
    });

    it('never treats "Vault locked" as a file failure', async () => {
        vi.mocked(invoke).mockRejectedValueOnce('Vault locked');
        const h = renderHook(makeFile({ id: 40 }), 100, true);
        // Vault denial → status none, NOT failed, and not retried into tier C
        // beyond the single fetch attempt (fetch unstubbed → fails quietly).
        await vi.waitFor(() => expect(h.lastState().status).toBe('none'));
        h.unmount();
    });
});

describe('tier-C budget gate (spec §2.5: ≤30MB/min)', () => {
    it('skips tier-C fetches when the rolling budget is exhausted', async () => {
        // Exhaust the budget without transferring anything.
        __seedTierCSpendForTests(30 * 1024 * 1024);
        let fetchCalled = false;
        vi.stubGlobal('fetch', vi.fn(async () => {
            fetchCalled = true;
            throw new Error('must not be reached');
        }));
        try {
            // Tier B returns none → hook falls to tier C → gate must skip it.
            vi.mocked(invoke).mockResolvedValue({ data_url: null, source: 'none' });
            const h = renderHook(makeFile({ id: 60 }), 100, true);
            await vi.waitFor(() => expect(['none', 'failed']).toContain(h.lastState().status));
            expect(fetchCalled).toBe(false);
            h.unmount();
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('enabled gate', () => {
    it('does nothing for non-video files or disabled hooks', async () => {
        const h = renderHook(makeFile({ name: 'photo.jpg' }), 100, true);
        const h2 = renderHook(makeFile(), 100, false);
        await new Promise((r) => setTimeout(r, 30));
        expect(h.lastState().status).toBe('idle');
        expect(h2.lastState().status).toBe('idle');
        expect(invoke).not.toHaveBeenCalled();
        h.unmount(); h2.unmount();
    });
});

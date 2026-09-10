// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Tauri IPC mock (repo convention #3 — import fails without it).
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(() => Promise.resolve()) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }));

// getStreamInfo mock: module-mocked so per-test stream-info state can't leak
// through useDropStreamUpload's cachedStreamInfo (the real cache persists
// across tests and poisoned earlier runs with a non-StreamInfo invoke result).
const { mockStreamInfo } = vi.hoisted(() => ({
    mockStreamInfo: { token: 'tok', base_url: 'http://127.0.0.1:1', video_base_url: '', alive: true },
}));
vi.mock('../hooks/useDropStreamUpload', () => ({
    getStreamInfo: async () => ({ ...mockStreamInfo }),
}));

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
    __clearTierCGatesForTests,
    __fetchTierCForTests,
    __pendingRequeueKeysForTests,
    evictThumbKey,
    retryThumbFromTierC,
    useVideoCardThumb,
    useVideoScrub,
    cancelScrubJob,
    THUMB_POOL_MAX_CONCURRENT,
} from '../hooks/useVideoCardThumb';
import { invoke } from '@tauri-apps/api/core';
import type { TelegramFile } from '../types';

/**
 * Video grid-thumbnail hook tests (video_thumb spec §2.8, Phase 2 + P2
 * review-fix suite).
 *
 * Class 1  composite keying (cross-peer collision — frontend P0)
 * Class 2  unified pool concurrency + playback gate
 * Class 3  StrictMode double-mount dedupe
 * Class 4  failure/none/vault semantics
 * Class 5  folder invalidation (documents-changed, uploads-only)
 * Class 6  tier-C HTTP outcome classification — ok/busy/defer/retryable/
 *          failed against a stubbed fetch (P2-review: the old suite never
 *          executed fetchTierC at all)
 * Class 7  thumb_available fast path (disk_only probe → tier-C)
 * Class 8  corrupt-JPEG in-place retry with loop cap
 * Class 9  pacing gates (dispatch floor + completion gap, slot-free defers)
 */

function makeFile(overrides: Partial<TelegramFile> = {}): TelegramFile {
    return {
        id: 500,
        name: 'movie.mkv',
        size: 1024,
        sizeStr: '1 KB',
        type: 'file',
        duration: 60,
        ...overrides,
    };
}

const deferred = <T,>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

/** fetch stub returning an ok JPEG response. */
function stubFetchOk(bytes = 'fresh-jpeg-bytes') {
    return vi.fn(async () => ({ ok: true, status: 200, blob: async () => new Blob([bytes], { type: 'image/jpeg' }) }));
}

/** fetch stub returning a given HTTP status. */
function stubFetchStatus(status: number) {
    return vi.fn(async () => ({ ok: status < 400, status, blob: async () => new Blob() }));
}

/** fetch stub that hangs until its abort signal fires (then rejects). */
function stubFetchHangUntilAbort() {
    return vi.fn((_u: string, init?: RequestInit) => new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
    }));
}

beforeEach(() => {
    __resetThumbModuleForTests();
    __resetTierCEnabledForTests();
    __clearTierCGatesForTests();
    mockStreamInfo.alive = true;
    vi.clearAllMocks();
    vi.mocked(invoke).mockImplementation(() => Promise.resolve());
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

// ─── Class 1: pure helpers + keying ───────────────────────────────────────

describe('thumbKey composite keying', () => {
    it('builds {folderKey}:{messageId}', () => {
        expect(thumbKey(100, 42)).toBe('100:42');
        expect(thumbKey(null, 42)).toBe('home:42');
        expect(thumbKey(undefined, 42)).toBe('home:42');
    });

    it('distinct folders with the same message id produce distinct keys (frontend P0)', () => {
        expect(thumbKey(null, 500)).not.toBe(thumbKey(200, 500));
        expect(thumbKey(100, 500)).not.toBe(thumbKey(200, 500));
    });
});

describe('fileFolderId — source peer first', () => {
    it('uses the file\'s own folder_id when present (search view)', () => {
        const f = makeFile({ folder_id: 777 });
        expect(fileFolderId(f, null)).toBe(777);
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
        expect(staticThumbTime(120)).toBeCloseTo(12, 5);
        expect(staticThumbTime(6000)).toBeCloseTo(600, 5);
        expect(staticThumbTime(8)).toBe(1);
        expect(staticThumbTime(1.2)).toBeCloseTo(0.7, 5);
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

// ─── Module state: playback gate ──────────────────────────────────────────

describe('playback-busy signal', () => {
    it('defaults to idle and toggles', () => {
        expect(isPlaybackBusy()).toBe(false);
        setPlaybackBusy(true);
        expect(isPlaybackBusy()).toBe(true);
        setPlaybackBusy(false);
        expect(isPlaybackBusy()).toBe(false);
    });
});

// ─── Hook driver (mounts the SHIPPED hook — no local copies) ──────────────

import { render, act } from '@testing-library/react';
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

// ─── Class 5: folder invalidation ─────────────────────────────────────────

describe('__invalidateFolderForTests (documents-changed semantics)', () => {
    it('clears only the event folder\'s keys', async () => {
        vi.mocked(invoke).mockResolvedValueOnce({ data_url: 'data:image/jpeg;base64,AAA', source: 'stripped' });
        const hook = renderHook(makeFile({ id: 1 }), 100, true);
        await vi.waitFor(() => expect(hook.lastState().status).toBe('ready'));
        expect(hook.lastState().dataUrl).toBe('data:image/jpeg;base64,AAA');

        vi.mocked(invoke).mockResolvedValueOnce({ data_url: 'data:image/jpeg;base64,BBB', source: 'stripped' });
        const hook2 = renderHook(makeFile({ id: 2, folder_id: 200 }), null, true);
        await vi.waitFor(() => expect(hook2.lastState().status).toBe('ready'));

        __invalidateFolderForTests(100);
        vi.mocked(invoke).mockResolvedValueOnce({ data_url: 'data:image/jpeg;base64,NEW', source: 'stripped' });
        const hook3 = renderHook(makeFile({ id: 1, folder_id: 100 }), 100, true);
        await vi.waitFor(() => expect(hook3.lastState().dataUrl).toBe('data:image/jpeg;base64,NEW'));
        const before = vi.mocked(invoke).mock.calls.length;
        const hook4 = renderHook(makeFile({ id: 2, folder_id: 200 }), null, true);
        await vi.waitFor(() => expect(hook4.lastState().status).toBe('ready'));
        expect(vi.mocked(invoke).mock.calls.length).toBe(before);
        expect(hook4.lastState().dataUrl).toBe('data:image/jpeg;base64,BBB');
    });
});

// ─── eviction (spec edge 5 base API) ──────────────────────────────────────

describe('evictThumbKey (bare-evict API)', () => {
    it('evicts exactly the targeted key from the memory cache', async () => {
        vi.mocked(invoke).mockResolvedValue({ data_url: 'data:image/jpeg;base64,AAA', source: 'stripped' });
        const a = renderHook(makeFile({ id: 1 }), 100, true);
        const b = renderHook(makeFile({ id: 2 }), 100, true);
        await vi.waitFor(() => expect(a.lastState().status).toBe('ready'));
        await vi.waitFor(() => expect(b.lastState().status).toBe('ready'));

        evictThumbKey(100, 1);
        const callsBefore = vi.mocked(invoke).mock.calls.length;
        const a2 = renderHook(makeFile({ id: 1 }), 100, true);
        await vi.waitFor(() => expect(a2.lastState().status).toBe('ready'));
        expect(vi.mocked(invoke).mock.calls.length).toBeGreaterThan(callsBefore);
        const b2 = renderHook(makeFile({ id: 2 }), 100, true);
        await vi.waitFor(() => expect(b2.lastState().status).toBe('ready'));
        expect(vi.mocked(invoke).mock.calls.length).toBe(callsBefore + 1);
    });

    it('evicts the SOURCE-peer key for search-view files (folder_id ≠ view context)', async () => {
        vi.mocked(invoke).mockResolvedValue({ data_url: 'data:image/jpeg;base64,AAA', source: 'stripped' });
        const h = renderHook(makeFile({ id: 5, folder_id: 200 }), null, true);
        await vi.waitFor(() => expect(h.lastState().status).toBe('ready'));

        evictThumbKey(null, 5); // WRONG key — must not evict
        const callsBefore = vi.mocked(invoke).mock.calls.length;
        const h2 = renderHook(makeFile({ id: 5, folder_id: 200 }), null, true);
        await vi.waitFor(() => expect(h2.lastState().status).toBe('ready'));
        expect(vi.mocked(invoke).mock.calls.length).toBe(callsBefore);

        evictThumbKey(fileFolderId(makeFile({ folder_id: 200 }), null), 5); // RIGHT key
        const h3 = renderHook(makeFile({ id: 5, folder_id: 200 }), null, true);
        await vi.waitFor(() => expect(h3.lastState().status).toBe('ready'));
        expect(vi.mocked(invoke).mock.calls.length).toBe(callsBefore + 1);
    });
});

// ─── Class 2: unified pool ────────────────────────────────────────────────

describe('unified generation pool', () => {
    it(`caps concurrent generations at ${THUMB_POOL_MAX_CONCURRENT}`, async () => {
        const gates = Array.from({ length: 5 }, () => deferred<void>());
        let active = 0;
        let maxActive = 0;
        vi.mocked(invoke).mockImplementation(async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            await gates[0].promise;
            active--;
            return { data_url: 'data:image/jpeg;base64,X', source: 'stripped' };
        });
        const hooks = [1, 2, 3, 4, 5].map((i) => renderHook(makeFile({ id: i }), 100, true));
        await vi.waitFor(() => expect(maxActive).toBe(THUMB_POOL_MAX_CONCURRENT));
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
        setPlaybackBusy(true);
        const h2 = renderHook(makeFile({ id: 11 }), 100, true);
        await new Promise((r) => setTimeout(r, 50));
        expect(started).toBe(1);
        setPlaybackBusy(false);
        await vi.waitFor(() => expect(started).toBe(2));
        gate.resolve();
        await vi.waitFor(() =>
            expect(h.lastState().status === 'ready' && h2.lastState().status === 'ready').toBe(true),
        );
        h.unmount(); h2.unmount();
    });
});

// ─── Class 3: StrictMode dedupe ───────────────────────────────────────────

describe('StrictMode double-mount (fire-and-forget dedupe)', () => {
    it('enqueues exactly one generation per key across double mounts', async () => {
        let invokeCount = 0;
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') invokeCount++;
            return { data_url: 'data:image/jpeg;base64,OK', source: 'stripped' };
        });
        const h = renderHook(makeFile({ id: 20 }), 100, true);
        h.unmount();
        const h2 = renderHook(makeFile({ id: 20 }), 100, true);
        await vi.waitFor(() => expect(h2.lastState().status).toBe('ready'));
        expect(invokeCount).toBe(1);
        h2.unmount();
    });
});

// ─── Class 4: failure/none/vault semantics ────────────────────────────────

describe('failure semantics (spec §2.5 + recovery ladder)', () => {
    it('a definitive 502 enters the recovery ladder (generating, retried) — not instant session-death', async () => {
        let invokeCount = 0;
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') invokeCount++;
            return { data_url: null, source: 'none' };
        });
        vi.stubGlobal('fetch', stubFetchStatus(502));
        // Fake timers from the START — the 30s recovery timer must arm under
        // the same clock it fires on (arming real→firing fake orphans it).
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const h = renderHook(makeFile({ id: 30 }), 100, true);
        // First failure → recovery ladder arms: the card stays generating
        // (30s backoff pending), NOT failed-for-session.
        await vi.waitFor(() => expect(h.lastState().status).toBe('generating'));
        await vi.advanceTimersByTimeAsync(31_000);
        await vi.waitFor(() => expect(invokeCount).toBeGreaterThanOrEqual(2));
        vi.useRealTimers();
        h.unmount();
    });

    it('after 3 failed recovery attempts the card settles to failed (session mark)', async () => {
        let invokeCount = 0;
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') invokeCount++;
            return { data_url: null, source: 'none' };
        });
        vi.stubGlobal('fetch', stubFetchStatus(502));
        const h = renderHook(makeFile({ id: 31 }), 100, true);
        // 30s + 60s + 120s recovery ladder, all failing.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        await vi.advanceTimersByTimeAsync(215_000);
        vi.useRealTimers();
        await vi.waitFor(() => expect(h.lastState().status).toBe('failed'));
        h.unmount();
        // Session mark answers remounts without new generation.
        const before = invokeCount;
        const h2 = renderHook(makeFile({ id: 31 }), 100, true);
        await new Promise((r) => setTimeout(r, 40));
        expect(h2.lastState().status).toBe('failed');
        expect(invokeCount).toBe(before);
        h2.unmount();
    });

    it('never treats "Vault locked" as a file failure', async () => {
        vi.mocked(invoke).mockRejectedValueOnce('Vault locked');
        const h = renderHook(makeFile({ id: 40 }), 100, true);
        await vi.waitFor(() => expect(h.lastState().status).toBe('none'));
        h.unmount();
    });
});

// ─── Class 6: tier-C HTTP outcome classification ──────────────────────────

describe('fetchTierC outcome classification (stubbed fetch)', () => {
    it('ok: returns dataUrl, records spend, persists via cmd_cache_video_thumb', async () => {
        const fetchMock = stubFetchOk();
        vi.stubGlobal('fetch', fetchMock);
        const out = await __fetchTierCForTests({ folderId: 100, messageId: 7, duration: 60 });
        expect(out.kind).toBe('ok');
        if (out.kind !== 'ok') return;
        expect(out.dataUrl.startsWith('data:')).toBe(true);
        // URL contract: /thumb/{folder}/{msg}?token&time&duration&w=320
        const url = String(fetchMock.mock.calls[0][0]);
        expect(url).toBe('http://127.0.0.1:1/thumb/100/7?token=tok&time=6.000&duration=60&w=320');
        const persisted = vi.mocked(invoke).mock.calls.find((c) => c[0] === 'cmd_cache_video_thumb');
        expect(persisted).toBeDefined();
        expect((persisted![1] as Record<string, unknown>).jpegB64).toBeTruthy();
    });

    it('503 → retryable (never a session mark)', async () => {
        vi.stubGlobal('fetch', stubFetchStatus(503));
        const out = await __fetchTierCForTests({ folderId: 100, messageId: 8, duration: 60 });
        expect(out.kind).toBe('retryable');
    });

    it('429 → retryable', async () => {
        vi.stubGlobal('fetch', stubFetchStatus(429));
        const out = await __fetchTierCForTests({ folderId: 100, messageId: 9, duration: 60 });
        expect(out.kind).toBe('retryable');
    });

    it('502 → failed (definitive for this session)', async () => {
        vi.stubGlobal('fetch', stubFetchStatus(502));
        const out = await __fetchTierCForTests({ folderId: 100, messageId: 10, duration: 60 });
        expect(out.kind).toBe('failed');
    });

    it('empty blob → failed', async () => {
        vi.stubGlobal('fetch', stubFetchOk(''));
        const out = await __fetchTierCForTests({ folderId: 100, messageId: 11, duration: 60 });
        expect(out.kind).toBe('failed');
    });

    it('network error → retryable', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
        const out = await __fetchTierCForTests({ folderId: 100, messageId: 12, duration: 60 });
        expect(out.kind).toBe('retryable');
    });

    it('30s timeout → failed (fake timers; raised from 15s to match the backend ffmpeg budget)', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('fetch', stubFetchHangUntilAbort());
        const p = __fetchTierCForTests({ folderId: 100, messageId: 13, duration: 60 });
        await vi.advanceTimersByTimeAsync(0); // flush microtasks: fetch starts, timer arms
        // At 16s the fetch must STILL be pending — the old 15s client abort
        // would already have fired (this kills the timeout-revert mutant).
        let settledEarly = false;
        p.then(() => { settledEarly = true; }, () => { settledEarly = true; });
        await vi.advanceTimersByTimeAsync(16_000);
        await vi.advanceTimersByTimeAsync(0);
        expect(settledEarly).toBe(false);
        // At 30s+1s the abort fires and the outcome is 'failed'.
        await vi.advanceTimersByTimeAsync(14_001);
        await vi.advanceTimersByTimeAsync(1_001); // abort microtask + catch settle
        const out = await p;
        expect(out.kind).toBe('failed');
    });

    it('playback abort mid-fetch → busy (not failed); next dispatch pays only the 300ms floor, not the 1.5s pacing gap', async () => {
        vi.stubGlobal('fetch', stubFetchHangUntilAbort());
        const p = __fetchTierCForTests({ folderId: 100, messageId: 14, duration: 60 });
        await vi.waitFor(() => expect(vi.mocked(globalThis.fetch)).toHaveBeenCalled());
        setPlaybackBusy(true); // sweep aborts the in-flight fetch
        const out = await p;
        expect(out.kind).toBe('busy');
        setPlaybackBusy(false);
        // No completion was stamped → only the 300ms dispatch floor can defer
        // the next fetch. Wait past it, then the dispatch must go through.
        await new Promise((r) => setTimeout(r, 350));
        vi.stubGlobal('fetch', stubFetchOk());
        const out2 = await __fetchTierCForTests({ folderId: 100, messageId: 15, duration: 60 });
        expect(out2.kind).toBe('ok');
    });

    it('budget exhausted → defer without any fetch', async () => {
        __seedTierCSpendForTests(30 * 1024 * 1024);
        const fetchMock = vi.fn(async () => { throw new Error('must not be reached'); });
        vi.stubGlobal('fetch', fetchMock);
        const out = await __fetchTierCForTests({ folderId: 100, messageId: 16, duration: 60 });
        expect(out.kind).toBe('defer');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('pacing gate after a completion → defer (slot released, fetch skipped)', async () => {
        vi.stubGlobal('fetch', stubFetchOk());
        const first = await __fetchTierCForTests({ folderId: 100, messageId: 17, duration: 60 });
        expect(first.kind).toBe('ok');
        const second = await __fetchTierCForTests({ folderId: 100, messageId: 18, duration: 60 });
        expect(second.kind).toBe('defer');
        if (second.kind === 'defer') {
            expect(second.dueAt).toBeGreaterThan(Date.now());
        }
    });
});

describe('retryable outcomes requeue instead of session-marking (hook-level)', () => {
    it('a 503 tier-C leaves the key pending-requeue, not failed', async () => {
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') return { data_url: null, source: 'none' };
            return {};
        });
        vi.stubGlobal('fetch', stubFetchStatus(503));
        const h = renderHook(makeFile({ id: 50 }), 100, true);
        // The card must stay 'generating' (requeued), never 'failed'.
        await vi.waitFor(() => expect(__pendingRequeueKeysForTests()).toContain('100:50'));
        await new Promise((r) => setTimeout(r, 50));
        expect(h.lastState().status).toBe('generating');
        h.unmount();
    });

    it('a busy-aborted tier-C requeues and completes after idle (full cycle)', async () => {
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') return { data_url: null, source: 'none' };
            return {};
        });
        vi.stubGlobal('fetch', stubFetchHangUntilAbort());
        const h = renderHook(makeFile({ id: 51 }), 100, true);
        await vi.waitFor(() => expect(vi.mocked(globalThis.fetch)).toHaveBeenCalled());
        setPlaybackBusy(true); // abort mid-generation
        // The key must NOT be session-marked: status stays generating.
        await vi.waitFor(() => expect(h.lastState().status === 'failed' || h.lastState().status === 'none').toBe(false));
        expect(h.lastState().status).toBe('generating');
        setPlaybackBusy(false);
        // Idle re-pump: the requeued job runs — now let it succeed.
        vi.stubGlobal('fetch', stubFetchOk());
        await vi.waitFor(() => expect(h.lastState().status).toBe('ready'), { timeout: 3000 });
        h.unmount();
    });
});

// ─── Class 7: thumb_available fast path ───────────────────────────────────

describe('thumb_available fast path (spec §2.1, disk_only probe)', () => {
    it('thumb_available=false probes tier-B disk-only, then tier-C', async () => {
        const seen: Array<Record<string, unknown> | undefined> = [];
        vi.mocked(invoke).mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
            if (cmd === 'cmd_get_video_thumb') {
                seen.push(args);
                return { data_url: null, source: 'none' }; // disk miss
            }
            return {};
        });
        vi.stubGlobal('fetch', stubFetchOk());
        const h = renderHook(makeFile({ id: 70, thumb_available: false }), 100, true);
        await vi.waitFor(() => expect(h.lastState().status).toBe('ready'), { timeout: 3000 });
        expect(seen.length).toBe(1);
        expect(seen[0]).toMatchObject({ diskOnly: true, messageId: 70, folderId: 100 });
        h.unmount();
    });

    it('thumb_available unset probes tier-B fully (no diskOnly flag)', async () => {
        const seen: Array<Record<string, unknown> | undefined> = [];
        vi.mocked(invoke).mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
            if (cmd === 'cmd_get_video_thumb') {
                seen.push(args);
                return { data_url: 'data:image/jpeg;base64,NET', source: 'network' };
            }
            return {};
        });
        const h = renderHook(makeFile({ id: 71 }), 100, true);
        await vi.waitFor(() => expect(h.lastState().status).toBe('ready'));
        expect(seen.length).toBe(1);
        expect(seen[0]).not.toMatchObject({ diskOnly: true });
        h.unmount();
    });
});

// ─── Class 8: corrupt-JPEG in-place retry ─────────────────────────────────

describe('retryThumbFromTierC (spec edge 5: evict → retry → cap)', () => {
    it('regenerates in place via tier-C, skipping tier-B', async () => {
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') {
                return { data_url: 'data:image/jpeg;base64,CORRUPT', source: 'cache' };
            }
            return {};
        });
        vi.stubGlobal('fetch', stubFetchOk('retry-frame'));
        const h = renderHook(makeFile({ id: 80 }), 100, true);
        await vi.waitFor(() => expect(h.lastState().status).toBe('ready'));
        expect(h.lastState().dataUrl).toBe('data:image/jpeg;base64,CORRUPT');

        act(() => { retryThumbFromTierC(100, 80); });
        await vi.waitFor(() => expect(h.lastState().status).toBe('ready'), { timeout: 3000 });
        // The new frame came from tier-C ('retry-frame' b64), not tier-B.
        expect(h.lastState().dataUrl).toBe('data:image/jpeg;base64,cmV0cnktZnJhbWU=');
        const bCalls = vi.mocked(invoke).mock.calls.filter((c) => c[0] === 'cmd_get_video_thumb').length;
        expect(bCalls).toBe(1); // initial mount only — retry skipped tier-B
        h.unmount();
    });

    it('caps at 2 retries, then marks the key session-failed', async () => {
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') {
                return { data_url: 'data:image/jpeg;base64,CORRUPT', source: 'cache' };
            }
            return {};
        });
        vi.stubGlobal('fetch', stubFetchOk('still-corrupt'));
        const h = renderHook(makeFile({ id: 81 }), 100, true);
        await vi.waitFor(() => expect(h.lastState().status).toBe('ready'));

        act(() => { retryThumbFromTierC(100, 81); }); // retry 1 → tier-C ok
        await vi.waitFor(() => expect(h.lastState().status).toBe('ready'), { timeout: 3000 });

        act(() => { retryThumbFromTierC(100, 81); }); // retry 2 → tier-C ok (paced)
        await vi.waitFor(() => expect(h.lastState().status).toBe('ready'), { timeout: 4000 });

        act(() => { retryThumbFromTierC(100, 81); }); // retry 3 → capped
        await vi.waitFor(() => expect(h.lastState().status).toBe('failed'));
        h.unmount();
    });
});

// ─── Class 9: slot-free defers ────────────────────────────────────────────

describe('pacing defers release pool slots', () => {
    it('a deferred tier-C job does not starve concurrent tier-B generation', async () => {
        // id → tier-B response: 90/91 miss (tier-C), 92/93 hit (tier-B only).
        vi.mocked(invoke).mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
            if (cmd === 'cmd_get_video_thumb') {
                const mid = args?.messageId as number;
                return mid === 90 || mid === 91
                    ? { data_url: null, source: 'none' }
                    : { data_url: `data:image/jpeg;base64,B${mid}`, source: 'stripped' };
            }
            return {};
        });
        vi.stubGlobal('fetch', stubFetchOk());

        // A: tier-C ok — stamps the completion gate (1.5s pacing).
        const hA = renderHook(makeFile({ id: 90 }), 100, true);
        await vi.waitFor(() => expect(hA.lastState().status).toBe('ready'));

        // B, C, D together: B's tier-C must defer behind A's completion gate;
        // C and D's tier-B generations must complete WHILE B waits.
        const hB = renderHook(makeFile({ id: 91 }), 100, true);
        const hC = renderHook(makeFile({ id: 92 }), 100, true);
        const hD = renderHook(makeFile({ id: 93 }), 100, true);
        await vi.waitFor(() =>
            expect(hC.lastState().status === 'ready' && hD.lastState().status === 'ready').toBe(true),
        { timeout: 2000 });
        // B is still behind its 1.5s gate — and that did NOT block C/D.
        expect(hB.lastState().status).toBe('generating');
        expect(__pendingRequeueKeysForTests()).toContain('100:91');
        hA.unmount(); hB.unmount(); hC.unmount(); hD.unmount();
    });
});

// ─── enabled gate ─────────────────────────────────────────────────────────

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

// ── Phase 2 storm-fix tests (2026-09-09) ────────────────────────────────────

describe('Phase 2: storm-fix dispatch semantics', () => {
    it('F1: first-time generation does NOT fire a concurrent duration probe', async () => {
        // OLD: a generating card also enqueued the '#durp0' /duration probe —
        // the request pair that fed the cold-open storm. NEW: /thumb alone
        // runs; its ok-path publishes the duration via X-Video-Duration.
        const calls: string[] = [];
        vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
            calls.push(String(url));
            return { ok: true, status: 200, blob: async () => new Blob(['j'], { type: 'image/jpeg' }) };
        }));
        const h = renderHook(makeFile({ duration: null }), null, true);
        await vi.waitFor(() => expect(h.lastState().status).toBe('generating'));
        await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
        expect(calls.filter((u) => u.includes('/duration/'))).toHaveLength(0);
        h.unmount();
    });

    it('F2: one HTTP lane per message at a time (base-key serialization)', async () => {
        // Two lanes on ONE message (probe K#durp0 + scrub K#s0#n) must never
        // hold the pool concurrently — the backend serializes /thumb and
        // /duration per message; concurrent lanes 429 and supersede each
        // other's downloads (the storm). Hold the FIRST lane open; the second
        // must not start until it ends.
        const events: string[] = [];
        let releaseFirst: () => void = () => {};
        vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
            const u = String(url);
            if (u.includes('/thumb/') || u.includes('/duration/')) {
                const lane = u.includes('/duration/') ? 'dur' : 'thumb';
                events.push(`start:${lane}`);
                if (events.filter((e) => e.startsWith('start:')).length === 1) {
                    await new Promise<void>((r) => { releaseFirst = r; });
                }
                events.push(`end:${lane}`);
            }
            return { ok: true, status: 200, blob: async () => new Blob(['j'], { type: 'image/jpeg' }) };
        }));
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'cmd_get_video_thumb') {
                return { data_url: 'data:image/jpeg;base64,AAA', source: 'disk' };
            }
            return undefined;
        });
        // Lane A: mount → tier-B disk hit → ready; then REMOUNT so the
        // cache-hit branch (memCache path) runs its effect and enqueues the
        // dedicated duration probe.
        const h = renderHook(makeFile({ duration: null, id: 90 }), null, true);
        await vi.waitFor(() => expect(h.lastState().status).toBe('ready'));
        h.unmount();
        const h2 = renderHook(makeFile({ duration: null, id: 90 }), null, true);
        await vi.waitFor(() => expect(h2.lastState().status).toBe('ready'));
        // Lane B: scrub hook on the SAME message enqueues a bucket fetch.
        let scrubApi: { handlers: { onHoverStart: () => void } } | null = null;
        const Probe = () => {
            scrubApi = useVideoScrub(makeFile({ duration: 7200, id: 90 }), null, true, true);
            return null;
        };
        const utils = render(<Probe />);
        await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
        await act(async () => { scrubApi!.handlers.onHoverStart(); });
        // Wait PAST the 300ms tier-C pacing floor so a (correctly serialized)
        // scrub fetch would dispatch right after the probe lane ends — but
        // the probe lane is still HANGING, so with the lane fix in place the
        // scrub fetch must not start even after the pacing window elapses.
        await act(async () => { await new Promise((r) => setTimeout(r, 700)); });
        // The probe lane is still hanging; the scrub fetch must NOT have
        // started. (Lane fix removed → it starts → 'start:thumb' appears.)
        expect(events).toContain('start:dur');
        expect(events).not.toContain('start:thumb');
        expect(events).not.toContain('end:dur');
        releaseFirst();
        await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
        utils.unmount();
        h2.unmount();
    });

    it('F4: cancelScrubJob never hard-aborts the in-flight fetch', async () => {
        // OLD: ctl.abort() killed the request mid-flight (backend marker race
        // → 429 livelock; <5MB fragments → full re-bootstraps). NEW: the
        // cancel only bumps the display nonce; the fetch completes and its
        // frame lands in the session bucket store.
        let sawAbortEvent = false;
        let fetchStarted = false;
        vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
            fetchStarted = true;
            init?.signal?.addEventListener('abort', () => { sawAbortEvent = true; });
            await new Promise((r) => setTimeout(r, 120));
            return { ok: true, status: 200, blob: async () => new Blob(['j'], { type: 'image/jpeg' }) };
        }));
        let scrubApi: { handlers: { onHoverStart: () => void; onScrubEnd: () => void } } | null = null;
        const Probe = () => {
            scrubApi = useVideoScrub(makeFile({ duration: 7200, id: 77 }), null, true, true);
            return null;
        };
        const utils = render(<Probe />);
        await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
        await act(async () => { scrubApi!.handlers.onHoverStart(); });
        await act(async () => {
            await vi.waitFor(() => { expect(fetchStarted).toBe(true); });
        });
        act(() => { cancelScrubJob(null, 77); }); // hover-end mid-fetch
        await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
        expect(sawAbortEvent).toBe(false);
        utils.unmount();
    });
});

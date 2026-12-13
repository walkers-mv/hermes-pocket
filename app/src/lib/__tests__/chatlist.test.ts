/** Chat list v2: wire parsing, filter/search/sort, optimistic pin/archive, the background-runs poller. */
import { act, renderHook } from '@testing-library/react-native';
import { ApiError } from '../api';
import {
  asChatSession,
  badgeText,
  ChatListApi,
  chatTitle,
  FlagMutator,
  parseActiveRuns,
  parseChatList,
  parseUnread,
  useActiveRuns,
  visibleChats,
  type ChatSession,
} from '../chatlist';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

const chat = (id: string, over: Partial<ChatSession> = {}): ChatSession => ({
  id,
  title: null,
  preview: null,
  source: 'api_server',
  messageCount: 2,
  startedAt: 100,
  lastActive: 100,
  pinned: false,
  archived: false,
  displayTitle: null,
  temporary: false,
  expiresAt: null,
  ...over,
});

describe('wire shapes', () => {
  it('reads pinned / archived / display_title from GET /sessions', () => {
    const { sessions, hasMore } = parseChatList({
      object: 'list',
      data: [
        { id: 'a', title: null, display_title: 'what is the weather in…', pinned: true, archived: false, last_active: 5 },
        { id: 'b', title: 'Named' },
        { nope: 1 },
      ],
      has_more: true,
    });
    expect(hasMore).toBe(true);
    expect(sessions.map((s) => [s.id, s.pinned, s.archived, s.displayTitle])).toEqual([
      ['a', true, false, 'what is the weather in…'],
      ['b', false, false, null],
    ]);
  });

  it('a 1.4.0 cached session (no flags) lifts to unpinned, unarchived', () => {
    const { pinned, archived, displayTitle, ...plain } = chat('x', { pinned: true });
    void pinned;
    void archived;
    void displayTitle;
    expect(asChatSession(plain)).toMatchObject({ pinned: false, archived: false, displayTitle: null });
  });

  it('GET /runs?active=1: bare list or {data}; rows without ids are dropped', () => {
    const row = { session_id: 's1', run_id: 'r1', started_at: 9, detached: true, last_seq: 41 };
    const want = [{ sessionId: 's1', runId: 'r1', startedAt: 9, detached: true, lastSeq: 41 }];
    expect(parseActiveRuns([row, { run_id: 'x' }])).toEqual(want);
    expect(parseActiveRuns({ data: [row] })).toEqual(want);
    expect(parseActiveRuns(null)).toEqual([]);
  });

  it('unread count: read_at null, capped by the page', () => {
    expect(parseUnread({ data: [{ read_at: null }, { read_at: 5 }, { read_at: null }], has_more: false })).toEqual({ count: 2, more: false });
    expect(parseUnread({ data: [{ read_at: null }, { read_at: null }], has_more: true })).toEqual({ count: 2, more: true });
    expect(badgeText({ count: 0, more: false })).toBeNull();
    expect(badgeText({ count: 3, more: false })).toBe('3');
    expect(badgeText({ count: 50, more: true })).toBe('50+');
    expect(badgeText({ count: 120, more: false })).toBe('99+');
    expect(badgeText(null)).toBeNull();
  });
});

describe('filter, search, sort', () => {
  const all = [
    chat('plain', { lastActive: 300, title: 'Groceries' }),
    chat('pinned', { lastActive: 100, pinned: true, displayTitle: 'plan the garden beds' }),
    chat('old', { lastActive: 200 }),
    chat('arch', { archived: true, lastActive: 400 }),
    chat('pinarch', { archived: true, pinned: true }),
    chat('cron_job1_20261127', { source: 'cron', title: 'Morning brief · 07:00' }),
    chat('sub', { source: 'subagent' }),
  ];
  const ids = (xs: ChatSession[]) => xs.map((s) => s.id);

  it('All: not archived, no cron or subagent, pinned first then newest', () => {
    expect(ids(visibleChats(all, 'all'))).toEqual(['pinned', 'plain', 'old']);
  });
  it('Pinned: pinned and not archived', () => {
    expect(ids(visibleChats(all, 'pinned'))).toEqual(['pinned']);
  });
  it('From cron: cron runs only (by source or cron_ id prefix)', () => {
    expect(ids(visibleChats(all, 'cron'))).toEqual(['cron_job1_20261127']);
    expect(ids(visibleChats([chat('cron_x_1', { source: null })], 'cron'))).toEqual(['cron_x_1']);
  });
  it('Archived: archived only (a pinned archived chat shows here, not in Pinned)', () => {
    expect(ids(visibleChats(all, 'archived'))).toEqual(['pinarch', 'arch']);
  });
  it('search matches display_title as well as title and preview', () => {
    expect(ids(visibleChats(all, 'all', 'GARDEN'))).toEqual(['pinned']);
    expect(ids(visibleChats(all, 'all', 'groc'))).toEqual(['plain']);
    expect(ids(visibleChats(all, 'all', '  '))).toEqual(['pinned', 'plain', 'old']);
  });
  it('title falls back to display_title, then Untitled', () => {
    expect(chatTitle({ title: 'T', displayTitle: 'd' })).toBe('T');
    expect(chatTitle({ title: null, displayTitle: 'd' })).toBe('d');
    expect(chatTitle({ title: '', displayTitle: null })).toBe('Untitled');
  });
});

describe('ChatListApi routes', () => {
  it('pin/archive are PUT to set and DELETE to clear; list passes ?filter=', async () => {
    const request = jest.fn(async () => ({ data: [] }));
    const api = new ChatListApi({ request } as never);
    await api.setFlag('a b', 'pinned', true);
    await api.setFlag('a b', 'archived', false);
    await api.list('cron');
    expect(request.mock.calls).toEqual([
      ['/sessions/a%20b/pin', { method: 'PUT' }],
      ['/sessions/a%20b/archive', { method: 'DELETE' }],
      ['/sessions?limit=100&offset=0&filter=cron'],
    ]);
  });
});

describe('optimistic pin/archive', () => {
  function harness(initial: ChatSession[]) {
    let list = initial;
    const snapshots: ChatSession[][] = [];
    const update = (fn: (p: ChatSession[]) => ChatSession[]) => {
      list = fn(list);
      snapshots.push(list);
    };
    return { get: () => list, snapshots, update };
  }

  it('flips at once, keeps it on success', async () => {
    const h = harness([chat('a'), chat('b')]);
    let resolve!: () => void;
    const call = jest.fn(() => new Promise<void>((r) => (resolve = r)));
    const m = new FlagMutator(h.update, call);
    const p = m.set('a', 'archived', true);
    expect(h.get().find((s) => s.id === 'a')!.archived).toBe(true); // before the bridge answers
    expect(visibleChats(h.get(), 'all').map((s) => s.id)).toEqual(['a', 'b'].filter((x) => x !== 'a'));
    resolve();
    await expect(p).resolves.toEqual({ ok: true });
    expect(call).toHaveBeenCalledWith('a', 'archived', true);
    expect(h.get().find((s) => s.id === 'a')!.archived).toBe(true);
  });

  it('rolls back that one flag when the bridge refuses', async () => {
    const h = harness([chat('a', { pinned: false, archived: false }), chat('b')]);
    const boom = new ApiError('Bridge error 500', 500, 'http');
    const m = new FlagMutator(h.update, async () => {
      throw boom;
    });
    const r = await m.set('a', 'pinned', true);
    expect(r).toEqual({ ok: false, error: boom });
    expect(h.snapshots.map((l) => l[0].pinned)).toEqual([true, false]);
    expect(h.get()[1]).toEqual(chat('b')); // other rows untouched
  });

  it('a slow failure does not undo a newer change (e.g. a quick Undo)', async () => {
    const h = harness([chat('a')]);
    let failFirst!: (e: unknown) => void;
    const call = jest
      .fn<Promise<void>, [string, 'pinned' | 'archived', boolean]>()
      .mockImplementationOnce(() => new Promise<void>((_r, rej) => (failFirst = rej)))
      .mockImplementationOnce(async () => {});
    const m = new FlagMutator(h.update, call);
    const first = m.set('a', 'archived', true);
    await m.set('a', 'archived', false); // Undo, succeeds
    failFirst(new Error('late'));
    await first;
    expect(h.get()[0].archived).toBe(false);
  });
});

describe('background-runs strip refresh', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const run = (id: string) => ({ session_id: `s_${id}`, run_id: id, started_at: 1, detached: true, last_seq: 3 });

  it('polls while enabled, updates the strip, keeps the last list on a transient error', async () => {
    const request = jest
      .fn()
      .mockResolvedValueOnce({ data: [run('r1')] })
      .mockResolvedValueOnce({ data: [run('r1'), run('r2')] })
      .mockRejectedValueOnce(new ApiError('Network request failed', null, 'network'))
      .mockResolvedValueOnce({ data: [] });
    const api = new ChatListApi({ request } as never);
    const r = await renderHook(() => useActiveRuns(api, true, 1000));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(r.result.current.runs.map((x) => x.runId)).toEqual(['r1']);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1000);
    });
    expect(r.result.current.runs.map((x) => x.runId)).toEqual(['r1', 'r2']);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1000);
    });
    expect(r.result.current.runs.map((x) => x.runId)).toEqual(['r1', 'r2']); // error: unchanged
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1000);
    });
    expect(r.result.current.runs).toEqual([]); // finished runs leave the strip
    expect(request).toHaveBeenCalledWith('/runs?active=1', { timeoutMs: 8000 });
  });

  it('does not poll while disabled (screen unfocused / offline); refresh() still works', async () => {
    const request = jest.fn().mockResolvedValue({ data: [run('r1')] });
    const api = new ChatListApi({ request } as never);
    const r = await renderHook(() => useActiveRuns(api, false, 1000));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5000);
    });
    expect(request).not.toHaveBeenCalled();
    await act(async () => {
      await r.result.current.refresh();
    });
    expect(r.result.current.runs.map((x) => x.runId)).toEqual(['r1']);
  });

  it('an older bridge without the route (plain 404) hides the strip and stops polling', async () => {
    const request = jest.fn().mockRejectedValue(new ApiError('Not Found', 404, 'not_found'));
    const api = new ChatListApi({ request } as never);
    const r = await renderHook(() => useActiveRuns(api, true, 1000));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5000);
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(r.result.current.runs).toEqual([]);
  });
});

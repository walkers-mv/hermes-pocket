/**
 * RD-A2 lib pieces: B3 trigger parsing on approval cards, the run summary text/dots,
 * the B6 runs client, sticky per-chat tool narrowing, and useChat's `opened` /
 * `noQueue` (a narrowed chat's text is never queued without its tools).
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { ApiError } from '../api';
import { approvalFromCard } from '../approvals';
import { artifactTitle, parseCard, parseCardTrigger } from '../cards';
import type { ChatItem, ToolActivity } from '../chat';
import { approvalRecordText, contextChip, parseContext, shortModel } from '../chatSurface';
import { memoryStore, Outbox } from '../outbox';
import { parseHealth, type ChatEvent, type Health, type Message } from '../protocol';
import { fetchRuns, parseRuns, runDurations } from '../runs';
import {
  allOn,
  liveOff,
  parseToolsetsParam,
  resetToggleMemory,
  setToggleStore,
  stateFromOn,
  toolsChipLabel,
  useToolToggles,
  decodeToggles,
  encodeToggles,
  type StoredToggles,
  type ToggleStore,
} from '../toolToggles';
import { runDurationMs, runSummaryText, runSummaryView } from '../tools';
import { NARROWED_NOT_QUEUED_NOTICE, NARROWED_TURN_ENDED_NOTICE, useChat } from '../useChat';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-sqlite', () => ({ openDatabaseSync: jest.fn() }));
jest.mock('../cache', () => ({ cache: { messages: () => [], setMessages: () => {} } }));

const AP = '0123456789abcdef0123456789abcdef';
const approvalWire = (approval: unknown) => ({
  v: 1,
  id: 'c_ap_1',
  kind: 'approval',
  author: 'bridge',
  actions: [
    { id: 'once', label: 'Allow once', action: { type: 'approve', approval: 'run_1', approval_id: AP, choice: 'once' } },
    { id: 'deny', label: 'Deny', action: { type: 'approve', approval: 'run_1', approval_id: AP, choice: 'deny' } },
  ],
  text: 'Approval needed: Restart — systemctl restart frigate. Answer it in an app that supports approvals; unanswered means denied.',
  approval,
});

describe('B3 approval.trigger on cards', () => {
  it('present: kept in wire shape, structured command/description, read by approvalFromCard', () => {
    const c = parseCard(
      approvalWire({
        run_id: 'run_1',
        approval_id: AP,
        command: 'systemctl restart frigate',
        description: 'Restart a service',
        trigger: { label: 'Ask · service restart', rule: 'ask', pattern_keys: ['svc_restart'], smart: false },
      }),
    )!;
    expect(c.approval).toMatchObject({
      command: 'systemctl restart frigate',
      description: 'Restart a service',
      trigger: { label: 'Ask · service restart', rule: 'ask', pattern_keys: ['svc_restart'], smart: false },
    });
    const m = approvalFromCard(c, 's1', 'Frigate')!;
    expect(m).toMatchObject({ command: 'systemctl restart frigate', description: 'Restart a service', sessionTitle: 'Frigate' });
    expect(m.trigger).toEqual({ label: 'Ask · service restart', rule: 'ask', patternKeys: ['svc_restart'], smart: false });
  });

  it('absent (bridge without B3): no trigger, command from the fallback text', () => {
    const c = parseCard(approvalWire(undefined))!;
    expect(c.approval?.trigger).toBeNull();
    const m = approvalFromCard(c, 's1', null)!;
    expect(m.trigger).toBeNull();
    expect(m.command).toBe('systemctl restart frigate');
  });

  it('garbage: wrong types are dropped, never thrown', () => {
    expect(parseCardTrigger(null)).toBeNull();
    expect(parseCardTrigger('ask')).toBeNull();
    expect(parseCardTrigger([1, 2])).toBeNull();
    expect(parseCardTrigger({ label: 7, rule: 'maybe', pattern_keys: 'x', smart: 'yes' })).toBeNull();
    expect(parseCardTrigger({ label: 'x'.repeat(300), rule: 'nope', pattern_keys: [1, '', 'k', 'y'.repeat(200)], smart: true })).toEqual({
      label: 'x'.repeat(120),
      rule: null,
      pattern_keys: ['k'],
      smart: true,
    });
    const c = parseCard(approvalWire({ trigger: { rule: 42 }, command: 99 }))!;
    expect(c.approval?.trigger).toBeNull();
    expect(c.approval?.command).toBeUndefined();
  });

  it('structured fields for another approval than the buttons are ignored', () => {
    const c = parseCard(approvalWire({ approval_id: 'ffffffffffffffffffffffff', command: 'rm -rf /', trigger: { label: 'Auto', rule: 'auto' } }))!;
    expect(c.approval?.command).toBeUndefined();
    expect(c.approval?.trigger).toBeNull();
  });

  it('F2: approval.command_complete is kept only as a boolean; absent → undefined (fail closed downstream)', () => {
    expect(parseCard(approvalWire({ command: 'ls', command_complete: true }))!.approval?.commandComplete).toBe(true);
    expect(parseCard(approvalWire({ command: 'ls', command_complete: false }))!.approval?.commandComplete).toBe(false);
    expect(parseCard(approvalWire({ command: 'ls' }))!.approval?.commandComplete).toBeUndefined();
    // Present but not a real `true` → false (stricter than absent).
    expect(parseCard(approvalWire({ command: 'ls', command_complete: 'true' }))!.approval?.commandComplete).toBe(false);
    // Another approval's fields are dropped with it.
    expect(parseCard(approvalWire({ approval_id: 'ffffffffffffffffffffffff', command_complete: true }))!.approval?.commandComplete).toBeUndefined();
    // approvalFromCard reads it: false → not complete even with a command.
    const m = approvalFromCard(parseCard(approvalWire({ command: 'ls', command_complete: false }))!, 's1', null)!;
    expect(m.commandComplete).toBe(false);
    const fallback = approvalFromCard(parseCard(approvalWire(undefined))!, 's1', null)!;
    expect(fallback.commandComplete).toBe(false); // reconstructed from text: display only
  });

  it('artifact card title: the card title, else the fallback text without its prefix', () => {
    expect(artifactTitle({ title: 'Frigate uptime', text: 'Artifact: x' })).toBe('Frigate uptime');
    expect(artifactTitle({ text: 'Artifact: Frigate uptime' })).toBe('Frigate uptime');
    expect(artifactTitle({ text: '' })).toBe('Artifact');
  });
});

const T0 = 1_800_000_000;
const tool = (name: string, status: ToolActivity['status'], s: number | null, e: number | null, durationMs?: number): ToolActivity => ({
  name,
  status,
  preview: '',
  startedAt: s,
  endedAt: e,
  ...(durationMs !== undefined ? { durationMs } : {}),
});
const reply = (tools: ToolActivity[], over: Partial<ChatItem> = {}): ChatItem => ({ id: 'm1', role: 'assistant', content: 'ok', status: 'done', tools, ...over });

describe('run summary', () => {
  it('finished: "Worked 42s · 4 tools" from first start to last end; one dot per step', () => {
    const v = runSummaryView(
      reply([tool('terminal', 'completed', T0, T0 + 5), tool('read_file', 'completed', T0 + 6, T0 + 7), tool('web_search', 'completed', T0 + 8, T0 + 30), tool('terminal', 'completed', T0 + 31, T0 + 42)]),
    );
    expect(runSummaryText(v)).toBe('Worked 42s · 4 tools');
    expect(v.dots).toEqual(['done', 'done', 'done', 'done']);
  });

  it('Hermes’s own duration wins for the last end; failures are counted', () => {
    const tools = [tool('terminal', 'completed', T0, null, 2500), tool('web_search', 'failed', T0 + 1, T0 + 1.5)];
    expect(runDurationMs(tools)).toBe(2500);
    const v = runSummaryView(reply(tools));
    expect(runSummaryText(v)).toBe('Worked 2.5s · 2 tools · 1 failed');
    expect(v.dots).toEqual(['done', 'failed']);
  });

  it('live: the running step is the accent dot; text says Working (the clock is the component’s)', () => {
    const v = runSummaryView(reply([tool('terminal', 'completed', T0, T0 + 1), tool('terminal', 'running', T0 + 2, null)], { status: 'streaming' }));
    expect(v.state).toBe('running');
    expect(v.dots).toEqual(['done', 'live']);
    expect(v.startedAt).toBe(T0);
    expect(runSummaryText(v, { elapsed: '12s' })).toBe('Working 12s · 2 tools');
  });

  it('stream dropped: paused, the in-flight dot is held', () => {
    const v = runSummaryView(reply([tool('terminal', 'running', T0, null)], { status: 'streaming', reconnecting: 1 }));
    expect(runSummaryText(v)).toBe('Paused · 1 tool');
    expect(v.dots).toEqual(['held']);
  });

  it('history (names only): "Used 3 tools", or B6’s duration when matched', () => {
    const v = runSummaryView(reply([tool('a', 'completed', null, null), tool('b', 'completed', null, null), tool('c', 'completed', null, null)]));
    expect(runSummaryText(v)).toBe('Used 3 tools');
    expect(runSummaryText(v, { durationMs: 42_000 })).toBe('Worked 42s · 3 tools');
  });

  it('long runs cap the dots and count the rest', () => {
    const v = runSummaryView(reply(Array.from({ length: 20 }, (_, i) => tool('t', 'completed', T0 + i, T0 + i + 0.5))), 12);
    expect(v.dots).toHaveLength(12);
    expect(v.more).toBe(8);
  });
});

describe('B6 runs client', () => {
  it('parses a bare list or {data}, oldest first, skipping junk', () => {
    const raw = [
      { run_id: 'r2', started_at: 200, ended_at: 260, status: 'done', tool_count: 2, duration_s: 60 },
      { run_id: 'r1', started_at: 100, ended_at: 130, tool_count: 3 },
      { nope: true },
    ];
    expect(parseRuns(raw).map((r) => r.runId)).toEqual(['r1', 'r2']);
    expect(parseRuns({ data: raw })).toHaveLength(2);
    expect(parseRuns('x')).toEqual([]);
  });

  it('pairs newest-first by tool count and stops at the first mismatch', () => {
    const names = (n: number) => Array.from({ length: n }, () => tool('t', 'completed', null, null));
    const items: ChatItem[] = [
      reply(names(5), { id: 'a' }),
      reply(names(3), { id: 'b' }),
      reply(names(2), { id: 'c' }),
    ];
    const runs = parseRuns([
      { run_id: 'r0', started_at: 1, tool_count: 9, duration_s: 9 },
      { run_id: 'r1', started_at: 2, ended_at: 32, tool_count: 3 },
      { run_id: 'r2', started_at: 3, tool_count: 2, duration_s: 42 },
    ]);
    expect(runDurations(items, runs)).toEqual({ c: 42_000, b: 30_000 });
  });

  it('an older bridge: unsupported (404 without a server code); other errors throw', async () => {
    const client = { request: jest.fn(async () => Promise.reject(new ApiError('Not Found', 404, 'http'))) };
    await expect(fetchRuns(client, 's1')).resolves.toBe('unsupported');
    expect(client.request).toHaveBeenCalledWith('/sessions/s1/runs?limit=20', { timeoutMs: 8000 });
    client.request.mockImplementation(async () => Promise.reject(new ApiError('boom', 500, 'http')));
    await expect(fetchRuns(client, 's1')).rejects.toThrow('boom');
  });
});

describe('header chip helpers and the approval record', () => {
  it('model and ctx chips', () => {
    expect(shortModel('anthropic/claude-x-1')).toBe('claude-x-1');
    expect(shortModel(null)).toBe('model');
    expect(shortModel('a-very-long-model-name-indeed')).toHaveLength(18);
    expect(contextChip(null).label).toBe('ctx —');
    expect(contextChip(parseContext({ percent: null })).label).toBe('ctx —');
    expect(contextChip(parseContext({ percent: 37.6 }))).toMatchObject({ label: 'ctx 38%', level: 'ok' });
  });

  it('record text only once the approval stops waiting', () => {
    expect(approvalRecordText({ status: 'pending', secondsLeft: 10, error: null })).toBeNull();
    expect(approvalRecordText({ status: 'resolved', choice: 'once' })).toBe('Approved once');
    expect(approvalRecordText({ status: 'resolved', choice: 'once' }, true)).toBe('Approved · rule saved');
    expect(approvalRecordText({ status: 'resolved', choice: 'deny' })).toBe('Denied');
    expect(approvalRecordText({ status: 'expired' })).toMatch(/^Expired/);
  });
});

const SETS = [
  { name: 'web', label: 'Web', description: null, enabled: true },
  { name: 'terminal', label: 'Terminal', description: null, enabled: true },
  { name: 'browser', label: 'Browser', description: null, enabled: false },
];

describe('sticky per-chat tool narrowing', () => {
  let saved: Record<string, StoredToggles>;
  let prev: ToggleStore;
  beforeEach(() => {
    resetToggleMemory();
    saved = {};
    prev = setToggleStore({ load: (id) => saved[id] ?? null, save: (id, off) => void (saved[id] = off) });
  });
  afterEach(() => setToggleStore(prev));

  it('chip label, stale names, C4 params', () => {
    const on = SETS.filter((t) => t.enabled);
    expect(toolsChipLabel(allOn, on, true)).toBe('all tools');
    expect(toolsChipLabel({ off: ['terminal'] }, on, true)).toBe('1 tool');
    expect(toolsChipLabel({ off: ['terminal'] }, on, false)).toBe('all tools');
    expect(toolsChipLabel(allOn, [], true)).toBeNull();
    expect(liveOff({ off: ['gone', 'web'] }, on)).toEqual({ off: ['web'] });
    // R3: never turned back into "all on"; all-off is a conflict the user resolves.
    expect(liveOff({ off: ['web', 'terminal'] }, on)).toEqual({ off: ['web', 'terminal'] });
    expect(stateFromOn(['web'], on)).toEqual({ off: ['terminal'] });
    expect(stateFromOn(['nope'], on)).toBeNull();
    expect(parseToolsetsParam(' web, terminal ,web,bad name')).toEqual(['web', 'terminal']);
    expect(parseToolsetsParam('')).toBeNull();
    expect(parseToolsetsParam(undefined)).toBeNull();
  });

  it('a narrowing is stored per session and comes back on the next open; other chats are untouched', async () => {
    const a = await renderHook(() => useToolToggles('s1', SETS, true));
    expect(a.result.current.chipLabel).toBe('all tools');
    expect(a.result.current.toolsets.map((t) => t.name)).toEqual(['web', 'terminal']); // disabled not togglable
    await act(async () => a.result.current.flip('terminal'));
    expect(a.result.current.narrowTo).toEqual(['web']);
    expect(a.result.current.chipLabel).toBe('1 tool');
    expect(saved.s1).toEqual(['terminal']);
    await a.unmount();

    const other = await renderHook(() => useToolToggles('s2', SETS, true));
    expect(other.result.current.narrowTo).toBeUndefined();
    await other.unmount();

    const again = await renderHook(() => useToolToggles('s1', SETS, true));
    expect(again.result.current.narrowTo).toEqual(['web']);
    await act(async () => again.result.current.reset());
    expect(saved.s1).toEqual([]);
    expect(again.result.current.narrowTo).toBeUndefined();
    await again.unmount();
  });

  it('R3: the only tool left on disappears from the box: unresolved conflict, stored choice kept, never all on', async () => {
    saved.s1 = ['web']; // terminal on
    const onlyWeb = [{ name: 'web', label: 'Web', description: null, enabled: true }, SETS[2]];
    const h = await renderHook(({ all }: { all: typeof SETS }) => useToolToggles('s1', all, true), { initialProps: { all: SETS } });
    expect(h.result.current.status).toBe('narrowed');
    await h.rerender({ all: onlyWeb });
    expect(h.result.current.status).toBe('unresolved');
    expect(h.result.current.conflict).toBe(true);
    expect(h.result.current.narrowTo).toBeUndefined();
    expect(h.result.current.chipLabel).toBe('pick tools');
    expect(saved.s1).toEqual(['web']); // untouched
    // Terminal comes back: the restriction applies again as it was.
    await h.rerender({ all: SETS });
    expect(h.result.current.status).toBe('narrowed');
    expect(h.result.current.narrowTo).toEqual(['terminal']);
    // Conflict again; the user switches web back on → an explicit choice, stored.
    await h.rerender({ all: onlyWeb });
    expect(h.result.current.status).toBe('unresolved');
    await act(async () => h.result.current.flip('web'));
    expect(h.result.current.status).toBe('all');
    expect(saved.s1).toEqual([]);
    // (Deny-list semantics: a toolset the box adds later is allowed, as before; not a conflict.)
    await h.unmount();
  });

  describe('N1: an unmatched allowlist stays a conflict until the user resolves it', () => {
    const A = { name: 'a', label: 'A', description: null, enabled: true };
    const B = { name: 'b', label: 'B', description: null, enabled: true };
    const C = { name: 'c', label: 'C', description: null, enabled: true };
    type Sets = (typeof A)[] | null;
    const mount = (id: string, all: Sets, initialOn: string[] | null = null) =>
      renderHook(({ all: a }: { all: Sets }) => useToolToggles(id, a, true, initialOn), { initialProps: { all } });
    const conflicted = (r: { status: string; conflict: boolean; narrowTo?: string[]; chipLabel: string | null }) => {
      expect(r.status).toBe('unresolved');
      expect(r.conflict).toBe(true);
      expect(r.narrowTo).toBeUndefined();
      expect(r.chipLabel).toBe('pick tools');
    };

    it('initial conflict is stored as the allowlist (versioned value, same key), not as today’s names off', async () => {
      const h = await mount('n0', null, ['x']);
      expect(h.result.current.status).toBe('unresolved');
      expect(h.result.current.conflict).toBe(false); // still loading
      await h.rerender({ all: [A, B] });
      await waitFor(() => expect(saved.n0).toEqual({ v: 2, off: [], unmatchedOn: ['x'] }));
      conflicted(h.result.current);
      // The switches show everything off so the user picks.
      expect(h.result.current.toggles).toEqual({ off: ['a', 'b'] });
      await h.unmount();
    });

    it('1. conflict → an additional toolset appears: still a conflict (C is not silently allowed)', async () => {
      const h = await mount('n1', [A, B], ['x']);
      await waitFor(() => expect(h.result.current.conflict).toBe(true));
      await h.rerender({ all: [A, B, C] });
      conflicted(h.result.current);
      await h.unmount();
    });

    it('2. conflict → a completely replaced inventory: still a conflict (never all tools)', async () => {
      const h = await mount('n2', [A, B], ['x']);
      await waitFor(() => expect(h.result.current.conflict).toBe(true));
      await h.rerender({ all: [C] });
      conflicted(h.result.current);
      await h.rerender({ all: [] });
      expect(h.result.current.status).toBe('unresolved');
      await h.unmount();
    });

    it('3. conflict → remount (memory and kv) → changed inventory: still a conflict', async () => {
      const h = await mount('n3', [A, B], ['x']);
      await waitFor(() => expect(h.result.current.conflict).toBe(true));
      await h.unmount();
      resetToggleMemory();
      const again = await mount('n3', null);
      expect(again.result.current.status).toBe('unresolved'); // before any list
      await again.rerender({ all: [C] });
      conflicted(again.result.current);
      await again.rerender({ all: [A, B, C] });
      conflicted(again.result.current);
      await again.unmount();
    });

    it('4. conflict → explicit pick: an ordinary deny-list from then on', async () => {
      const h = await mount('n4', [A, B], ['x']);
      await waitFor(() => expect(h.result.current.conflict).toBe(true));
      await act(async () => h.result.current.flip('b'));
      expect(h.result.current.status).toBe('narrowed');
      expect(h.result.current.narrowTo).toEqual(['b']);
      expect(saved.n4).toEqual(['a']); // plain array again
      // Ordinary deny-list semantics (owner's decision): a later toolset is allowed.
      await h.rerender({ all: [A, B, C] });
      expect(h.result.current.narrowTo).toEqual(['b', 'c']);
      await h.unmount();
    });

    it('5. conflict → Use all tools: cleared, nothing stored', async () => {
      const h = await mount('n5', [A, B], ['x']);
      await waitFor(() => expect(h.result.current.conflict).toBe(true));
      await act(async () => h.result.current.reset());
      expect(h.result.current.status).toBe('all');
      expect(h.result.current.conflict).toBe(false);
      expect(saved.n5).toEqual([]);
      await h.unmount();
    });

    it('decode/encode: old arrays read as before; junk is no restriction; v2 round-trips', () => {
      expect(decodeToggles(['a'])).toEqual({ off: ['a'] });
      expect(decodeToggles({ v: 2, off: [], unmatchedOn: ['x'] })).toEqual({ off: [], unmatchedOn: ['x'] });
      expect(decodeToggles({ v: 2, off: ['a'], unmatchedOn: [] })).toEqual({ off: ['a'] });
      expect(decodeToggles({ v: 9 })).toBeNull();
      expect(decodeToggles('a')).toBeNull();
      expect(encodeToggles({ off: ['a'] })).toEqual(['a']);
      expect(encodeToggles({ off: [], unmatchedOn: ['x'] })).toEqual({ v: 2, off: [], unmatchedOn: ['x'] });
    });
  });

  it('never switches off the last tool; hidden toggles never narrow the send', async () => {
    const h = await renderHook(() => useToolToggles('s3', SETS, false));
    await act(async () => h.result.current.flip('web'));
    expect(h.result.current.narrowTo).toBeUndefined(); // control unavailable on this box
    await h.unmount();
    const v = await renderHook(() => useToolToggles('s4', SETS, true));
    await act(async () => v.result.current.flip('web'));
    await act(async () => v.result.current.flip('terminal'));
    expect(v.result.current.narrowTo).toEqual(['terminal']);
    await v.unmount();
  });

  it('C4 initial toolsets apply once the list is known, and stick', async () => {
    let sets: typeof SETS | null = null;
    const h = await renderHook(() => useToolToggles('s5', sets, true, ['terminal']));
    expect(h.result.current.narrowTo).toBeUndefined();
    sets = SETS;
    await h.rerender({});
    await waitFor(() => expect(h.result.current.narrowTo).toEqual(['terminal']));
    expect(saved.s5).toEqual(['web']);
    await h.unmount();
  });
});

// ------------------------------------------------------------ useChat

type Sink = (e: ChatEvent) => void;
const mockClient = {
  messages: jest.fn(async (): Promise<Message[]> => []),
  sendMessage: jest.fn(),
  resumeStream: jest.fn(),
  cancel: jest.fn(async () => {}),
  steer: jest.fn(async (_id: string, _text: string) => {}),
  request: jest.fn(async () => ({ data: [] })),
};
const mockApp = {
  client: mockClient,
  conn: 'ok',
  health: parseHealth({ status: 'ok', commands: { steer: { available: true, reason: null } } }) as Health | null,
  outbox: new Outbox(memoryStore()),
  touchOutbox: jest.fn(),
  reportError: jest.fn(),
  outboxVersion: 0,
  trackStream: () => () => {},
};
jest.mock('../AppContext', () => ({ useApp: () => mockApp }));

describe('useChat: opened and noQueue', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockApp.conn = 'ok';
    mockApp.outbox = new Outbox(memoryStore());
    mockClient.request.mockImplementation(async () => ({ data: [] }));
    mockClient.steer.mockImplementation(async () => {});
    mockClient.sendMessage.mockImplementation(
      (_i: string, _t: string, onEvent: Sink) =>
        new Promise<void>(() => {
          onEvent({ kind: 'run.started', runId: 'r1', seq: 1 } as ChatEvent);
        }),
    );
  });

  it('`opened` turns true once the open-time run check is done', async () => {
    let release: (v: { data: never[] }) => void = () => {};
    mockClient.request.mockImplementation(() => new Promise<{ data: never[] }>((r) => (release = r)));
    const r = await renderHook(() => useChat('s1'));
    expect(r.result.current.opened).toBe(false);
    await act(async () => release({ data: [] }));
    await waitFor(() => expect(r.result.current.opened).toBe(true));
  });

  it('a narrowed steer whose turn already ended comes back to the composer, never queued', async () => {
    mockClient.steer.mockRejectedValue(new ApiError('gone', 409, 'http', { code: 'run_not_started' }));
    const onRestoreDraft = jest.fn();
    const onNotice = jest.fn();
    const r = await renderHook(() => useChat('s1', { onRestoreDraft, onNotice }));
    await waitFor(() => expect(r.result.current.opened).toBe(true));
    await act(async () => r.result.current.send('turn the heater on'));
    await waitFor(() => expect(r.result.current.state.busy).toBe(true));
    await act(async () => r.result.current.send('only the bedroom', { noQueue: true }));
    await waitFor(() => expect(onRestoreDraft).toHaveBeenCalledWith('only the bedroom'));
    expect(onNotice).toHaveBeenCalledWith(NARROWED_TURN_ENDED_NOTICE);
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
  });

  it('offline: a narrowed send is not queued (plain text would run with every tool on)', async () => {
    mockApp.conn = 'offline';
    const onRestoreDraft = jest.fn();
    const onNotice = jest.fn();
    const r = await renderHook(() => useChat('s1', { onRestoreDraft, onNotice }));
    let d: string | undefined;
    await act(async () => {
      d = r.result.current.send('hello', { noQueue: true });
    });
    // F5: a synchronous refusal says so and leaves the text with the caller (no restore → no duplicate).
    expect(d).toBe('refused');
    expect(onRestoreDraft).not.toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith(NARROWED_NOT_QUEUED_NOTICE);
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
    await act(async () => {
      d = r.result.current.send('plain');
    });
    expect(d).toBe('queued');
    expect(mockApp.outbox.forSession('s1').map((e) => e.text)).toEqual(['plain']);
  });
});

describe('forgetToolToggles', () => {
  it('deletes the chat’s key from the cache kv table and its memory copy', () => {
    const runSync = jest.fn();
    const sqlite = jest.requireMock('expo-sqlite') as { openDatabaseSync: jest.Mock };
    sqlite.openDatabaseSync.mockReturnValue({ execSync: jest.fn(), runSync, getFirstSync: jest.fn(() => null) });
    jest.isolateModules(() => {
      const tt = jest.requireActual('../toolToggles') as typeof import('../toolToggles');
      tt.forgetToolToggles('s1');
    });
    expect(runSync).toHaveBeenCalledWith('DELETE FROM kv WHERE k = ?', ['tools-off:v1:s1']);
  });
});

describe('F6 handoff ids', () => {
  const h = jest.requireActual('../handoff') as typeof import('../handoff');
  beforeEach(() => h.clearHandoffs());

  it('keys by a valid id, else by session; never by text', () => {
    expect(h.handoffKey('h_abc_12345678', 's1')).toBe('h:h_abc_12345678');
    expect(h.handoffKey('bad id!', 's1')).toBe('s:s1');
    expect(h.handoffKey(undefined, 's1')).toBe('s:s1');
    expect(h.newHandoffId()).toMatch(/^h_[a-z0-9]+_[a-z0-9]{16}$/);
    expect(h.newHandoffId()).not.toBe(h.newHandoffId());
  });

  it('consumed once, bounded, cleared on teardown', () => {
    expect(h.consumeHandoff('h:a')).toBe(true);
    expect(h.consumeHandoff('h:a')).toBe(false);
    for (let i = 0; i < 200; i++) h.consumeHandoff(`h:x${i}`);
    expect(h.handoffCount()).toBe(h.HANDOFF_MAX);
    expect(h.handoffSeen('h:a')).toBe(false); // the oldest dropped out
    h.clearHandoffs();
    expect(h.handoffCount()).toBe(0);
  });
});

describe('F4 tool scope status', () => {
  const on = [
    { name: 'web', label: 'Web', description: null },
    { name: 'terminal', label: 'Terminal', description: null },
  ];
  it('all / narrowed / unresolved', () => {
    const { toolScopeStatus } = jest.requireActual('../toolToggles') as typeof import('../toolToggles');
    expect(toolScopeStatus({ off: [] }, [], false)).toBe('all');
    expect(toolScopeStatus({ off: ['terminal'] }, on, true)).toBe('narrowed');
    expect(toolScopeStatus({ off: ['terminal'] }, [], true)).toBe('unresolved'); // list not loaded
    expect(toolScopeStatus({ off: ['terminal'] }, on, false)).toBe('unresolved'); // capability unknown/off
    expect(toolScopeStatus({ off: ['gone'] }, on, true)).toBe('all'); // only a stale name: everything known stays allowed
    expect(toolScopeStatus({ off: ['web', 'terminal'] }, on, true)).toBe('unresolved'); // R3: excludes all known
    expect(toolScopeStatus({ off: ['web', 'gone'] }, [on[0]], true)).toBe('unresolved'); // R3: the one left is off
    expect(toolScopeStatus({ off: [] }, [], true, true)).toBe('unresolved'); // C4 request pending
  });
});

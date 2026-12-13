/**
 * SEND (send-safety, the owner's external review). Hermes drives Home Assistant, so a
 * duplicated turn or an ineffective Stop is a real-world hazard.
 *
 * P1-A: every user message has a turn id, persisted with its outbox entry and sent
 *       on every attempt; 409 turn_uncertain is never re-sent automatically.
 * P1-B: Stop shows "Stopping…" until the bridge confirms; never an instant 'stopped'.
 *
 * The fake bridge below keeps the bridge's contract (bridge/README.md "Send safety"):
 * it starts at most one run per turn_id, and a repeat attaches or answers by state.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { BridgeClient, ApiError } from '../api';
import { chatReducer, initialChat, type ChatItem } from '../chat';
import { MAX_ATTEMPTS, memoryStore, newTurnId, Outbox, type OutboxEntry } from '../outbox';
import type { ChatEvent, Message } from '../protocol';
import { STOP_CONFIRM_MS, useChat } from '../useChat';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../cache', () => ({ cache: { messages: () => [], setMessages: () => {} } }));

type Sink = (e: ChatEvent) => void;

const mockClient = {
  messages: jest.fn(async (): Promise<Message[]> => []),
  sendMessage: jest.fn(),
  retryTurn: jest.fn(),
  resumeStream: jest.fn(),
  cancel: jest.fn(async () => {}),
  request: jest.fn(async () => ({ data: [] })),
};
const mockApp = {
  client: mockClient,
  conn: 'ok',
  outbox: new Outbox(memoryStore()),
  touchOutbox: jest.fn(),
  reportError: jest.fn(),
  outboxVersion: 0,
  trackStream: () => () => {},
};
jest.mock('../AppContext', () => ({ useApp: () => mockApp }));

const TURN_RE = /^[A-Za-z0-9_-]{8,64}$/;
const turnOf = (call: unknown[]) => (call[4] as { turnId?: string } | undefined)?.turnId;
const network = () => new ApiError('Network request failed', null, 'network');
const uncertain = () =>
  new ApiError('this message may have reached Hermes', 409, 'http', { code: 'turn_uncertain' });

const finished = async (_id: string, _t: string, onEvent: Sink) => {
  onEvent({ kind: 'run.started', runId: 'r1', seq: 1 } as ChatEvent);
  onEvent({ kind: 'run.done', runId: 'r1', seq: 2 } as ChatEvent);
  onEvent({ kind: 'end' });
};

beforeEach(() => {
  jest.clearAllMocks();
  mockApp.conn = 'ok';
  mockApp.outbox = new Outbox(memoryStore());
  mockApp.outboxVersion = 0;
  mockApp.touchOutbox.mockImplementation(() => {
    mockApp.outboxVersion++;
  });
  mockClient.request.mockImplementation(async () => ({ data: [] }));
  mockClient.messages.mockImplementation(async () => []);
  mockClient.cancel.mockImplementation(async () => {});
});

async function idleHook() {
  const r = await renderHook(() => useChat('s1'));
  await waitFor(() => expect(mockClient.request).toHaveBeenCalledWith('/runs?active=1', expect.anything()));
  await waitFor(() => expect(mockApp.touchOutbox).toHaveBeenCalled());
  return r;
}

/** Let the outbox flush effect see a touchOutbox() (the real app re-renders on it). */
async function pump(r: { rerender: (p?: unknown) => Promise<void> | void }, times = 1) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await r.rerender({});
    });
  }
}

const users = (items: ChatItem[]) => items.filter((it) => it.role === 'user');

// ---------------------------------------------------------------- outbox

describe('turn ids (P1-A)', () => {
  it('newTurnId matches the bridge pattern and is unique', () => {
    const ids = new Set(Array.from({ length: 500 }, () => newTurnId()));
    expect(ids.size).toBe(500);
    for (const id of ids) expect(id).toMatch(TURN_RE);
  });

  it('is persisted with the outbox entry and survives a reload', () => {
    const store = memoryStore();
    const ob = new Outbox(store);
    const e = ob.enqueue('s1', 'hello', 'l1', 1);
    expect(e.turnId).toMatch(TURN_RE);
    expect(new Outbox(store).turnFor('l1')).toBe(e.turnId);
    const kept = ob.enqueue('s1', 'again', 'l2', 2, 'turn_kept_123');
    expect(kept.turnId).toBe('turn_kept_123');
  });

  it('an older app’s saved entries get a turn id once, and keep it', () => {
    const legacy = [{ localId: 'l1', sessionId: 's1', text: 'x', createdAt: 5, attempts: 1 }] as unknown as OutboxEntry[];
    const store = memoryStore(legacy);
    const first = new Outbox(store).turnFor('l1');
    expect(first).toMatch(TURN_RE);
    expect(new Outbox(store).turnFor('l1')).toBe(first);
  });

  it('sendMessage puts turn_id in the body', async () => {
    const fetchImpl = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ state: 'completed' }),
    }));
    const c = new BridgeClient('http://b', 'tok', fetchImpl as unknown as ConstructorParameters<typeof BridgeClient>[2]);
    const events: ChatEvent[] = [];
    await c.sendMessage('s1', 'hi', (e) => events.push(e), new AbortController().signal, { turnId: 'turn_abc_12345' });
    const init = (fetchImpl.mock.calls[0] as unknown[])[1] as { body: string };
    expect(JSON.parse(init.body)).toEqual({ message: 'hi', turn_id: 'turn_abc_12345' });
    expect(events).toEqual([{ kind: 'end' }]);
  });

  it('a 202 accepted reply is a pending end (the reply will land in history)', async () => {
    const fetchImpl = jest.fn(async () => ({
      ok: true,
      status: 202,
      headers: { get: () => 'application/json' },
      json: async () => ({ state: 'accepted', turn_id: 't', session_id: 's1', run_id: null }),
    }));
    const c = new BridgeClient('http://b', 'tok', fetchImpl as unknown as ConstructorParameters<typeof BridgeClient>[2]);
    const events: ChatEvent[] = [];
    await c.sendMessage('s1', 'hi', (e) => events.push(e), new AbortController().signal, { turnId: 'turn_abc_12345' });
    expect(events).toEqual([{ kind: 'end', pending: true }]);
  });
});

// ---------------------------------------------------------------- useChat

describe('useChat send safety', () => {
  it('a plain send carries a turn id', async () => {
    mockClient.sendMessage.mockImplementation(finished);
    const r = await idleHook();
    await act(async () => r.result.current.send('heater on'));
    await waitFor(() => expect(mockClient.sendMessage).toHaveBeenCalledTimes(1));
    expect(turnOf(mockClient.sendMessage.mock.calls[0])).toMatch(TURN_RE);
  });

  it('two messages get different turn ids', async () => {
    mockClient.sendMessage.mockImplementation(finished);
    const r = await idleHook();
    await act(async () => r.result.current.send('one'));
    await waitFor(() => expect(r.result.current.state.busy).toBe(false));
    await act(async () => r.result.current.send('two'));
    await waitFor(() => expect(mockClient.sendMessage).toHaveBeenCalledTimes(2));
    const [a, b] = mockClient.sendMessage.mock.calls.map(turnOf);
    expect(a).not.toBe(b);
  });

  it('scenario 1: lost acknowledgment → the retry sends the SAME turn id; the phone ends with one reply', async () => {
    // Attempt 1: the bridge started the turn, the phone never heard back.
    // Attempt 2: the bridge answers 202 accepted (it reconciled through history).
    const reply: Message[] = [
      { id: '1', role: 'user', content: 'heater on' } as Message,
      { id: '2', role: 'assistant', content: 'The heater is on.' } as Message,
    ];
    mockClient.sendMessage
      .mockImplementationOnce(async () => {
        throw network();
      })
      .mockImplementationOnce(async (_i: string, _t: string, onEvent: Sink) => onEvent({ kind: 'end', pending: true }));
    let historyCalls = 0;
    mockClient.messages.mockImplementation(async () => (++historyCalls >= 2 ? reply : []));
    const r = await idleHook();
    await act(async () => r.result.current.send('heater on'));
    await pump(r, 3);
    await waitFor(() => expect(mockClient.sendMessage).toHaveBeenCalledTimes(2));
    const [t1, t2] = mockClient.sendMessage.mock.calls.map(turnOf);
    expect(t1).toMatch(TURN_RE);
    expect(t2).toBe(t1);
    await waitFor(() => expect(r.result.current.state.items.filter((it) => it.role === 'assistant')).toHaveLength(1), {
      timeout: 8000,
    });
    expect(users(r.result.current.state.items)).toHaveLength(1);
    expect(r.result.current.state.items.map((it) => it.content)).toEqual(['heater on', 'The heater is on.']);
    expect(mockApp.outbox.size).toBe(0);
  }, 15000);

  it('409 turn_uncertain: shown as "may not have sent", never re-sent on its own', async () => {
    mockClient.sendMessage.mockImplementation(async () => {
      throw uncertain();
    });
    const r = await idleHook();
    await act(async () => r.result.current.send('unlock the door'));
    await waitFor(() => expect(users(r.result.current.state.items)[0]?.status).toBe('uncertain'));
    expect(mockApp.outbox.size).toBe(0);
    await pump(r, 5); // reconnects, outbox flushes: nothing goes out again
    expect(mockClient.sendMessage).toHaveBeenCalledTimes(1);
    expect(r.result.current.state.busy).toBe(false);
  });

  it('turn_uncertain after network retries: the outbox stops at once', async () => {
    mockClient.sendMessage
      .mockImplementationOnce(async () => {
        throw network();
      })
      .mockImplementation(async () => {
        throw uncertain();
      });
    const r = await idleHook();
    await act(async () => r.result.current.send('open the garage'));
    await pump(r, 6);
    await waitFor(() => expect(users(r.result.current.state.items)[0]?.status).toBe('uncertain'));
    expect(mockClient.sendMessage).toHaveBeenCalledTimes(2);
    expect(new Set(mockClient.sendMessage.mock.calls.map(turnOf)).size).toBe(1);
  });

  it('manual Resend of an uncertain message uses a NEW turn id (the user decided)', async () => {
    mockClient.sendMessage
      .mockImplementationOnce(async () => {
        throw uncertain();
      })
      .mockImplementation(finished);
    const r = await idleHook();
    await act(async () => r.result.current.send('lights off'));
    await waitFor(() => expect(users(r.result.current.state.items)[0]?.status).toBe('uncertain'));
    const { id } = users(r.result.current.state.items)[0];
    await act(async () => r.result.current.retry(id));
    await pump(r, 3);
    await waitFor(() => expect(mockClient.sendMessage).toHaveBeenCalledTimes(2));
    const [t1, t2] = mockClient.sendMessage.mock.calls.map(turnOf);
    expect(t2).toMatch(TURN_RE);
    expect(t2).not.toBe(t1);
  });

  it('a plain failed send (never reached Hermes) keeps its turn id on Resend', async () => {
    mockClient.sendMessage.mockImplementation(async () => {
      throw network();
    });
    const r = await idleHook();
    await act(async () => r.result.current.send('x'));
    await pump(r, MAX_ATTEMPTS + 3);
    await waitFor(() => expect(users(r.result.current.state.items)[0]?.status).toBe('error'));
    const n = mockClient.sendMessage.mock.calls.length;
    expect(new Set(mockClient.sendMessage.mock.calls.map(turnOf)).size).toBe(1);
    mockClient.sendMessage.mockImplementation(finished);
    await act(async () => r.result.current.retry(users(r.result.current.state.items)[0].id));
    await pump(r, 3);
    await waitFor(() => expect(mockClient.sendMessage.mock.calls.length).toBe(n + 1));
    expect(turnOf(mockClient.sendMessage.mock.calls[n])).toBe(turnOf(mockClient.sendMessage.mock.calls[0]));
  });

  it('scenario 3: queued messages on a flaky link → one run per message, each ends sent or "may not have sent"', async () => {
    // A fake bridge that keeps the contract: one run per turn_id; a repeat of a
    // started turn attaches (here: finishes) and never starts another.
    const runs = new Map<string, number>();
    const history: Message[] = [];
    mockClient.messages.mockImplementation(async () => history.slice());
    const start = (t: string, text: string) => {
      if (runs.has(t)) return; // the bridge starts it at most once
      runs.set(t, 1);
      history.push({ id: String(history.length + 1), role: 'user', content: text } as Message);
    };
    const seen: string[] = [];
    let attempt = 0;
    const plan = [
      'drop-before', // never reached the bridge
      'drop-after', // bridge started it; the phone lost the reply (locked screen)
      'ok', // the retry attaches to the started run
      'drop-after',
      'uncertain', // bridge: Hermes may have it, can't tell
      'ok',
    ];
    mockClient.sendMessage.mockImplementation(async (_i: string, text: string, onEvent: Sink, _s: AbortSignal, extra: { turnId: string }) => {
      const what = plan[attempt++] ?? 'ok';
      const t = extra.turnId;
      seen.push(t);
      if (what === 'drop-before') throw network();
      start(t, text);
      if (what === 'uncertain') throw uncertain();
      if (what === 'drop-after') throw network();
      return finished(_i, text, onEvent);
    });
    mockApp.conn = 'offline';
    const r = await renderHook(() => useChat('s1'));
    await act(async () => {
      r.result.current.send('queued one');
      r.result.current.send('queued two');
      r.result.current.send('queued three');
    });
    expect(mockApp.outbox.size).toBe(3);
    const queued = mockApp.outbox.forSession('s1').map((e) => e.turnId);
    expect(new Set(queued).size).toBe(3);
    // The phone comes back, drops again, comes back... (each flip is a reconnect).
    for (let i = 0; i < 12; i++) {
      mockApp.conn = i % 3 === 1 ? 'offline' : 'ok';
      await pump(r, 2);
    }
    mockApp.conn = 'ok';
    await pump(r, 8);
    await waitFor(() => expect(mockApp.outbox.size).toBe(0));
    // Final state per message: sent (in history) or clearly 'may not have sent'.
    const items = users(r.result.current.state.items);
    const texts = ['queued one', 'queued two', 'queued three'];
    for (const text of texts) {
      const mine = items.filter((it) => it.content === text).map((it) => it.status);
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.every((st) => st === 'sent' || st === 'uncertain')).toBe(true);
    }
    expect(items.filter((it) => it.status === 'uncertain')).toHaveLength(1);
    // Never duplicated on the box: each message is in Hermes's history at most once.
    for (const text of texts) expect(history.filter((m) => m.content === text).length).toBeLessThanOrEqual(1);
    // Every attempt of a message used its own one turn id; no turn ran twice.
    expect(new Set(seen)).toEqual(new Set(queued));
    for (const n of runs.values()) expect(n).toBe(1);
    expect([...runs.keys()].sort()).toEqual([...queued].sort());
  }, 20000);
});

// ---------------------------------------------------------------- Stop (P1-B)

describe('Stopping… (P1-B)', () => {
  it('reducer: stopping is not stopped; bridge.cancelled confirms it', () => {
    let s = chatReducer(initialChat, { type: 'send', localId: 'l1', text: 'x', queued: false });
    s = chatReducer(s, { type: 'sending', localId: 'l1' });
    s = chatReducer(s, { type: 'event', event: { kind: 'run.started', runId: 'r1', seq: 1 } as ChatEvent });
    s = chatReducer(s, { type: 'event', event: { kind: 'message.started', runId: 'r1', seq: 2, messageId: 'm1' } as ChatEvent });
    s = chatReducer(s, { type: 'stopping' });
    expect(s.stopping).toBe(true);
    expect(s.busy).toBe(true);
    expect(s.items.find((it) => it.id === 'm1')).toMatchObject({ status: 'streaming', stopping: true });
    s = chatReducer(s, { type: 'event', event: { kind: 'cancelled', runId: 'r1', seq: null } });
    expect(s.stopping).toBe(false);
    expect(s.busy).toBe(false);
    expect(s.items.find((it) => it.id === 'm1')).toMatchObject({ status: 'stopped' });
    expect(s.items.find((it) => it.id === 'm1')?.stopping).toBeUndefined();
  });

  it('reducer: a Stop confirmed before Hermes started marks the message stopped, not sent', () => {
    let s = chatReducer(initialChat, { type: 'send', localId: 'l1', text: 'x', queued: false });
    s = chatReducer(s, { type: 'sending', localId: 'l1' });
    s = chatReducer(s, { type: 'stopping' });
    s = chatReducer(s, { type: 'event', event: { kind: 'cancelled', runId: null, seq: null } });
    expect(s.items[0].status).toBe('stopped');
  });

  it('parses bridge.cancelled', () => {
    const { parseStreamEvent } = jest.requireActual('../protocol');
    expect(parseStreamEvent('bridge.cancelled', JSON.stringify({ session_id: 's1', run_id: 'r1' }))).toEqual({
      kind: 'cancelled',
      runId: 'r1',
      seq: null,
    });
  });

  it('Stop during startup: "Stopping…" until the bridge confirms, then stopped; never re-sent', async () => {
    let emit: Sink = () => {};
    let finish: () => void = () => {};
    mockClient.sendMessage.mockImplementation(
      (_i: string, _t: string, onEvent: Sink) =>
        new Promise<void>((resolve) => {
          emit = onEvent;
          finish = resolve;
        }),
    );
    const r = await idleHook();
    await act(async () => r.result.current.send('heater on'));
    await waitFor(() => expect(mockClient.sendMessage).toHaveBeenCalledTimes(1));
    mockClient.messages.mockImplementation(async () => [{ id: '1', role: 'user', content: 'heater on' } as Message]);
    await act(async () => r.result.current.stop());
    expect(mockClient.cancel).toHaveBeenCalledWith('s1');
    expect(r.result.current.state.stopping).toBe(true);
    expect(users(r.result.current.state.items)[0].status).toBe('sending'); // not 'stopped'
    // The bridge applies the Stop once Hermes has the run, then confirms on the stream.
    await act(async () => {
      emit({ kind: 'run.started', runId: 'r1', seq: 1 } as ChatEvent);
      emit({ kind: 'cancelled', runId: 'r1', seq: null });
      emit({ kind: 'end' });
      finish();
    });
    await waitFor(() => expect(r.result.current.state.stopping).toBe(false));
    expect(r.result.current.state.busy).toBe(false);
    expect(users(r.result.current.state.items)[0].status).toBe('sent');
    await pump(r, 3);
    expect(mockClient.sendMessage).toHaveBeenCalledTimes(1);
    expect(mockApp.outbox.size).toBe(0);
  });

  it('Stop that the run outruns: the run’s own end settles it (done)', async () => {
    let emit: Sink = () => {};
    let finish: () => void = () => {};
    mockClient.sendMessage.mockImplementation(
      (_i: string, _t: string, onEvent: Sink) =>
        new Promise<void>((resolve) => {
          emit = onEvent;
          finish = resolve;
          onEvent({ kind: 'run.started', runId: 'r1', seq: 1 } as ChatEvent);
          onEvent({ kind: 'message.started', runId: 'r1', seq: 2, messageId: 'm1' } as ChatEvent);
        }),
    );
    const r = await idleHook();
    await act(async () => r.result.current.send('x'));
    await waitFor(() => expect(r.result.current.state.items.some((it) => it.id === 'm1')).toBe(true));
    await act(async () => r.result.current.stop());
    expect(r.result.current.state.items.find((it) => it.id === 'm1')?.stopping).toBe(true);
    await act(async () => {
      emit({ kind: 'message.done', runId: 'r1', seq: 3, messageId: 'm1', content: 'done anyway' } as ChatEvent);
      emit({ kind: 'run.done', runId: 'r1', seq: 4 } as ChatEvent);
      emit({ kind: 'end' });
      finish();
    });
    await waitFor(() => expect(r.result.current.state.stopping).toBe(false));
    expect(r.result.current.state.busy).toBe(false);
    expect(r.result.current.state.items.some((it) => it.stopping)).toBe(false);
  });

  it('no confirmation within STOP_CONFIRM_MS: says so instead of claiming it stopped', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      mockClient.sendMessage.mockImplementation(
        (_i: string, _t: string, onEvent: Sink, signal: AbortSignal) =>
          new Promise<void>((resolve) => {
            onEvent({ kind: 'run.started', runId: 'r1', seq: 1 } as ChatEvent);
            onEvent({ kind: 'message.started', runId: 'r1', seq: 2, messageId: 'm1' } as ChatEvent);
            signal.addEventListener('abort', () => resolve());
          }),
      );
      const r = await renderHook(() => useChat('s1'));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10);
      });
      await act(async () => r.result.current.send('x'));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10);
      });
      await act(async () => r.result.current.stop());
      expect(r.result.current.state.stopping).toBe(true);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(STOP_CONFIRM_MS - 100);
      });
      expect(r.result.current.state.stopping).toBe(true);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(200);
      });
      expect(r.result.current.state.stopping).toBe(false);
      const m1 = r.result.current.state.items.find((it) => it.id === 'm1');
      expect(m1?.status).toBe('error');
      expect(m1?.error).toMatch(/not confirmed/i);
    } finally {
      jest.useRealTimers();
    }
  });

  it('Stop with no stream of ours waits for the bridge’s answer', async () => {
    let answer: () => void = () => {};
    mockClient.cancel.mockImplementation(() => new Promise<void>((res) => (answer = res)));
    const r = await idleHook();
    await act(async () => r.result.current.stop());
    // Not busy, so nothing shows as stopping; the call still went out and settles.
    expect(mockClient.cancel).toHaveBeenCalledTimes(1);
    await act(async () => answer());
    expect(r.result.current.state.stopping).toBeFalsy();
  });
});

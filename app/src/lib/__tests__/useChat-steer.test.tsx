/**
 * STEER: send() while a turn runs steers it (POST /sessions/{id}/steer) instead of
 * queueing; the steer shows as a local chip a history refresh drops; a run that
 * ended first queues the text; any other failure hands the text back. Never dropped.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { ApiError } from '../api';
import { memoryStore, Outbox } from '../outbox';
import { parseHealth, type ChatEvent, type Health, type Message } from '../protocol';
import { STEER_QUEUED_NOTICE, STEER_UNSUPPORTED_NOTICE, steerPreview, useChat } from '../useChat';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../cache', () => ({ cache: { messages: () => [], setMessages: () => {} } }));

type Sink = (e: ChatEvent) => void;

const mockClient = {
  messages: jest.fn(async (): Promise<Message[]> => []),
  sendMessage: jest.fn(),
  resumeStream: jest.fn(),
  cancel: jest.fn(async () => {}),
  steer: jest.fn(async (_id: string, _text: string) => {}),
  request: jest.fn(async () => ({ data: [] })),
};
const steerable = (available: boolean): Health =>
  parseHealth({ status: 'ok', commands: { steer: available ? { available: true, reason: null } : { available: false, reason: 'host needs the steer patch' } } });
const mockApp = {
  client: mockClient,
  conn: 'ok',
  health: steerable(true) as Health | null,
  outbox: new Outbox(memoryStore()),
  touchOutbox: jest.fn(),
  reportError: jest.fn(),
  outboxVersion: 0,
  trackStream: () => () => {},
};
jest.mock('../AppContext', () => ({ useApp: () => mockApp }));

let emit: Sink = () => {};
let finish: () => void = () => {};

beforeEach(() => {
  jest.clearAllMocks();
  mockApp.conn = 'ok';
  mockApp.health = steerable(true);
  mockApp.outbox = new Outbox(memoryStore());
  mockClient.messages.mockImplementation(async () => []);
  mockClient.request.mockImplementation(async () => ({ data: [] }));
  mockClient.steer.mockImplementation(async () => {});
  mockClient.resumeStream.mockReset();
  // A turn that runs until the test finishes it.
  mockClient.sendMessage.mockImplementation(
    (_i: string, _t: string, onEvent: Sink) =>
      new Promise<void>((resolve) => {
        emit = onEvent;
        finish = resolve;
        onEvent({ kind: 'run.started', runId: 'r1', seq: 1 } as ChatEvent);
        onEvent({ kind: 'delta', runId: 'r1', seq: 2, messageId: 'm1', text: 'working on it' } as ChatEvent);
      }),
  );
});

/** Mounted, idle, then a turn started and still running. */
async function running(hooks = {}) {
  const r = await renderHook(() => useChat('s1', hooks));
  await waitFor(() => expect(mockClient.request).toHaveBeenCalledWith('/runs?active=1', expect.anything()));
  await waitFor(() => expect(mockApp.touchOutbox).toHaveBeenCalled());
  await act(async () => r.result.current.send('turn the heater on'));
  await waitFor(() => expect(r.result.current.state.busy).toBe(true));
  mockApp.touchOutbox.mockClear();
  return r;
}

const userTexts = (r: Awaited<ReturnType<typeof running>>) =>
  r.result.current.state.items.filter((it) => it.role === 'user').map((it) => it.content);

/** The signal the first turn's stream was opened with (sendMessage's 4th argument). */
const heldSignal = () => mockClient.sendMessage.mock.calls[0][3] as AbortSignal;

describe('send while busy steers', () => {
  it('calls client.steer with the text; no second sendMessage, no outbox entry, no user message', async () => {
    const r = await running();
    await act(async () => r.result.current.send('  only the bedroom  '));
    expect(mockClient.steer).toHaveBeenCalledWith('s1', 'only the bedroom');
    expect(mockClient.sendMessage).toHaveBeenCalledTimes(1);
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
    expect(userTexts(r)).toEqual(['turn the heater on']);
  });

  it('a steer chip appears, and a history refresh drops it', async () => {
    const r = await running();
    await act(async () => r.result.current.send('only the bedroom'));
    expect(r.result.current.state.steers).toEqual([{ id: expect.any(String), text: 'only the bedroom' }]);
    // The turn ends; the run's own refresh brings history (where a steer has no row).
    mockClient.messages.mockImplementation(async () => [
      { id: '1', role: 'user', content: 'turn the heater on' } as Message,
      { id: '2', role: 'assistant', content: 'Bedroom heater on.' } as Message,
    ]);
    await act(async () => {
      emit({ kind: 'run.done', runId: 'r1', seq: 3 } as ChatEvent);
      emit({ kind: 'end' });
      finish();
    });
    await waitFor(() => expect(r.result.current.state.steers ?? []).toEqual([]));
    expect(r.result.current.state.items.map((it) => it.content)).toEqual(['turn the heater on', 'Bedroom heater on.']);
  });

  it('chip text is the first 60 characters', () => {
    expect(steerPreview('short')).toBe('short');
    expect(steerPreview('x'.repeat(61))).toBe(`${'x'.repeat(60)}…`);
  });

  // no_active_run used to be in this list. It now also declares our stream dead: see
  // "409 no_active_run" below. These two say the run exists, so the stream is left alone.
  it.each(['run_not_started', 'run_not_steerable'])('409 %s: queued in the outbox, with one notice; the stream is left alone', async (code) => {
    mockClient.steer.mockRejectedValue(new ApiError('gone', 409, 'http', { code }));
    const onNotice = jest.fn();
    const r = await running({ onNotice });
    await act(async () => r.result.current.send('also the hall'));
    expect(mockApp.outbox.forSession('s1').map((e) => e.text)).toEqual(['also the hall']);
    expect(mockApp.touchOutbox).toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith(STEER_QUEUED_NOTICE);
    expect(r.result.current.state.items.find((it) => it.content === 'also the hall')?.status).toBe('queued');
    expect(r.result.current.state.steers ?? []).toEqual([]);
    expect(heldSignal().aborted).toBe(false);
    expect(r.result.current.state.busy).toBe(true);
  });

  it('5xx (502 upstream_error): back to the composer as before; the stream is left alone', async () => {
    mockClient.steer.mockRejectedValue(new ApiError('Hermes failed to steer the run', 502, 'http', { code: 'upstream_error' }));
    const onRestoreDraft = jest.fn();
    const r = await running({ onRestoreDraft });
    await act(async () => r.result.current.send('also the hall'));
    expect(onRestoreDraft).toHaveBeenCalledWith('also the hall');
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
    expect(heldSignal().aborted).toBe(false);
    expect(r.result.current.state.busy).toBe(true);
  });

  it('network failure: the text goes back to the composer; nothing queued, no chip', async () => {
    mockClient.steer.mockRejectedValue(new ApiError('Network request failed', null, 'network'));
    const onRestoreDraft = jest.fn();
    const onNotice = jest.fn();
    const r = await running({ onRestoreDraft, onNotice });
    await act(async () => r.result.current.send('also the hall'));
    expect(onRestoreDraft).toHaveBeenCalledWith('also the hall');
    expect(onNotice).toHaveBeenCalledWith(expect.stringMatching(/back in the composer/));
    expect(onNotice.mock.calls[0][0]).not.toContain('also the hall'); // never message text in a notice
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
    expect(userTexts(r)).toEqual(['turn the heater on']);
    expect(r.result.current.state.steers ?? []).toEqual([]);
    expect(mockApp.reportError).toHaveBeenCalled();
  });

  it('a bridge that can’t steer: queued as before, with a notice; no steer request', async () => {
    mockApp.health = steerable(false);
    const onNotice = jest.fn();
    const r = await running({ onNotice });
    await act(async () => r.result.current.send('also the hall'));
    expect(mockClient.steer).not.toHaveBeenCalled();
    expect(mockApp.outbox.forSession('s1').map((e) => e.text)).toEqual(['also the hall']);
    expect(onNotice).toHaveBeenCalledWith(STEER_UNSUPPORTED_NOTICE);
  });

  it('idle send is a normal message, never a steer', async () => {
    const r = await renderHook(() => useChat('s1'));
    await waitFor(() => expect(mockApp.touchOutbox).toHaveBeenCalled());
    await act(async () => r.result.current.send('hello'));
    await waitFor(() => expect(mockClient.sendMessage).toHaveBeenCalledTimes(1));
    expect(mockClient.steer).not.toHaveBeenCalled();
  });

  it('stop() (what /cancel runs) asks the bridge and adds nothing to history', async () => {
    const r = await running();
    await act(async () => r.result.current.stop());
    expect(mockClient.cancel).toHaveBeenCalledWith('s1');
    expect(r.result.current.state.stopping).toBe(true);
    expect(userTexts(r)).toEqual(['turn the heater on']);
    expect(mockClient.sendMessage).toHaveBeenCalledTimes(1);
  });
});

/**
 * fix-stuck-busy. A half-open socket: read() never resolves and never throws, so no
 * terminal event ever arrives and `busy` never clears. A steer then gets 409
 * no_active_run (the bridge has no run in flight). That 409 proves the stream we hold
 * is dead: it must be settled (resume from the last seq, or history), and the text
 * sent, not left queued behind a `busy` that stays true forever.
 */
describe('409 no_active_run: the run is over, so the stream we hold is dead', () => {
  const noRun = () => new ApiError('no in-flight response for this session', 409, 'http', { code: 'no_active_run' });
  const history = [
    { id: '1', role: 'user', content: 'turn the heater on' },
    { id: '2', role: 'assistant', content: 'Heater on.' },
  ] as Message[];
  /**
   * History over the network: it answers after the settled reply has rendered, as on
   * a phone. (Resolved in the same tick, act() would hide whether the outbox flush is
   * ever re-run once the stream is over.)
   */
  const slowHistory = () => new Promise<Message[]>((resolve) => setTimeout(() => resolve(history), 300));
  /** Turns after the first finish normally. */
  const finishedTurn = async (_i: string, _t: string, onEvent: Sink) => {
    onEvent({ kind: 'run.started', runId: 'r2', seq: 1 } as ChatEvent);
    onEvent({ kind: 'run.done', runId: 'r2', seq: 2 } as ChatEvent);
    onEvent({ kind: 'end' });
  };

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    // The real touchOutbox re-renders the app (a state bump), which re-runs the flush effect.
    mockApp.outboxVersion = 0;
    mockApp.touchOutbox.mockImplementation(() => {
      mockApp.outboxVersion++;
    });
  });
  afterEach(() => {
    jest.useRealTimers();
    mockApp.touchOutbox.mockReset();
    mockApp.outboxVersion = 0;
  });

  /** Let time pass; re-render after each step, as the app does when touchOutbox() bumps its state. */
  async function settle(r: Awaited<ReturnType<typeof running>>, ms = 30_000, steps = 300) {
    for (let i = 0; i < steps; i++) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(ms / steps);
      });
      await act(async () => {
        await r.rerender({});
      });
    }
  }

  it('a steer refused with 409 no_active_run while our stream is silent does not leave the chat busy forever', async () => {
    mockClient.steer.mockRejectedValue(noRun());
    // The bridge's buffer for r1 is gone as well: 404 run_not_available.
    mockClient.resumeStream.mockRejectedValue(new ApiError('The reply already finished', 404, 'resume_gone'));
    const r = await running();
    // r1's sendMessage (running()) never settles and never emits again: a half-open socket.
    mockClient.messages.mockImplementation(slowHistory);
    mockClient.sendMessage.mockImplementation(finishedTurn);
    await act(async () => r.result.current.send('also the hall'));
    await settle(r);
    expect(r.result.current.state.busy).toBe(false);
    expect(r.result.current.state.items.filter((it) => it.status === 'streaming')).toEqual([]);
    // Resumed against r1 from the last seq first, then settled from history.
    expect(mockClient.resumeStream).toHaveBeenCalledWith('s1', 'r1', 2, expect.any(Function), expect.anything());
    expect(r.result.current.state.items.some((it) => it.content === 'Heater on.')).toBe(true);
    // And the text went out as a normal message.
    expect(mockClient.sendMessage).toHaveBeenCalledTimes(2);
    expect(mockClient.sendMessage.mock.calls[1][1]).toBe('also the hall');
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
  });

  it('the bridge still has the run buffered: the resume replays its end, then the text is sent', async () => {
    mockClient.steer.mockRejectedValue(noRun());
    mockClient.resumeStream.mockImplementation(async (_s: string, _rid: string, _after: number, onEvent: Sink) => {
      onEvent({ kind: 'message.done', runId: 'r1', seq: 3, messageId: 'm1', content: 'working on it. Heater on.' } as ChatEvent);
      onEvent({ kind: 'run.done', runId: 'r1', seq: 4 } as ChatEvent);
      onEvent({ kind: 'end' });
    });
    const r = await running();
    mockClient.messages.mockImplementation(slowHistory);
    mockClient.sendMessage.mockImplementation(finishedTurn);
    await act(async () => r.result.current.send('also the hall'));
    await settle(r);
    expect(mockClient.resumeStream).toHaveBeenCalledTimes(1);
    expect(mockClient.resumeStream).toHaveBeenCalledWith('s1', 'r1', 2, expect.any(Function), expect.anything());
    expect(r.result.current.state.busy).toBe(false);
    expect(r.result.current.state.items.filter((it) => it.status === 'streaming')).toEqual([]);
    expect(mockClient.sendMessage).toHaveBeenCalledTimes(2);
    expect(mockClient.sendMessage.mock.calls[1][1]).toBe('also the hall');
  });

  it('queued with one notice, and the stream we held is torn down at once', async () => {
    mockClient.steer.mockRejectedValue(noRun());
    const onNotice = jest.fn();
    const r = await running({ onNotice });
    await act(async () => r.result.current.send('also the hall'));
    expect(mockApp.outbox.forSession('s1').map((e) => e.text)).toEqual(['also the hall']);
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith(STEER_QUEUED_NOTICE);
    expect(r.result.current.state.steers ?? []).toEqual([]);
    expect(heldSignal().aborted).toBe(true);
  });

  it('the first message was never acknowledged: it is re-sent (same turn id) before the queued text', async () => {
    mockClient.steer.mockRejectedValue(noRun());
    // Hangs before run.started: the bridge never answered this POST.
    mockClient.sendMessage.mockImplementation(() => new Promise<void>(() => {}));
    const r = await running();
    mockClient.messages.mockImplementation(slowHistory);
    mockClient.sendMessage.mockImplementation(finishedTurn);
    // Typing the next message takes a moment (fake timers freeze Date.now(), the outbox's order key).
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2_000);
    });
    await act(async () => r.result.current.send('also the hall'));
    await settle(r);
    expect(mockClient.resumeStream).not.toHaveBeenCalled(); // no run id: nothing to resume
    expect(mockClient.sendMessage.mock.calls.map((c) => c[1])).toEqual(['turn the heater on', 'turn the heater on', 'also the hall']);
    const turnOf = (n: number) => (mockClient.sendMessage.mock.calls[n][4] as { turnId?: string }).turnId;
    expect(turnOf(1)).toBe(turnOf(0)); // the bridge dedupes it if it did get there
    expect(r.result.current.state.busy).toBe(false);
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
  });
});

describe('outbox order', () => {
  it('a message typed while others are queued is queued behind them, never steered ahead', async () => {
    const r = await running();
    // The link drops mid-turn: what is typed now waits in the outbox.
    mockApp.conn = 'offline';
    await act(async () => r.rerender({}));
    await act(async () => r.result.current.send('first, typed offline'));
    mockApp.conn = 'ok';
    await act(async () => r.rerender({}));
    await act(async () => r.result.current.send('then this'));
    expect(mockClient.steer).not.toHaveBeenCalled();
    expect(mockApp.outbox.forSession('s1').map((e) => e.text)).toEqual(['first, typed offline', 'then this']);
    expect(userTexts(r)).toEqual(['turn the heater on', 'first, typed offline', 'then this']);
  });
});

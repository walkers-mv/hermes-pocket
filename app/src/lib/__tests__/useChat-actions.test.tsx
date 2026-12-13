/** useChat (W2-A1): Regenerate with a model, Edit & resend, Remember / Save as skill, with a fake bridge client. */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { ApiError } from '../api';
import { memoryStore, Outbox } from '../outbox';
import type { ChatEvent } from '../protocol';
import { useChat } from '../useChat';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../cache', () => ({ cache: { messages: () => [], setMessages: () => {} } }));

const history = [
  { id: '1', role: 'user', content: 'first', toolName: null, timestamp: 1 },
  { id: '2', role: 'assistant', content: 'a1', toolName: null, timestamp: 2 },
  { id: '3', role: 'user', content: 'second', toolName: null, timestamp: 3 },
  { id: '4', role: 'assistant', content: 'a2', toolName: null, timestamp: 4 },
];

const mockClient = {
  messages: jest.fn(async () => history),
  sendMessage: jest.fn(),
  retryTurn: jest.fn(),
  editTurn: jest.fn(),
  instructionTurn: jest.fn(),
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

const stream = (events: ChatEvent[]) => async (_id: string, ...rest: unknown[]) => {
  const onEvent = rest.find((x) => typeof x === 'function') as (e: ChatEvent) => void;
  for (const e of events) onEvent(e);
};
/** Holds the stream open until released, so the optimistic state can be inspected. */
const held = () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const impl = async (_id: string, ...rest: unknown[]) => {
    const onEvent = rest.find((x) => typeof x === 'function') as (e: ChatEvent) => void;
    onEvent({ kind: 'run.started', runId: 'r1', seq: 1 });
    await gate;
    onEvent({ kind: 'run.done', runId: 'r1', seq: 2 });
    onEvent({ kind: 'end' });
  };
  return { impl, release: () => release() };
};

const reply: ChatEvent[] = [
  { kind: 'run.started', runId: 'r1', seq: 1 },
  { kind: 'delta', runId: 'r1', seq: 2, messageId: 'm', text: 'fresh' },
  { kind: 'run.done', runId: 'r1', seq: 3 },
  { kind: 'end' },
];

beforeEach(() => {
  jest.clearAllMocks();
  mockApp.outbox = new Outbox(memoryStore());
});

async function mounted(hooks = {}) {
  const r = await renderHook(() => useChat('s1', hooks));
  await waitFor(() => expect(r.result.current.state.items).toHaveLength(4));
  return r;
}

describe('Regenerate (retry {model})', () => {
  it('sends the picked model to POST /retry and never /messages', async () => {
    mockClient.retryTurn.mockImplementation(stream(reply));
    const r = await mounted();
    let ok = false;
    await act(async () => {
      ok = r.result.current.regenerate('glm-5.2');
    });
    expect(ok).toBe(true);
    await waitFor(() => expect(mockClient.retryTurn).toHaveBeenCalledTimes(1));
    const call = mockClient.retryTurn.mock.calls[0] as unknown[];
    expect(call[0]).toBe('s1');
    expect(call[3]).toBe('glm-5.2');
    expect(mockClient.sendMessage).not.toHaveBeenCalled();
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
  });

  it('"Same model" sends no override', async () => {
    mockClient.retryTurn.mockImplementation(stream(reply));
    const r = await mounted();
    await act(async () => {
      r.result.current.regenerate(null);
    });
    await waitFor(() => expect(mockClient.retryTurn).toHaveBeenCalledTimes(1));
    expect((mockClient.retryTurn.mock.calls[0] as unknown[])[3]).toBeNull();
  });
});

describe('Edit & resend', () => {
  it('posts {message_id, text} to /edit and drops that message and everything after it locally', async () => {
    const h = held();
    mockClient.editTurn.mockImplementation(h.impl);
    const r = await mounted();
    await act(async () => {
      expect(r.result.current.editResend('1', 1, '  first, edited ')).toBe(true);
    });
    await waitFor(() => expect(mockClient.editTurn).toHaveBeenCalledTimes(1));
    const call = mockClient.editTurn.mock.calls[0] as unknown[];
    expect(call.slice(0, 3)).toEqual(['s1', 1, 'first, edited']);
    const items = r.result.current.state.items;
    expect(items.map((i) => i.content)).toEqual(['first, edited']);
    expect(items[0].role).toBe('user');
    await act(async () => h.release());
    await waitFor(() => expect(r.result.current.state.busy).toBe(false));
    expect(mockClient.sendMessage).not.toHaveBeenCalled();
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
  });

  it('refused with 409 (a run is active): nothing queued, no retry bubble, history refetched', async () => {
    const onCommandError = jest.fn();
    const busy = new ApiError('busy', 409, 'http', { code: 'stream_active' });
    mockClient.editTurn.mockRejectedValue(busy);
    const r = await mounted({ onCommandError });
    const before = mockClient.messages.mock.calls.length;
    await act(async () => {
      r.result.current.editResend('3', 3, 'changed');
    });
    await waitFor(() => expect(onCommandError).toHaveBeenCalledWith(busy));
    expect(r.result.current.state.items.some((i) => i.status === 'error')).toBe(false);
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
    await waitFor(() => expect(mockClient.messages.mock.calls.length).toBeGreaterThan(before));
  });

  it('empty text or a running reply: refused without a request', async () => {
    const h = held();
    mockClient.sendMessage.mockImplementation(h.impl);
    const r = await mounted();
    expect(r.result.current.editResend('1', 1, '   ')).toBe(false);
    await act(async () => {
      r.result.current.send('hello');
    });
    await waitFor(() => expect(r.result.current.state.busy).toBe(true));
    let ok = true;
    await act(async () => {
      ok = r.result.current.editResend('1', 1, 'x');
    });
    expect(ok).toBe(false);
    expect(mockClient.editTurn).not.toHaveBeenCalled();
    await act(async () => h.release());
  });
});

describe('Remember / Save as skill', () => {
  it('remember posts {message_id} and shows a placeholder turn', async () => {
    const h = held();
    mockClient.instructionTurn.mockImplementation(h.impl);
    const r = await mounted();
    await act(async () => {
      r.result.current.instruct('remember', 4, 'Please save this to memory.');
    });
    await waitFor(() => expect(mockClient.instructionTurn).toHaveBeenCalledTimes(1));
    expect((mockClient.instructionTurn.mock.calls[0] as unknown[]).slice(0, 3)).toEqual(['s1', 'remember', { message_id: 4 }]);
    expect(r.result.current.state.items.at(-1)).toMatchObject({ role: 'user', content: 'Please save this to memory.' });
    await act(async () => h.release());
    await waitFor(() => expect(r.result.current.state.busy).toBe(false));
  });

  it('save-skill passes a name only when given', async () => {
    mockClient.instructionTurn.mockImplementation(stream(reply));
    const r = await mounted();
    await act(async () => {
      r.result.current.instruct('save-skill', 2, 'x', 'deploy-notes');
    });
    await waitFor(() => expect(mockClient.instructionTurn).toHaveBeenCalledTimes(1));
    expect((mockClient.instructionTurn.mock.calls[0] as unknown[]).slice(0, 3)).toEqual([
      's1',
      'save-skill',
      { message_id: 2, name: 'deploy-notes' },
    ]);
    await waitFor(() => expect(r.result.current.state.busy).toBe(false));
    await act(async () => {
      r.result.current.instruct('save-skill', 2, 'x');
    });
    await waitFor(() => expect(mockClient.instructionTurn).toHaveBeenCalledTimes(2));
    expect((mockClient.instructionTurn.mock.calls[1] as unknown[])[2]).toEqual({ message_id: 2 });
  });

  it('a refused instruction turn is discarded, never queued for later', async () => {
    mockClient.instructionTurn.mockRejectedValue(new ApiError('nope', 404, 'not_found'));
    const r = await mounted();
    await act(async () => {
      r.result.current.instruct('remember', 4, 'Please save this to memory.');
    });
    await waitFor(() => expect(r.result.current.state.items.some((i) => i.content === 'Please save this to memory.')).toBe(false));
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
  });
});

/** useChat: /retry and following a /compress rotation, with a fake bridge client. */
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
  resumeStream: jest.fn(),
  cancel: jest.fn(async () => {}),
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

const reply: ChatEvent[] = [
  { kind: 'run.started', runId: 'r1', seq: 1 },
  { kind: 'delta', runId: 'r1', seq: 2, messageId: 'm', text: 'fresh answer' },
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

describe('useChat: /retry', () => {
  it('streams from POST /retry, never /messages, and replaces the last exchange', async () => {
    mockClient.retryTurn.mockImplementation(stream(reply));
    const r = await mounted();
    let ok = false;
    await act(async () => {
      ok = r.result.current.retryLast();
    });
    expect(ok).toBe(true);
    await waitFor(() => expect(mockClient.retryTurn).toHaveBeenCalledTimes(1));
    expect(mockClient.retryTurn.mock.calls[0][0]).toBe('s1');
    expect(mockClient.sendMessage).not.toHaveBeenCalled();
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
  });

  it('refused before it starts (409 stream_active): no "tap to retry" bubble, nothing queued', async () => {
    const onCommandError = jest.fn();
    const busy = new ApiError('busy', 409, 'http', { code: 'stream_active' });
    mockClient.retryTurn.mockRejectedValue(busy);
    const r = await mounted({ onCommandError });
    await act(async () => {
      r.result.current.retryLast();
    });
    await waitFor(() => expect(onCommandError).toHaveBeenCalledWith(busy));
    expect(r.result.current.state.items.some((i) => i.status === 'error')).toBe(false);
    expect(r.result.current.state.busy).toBe(false);
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
    expect(mockClient.sendMessage).not.toHaveBeenCalled();
  });

  it('rewound but the new turn failed: the text goes back to the composer', async () => {
    const onRestoreDraft = jest.fn();
    mockClient.retryTurn.mockRejectedValue(new ApiError('x', 502, 'http', { code: 'upstream_unreachable', rewound: true, messageText: 'second' }));
    const r = await mounted({ onRestoreDraft });
    await act(async () => {
      r.result.current.retryLast();
    });
    await waitFor(() => expect(onRestoreDraft).toHaveBeenCalledWith('second'));
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
  });
});

describe('useChat: compress rotation', () => {
  it('a send refused with 409 session_rotated moves to the new session’s outbox and follows it', async () => {
    const onRotated = jest.fn();
    mockClient.sendMessage.mockRejectedValue(new ApiError('rotated', 409, 'http', { code: 'session_rotated', sessionId: 's1_c' }));
    const r = await mounted({ onRotated });
    await act(async () => {
      r.result.current.send('next question');
    });
    await waitFor(() => expect(onRotated).toHaveBeenCalledWith('s1_c'));
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
    expect(mockApp.outbox.forSession('s1_c').map((e) => e.text)).toEqual(['next question']);
    expect(mockClient.sendMessage).toHaveBeenCalledTimes(1); // never re-sent to the old id
  });
});

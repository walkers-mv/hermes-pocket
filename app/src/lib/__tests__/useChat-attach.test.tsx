/**
 * Attach on open: a chat with a run in flight on the box (phone locked mid-reply,
 * a push tap, the chat list's background strip) streams that run from the
 * bridge's buffer. Source of truth is GET /runs?active=1; route params are only
 * a hint. Never re-POSTs the message.
 */
import { renderHook, waitFor } from '@testing-library/react-native';
import { ApiError } from '../api';
import { memoryStore, Outbox } from '../outbox';
import type { ChatEvent } from '../protocol';
import { useChat } from '../useChat';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../cache', () => ({ cache: { messages: () => [], setMessages: () => {} } }));

const history = [{ id: '1', role: 'user', content: 'q', toolName: null, timestamp: 1 }];
const finalHistory = [...history, { id: '2', role: 'assistant', content: 'whole answer', toolName: null, timestamp: 2 }];

let mockRuns: unknown = { data: [] };
const mockClient = {
  messages: jest.fn(async () => history),
  sendMessage: jest.fn(),
  retryTurn: jest.fn(),
  resumeStream: jest.fn(),
  cancel: jest.fn(async () => {}),
  request: jest.fn(async (path: string) => {
    if (path === '/runs?active=1') return mockRuns;
    throw new ApiError('Not Found', 404, 'not_found');
  }),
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

/** A replay that repeats seq 2 (a reconnect overlap) and then finishes. */
const replay: ChatEvent[] = [
  { kind: 'run.started', runId: 'r9', seq: 1 },
  { kind: 'message.started', runId: 'r9', seq: 2, messageId: 'm9' },
  { kind: 'delta', runId: 'r9', seq: 3, messageId: 'm9', text: 'whole ' },
  { kind: 'delta', runId: 'r9', seq: 3, messageId: 'm9', text: 'whole ' },
  { kind: 'delta', runId: 'r9', seq: 4, messageId: 'm9', text: 'answer' },
  { kind: 'run.done', runId: 'r9', seq: 5 },
  { kind: 'end' },
];

beforeEach(() => {
  jest.clearAllMocks();
  mockApp.outbox = new Outbox(memoryStore());
  mockRuns = { data: [] };
  mockClient.messages.mockImplementation(async () => history);
});

it('opens a chat with an active run: attaches from seq 0, applies each event once, refreshes at the end', async () => {
  mockRuns = { data: [{ session_id: 'other', run_id: 'rX' }, { session_id: 's1', run_id: 'r9', detached: true, last_seq: 40 }] };
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  mockClient.resumeStream.mockImplementation(async (_id: string, _run: string, _after: number, onEvent: (e: ChatEvent) => void) => {
    for (const e of replay.slice(0, 5)) onEvent(e);
    await gate; // hold the run open so the live state can be inspected
    for (const e of replay.slice(5)) onEvent(e);
  });
  const r = await renderHook(() => useChat('s1'));
  await waitFor(() => expect(mockClient.resumeStream).toHaveBeenCalledTimes(1));
  expect(mockClient.resumeStream.mock.calls[0].slice(0, 3)).toEqual(['s1', 'r9', 0]);
  // Live: the replayed text appears exactly once (the repeated seq 3 is dropped).
  await waitFor(() => {
    const live = r.result.current.state.items.filter((i) => i.role === 'assistant');
    expect(live.map((i) => i.content)).toEqual(['whole answer']);
  });
  expect(r.result.current.state.busy).toBe(true);
  const before = mockClient.messages.mock.calls.length;
  mockClient.messages.mockImplementation(async () => finalHistory);
  release();
  await waitFor(() => expect(r.result.current.state.busy).toBe(false));
  // The run ended: history is refetched, and the reply is there once.
  await waitFor(() => expect(mockClient.messages.mock.calls.length).toBeGreaterThan(before));
  await waitFor(() =>
    expect(r.result.current.state.items.filter((i) => i.role === 'assistant').map((i) => i.content)).toEqual(['whole answer']),
  );
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
  expect(mockClient.retryTurn).not.toHaveBeenCalled();
});

it('no active run for this chat: no attach, no stream opened', async () => {
  mockRuns = { data: [{ session_id: 'other', run_id: 'rX' }] };
  const r = await renderHook(() => useChat('s1'));
  await waitFor(() => expect(mockClient.request).toHaveBeenCalledWith('/runs?active=1', expect.anything()));
  await waitFor(() => expect(r.result.current.state.items).toHaveLength(1));
  expect(mockClient.resumeStream).not.toHaveBeenCalled();
  expect(r.result.current.state.busy).toBe(false);
  expect(mockApp.touchOutbox).toHaveBeenCalled(); // the held-back outbox flush runs again
});

it('a bridge without GET /runs: no attach, and the 404 is not reported as an error', async () => {
  mockRuns = undefined;
  mockClient.request.mockImplementationOnce(async () => {
    throw new ApiError('Not Found', 404, 'not_found');
  });
  await renderHook(() => useChat('s1'));
  await waitFor(() => expect(mockClient.request).toHaveBeenCalled());
  await waitFor(() => expect(mockApp.touchOutbox).toHaveBeenCalled());
  expect(mockClient.resumeStream).not.toHaveBeenCalled();
  expect(mockApp.reportError).not.toHaveBeenCalled();
});

it('404 run_not_available on attach: treated as gone, history refreshed, no error shown', async () => {
  mockRuns = { data: [{ session_id: 's1', run_id: 'r9' }] };
  mockClient.resumeStream.mockRejectedValue(new ApiError('The reply already finished', 404, 'resume_gone'));
  const r = await renderHook(() => useChat('s1'));
  await waitFor(() => expect(mockClient.resumeStream).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(mockClient.messages.mock.calls.length).toBeGreaterThanOrEqual(2));
  expect(r.result.current.state.busy).toBe(false);
  expect(r.result.current.state.items.some((i) => i.status === 'error')).toBe(false);
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
});

it('a route hint skips the lookup and resumes after the hinted seq', async () => {
  mockClient.resumeStream.mockImplementation(async (_id: string, _run: string, _after: number, onEvent: (e: ChatEvent) => void) => {
    for (const e of replay.slice(4)) onEvent(e);
  });
  await renderHook(() => useChat('s1', { attachHint: { runId: 'r9', after: 3 } }));
  await waitFor(() => expect(mockClient.resumeStream).toHaveBeenCalledTimes(1));
  expect(mockClient.resumeStream.mock.calls[0].slice(0, 3)).toEqual(['s1', 'r9', 3]);
  expect(mockClient.request).not.toHaveBeenCalled();
});

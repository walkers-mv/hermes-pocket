/**
 * W2-A2 / S4: useChat.sendWith passes upload ids / toolsets to sendMessage,
 * never goes through the outbox (ids are not replayed later), and "tap to
 * retry" re-sends with the same extras. Plain send() is unchanged.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { ApiError } from '../api';
import { memoryStore, Outbox } from '../outbox';
import type { ChatEvent } from '../protocol';
import { useChat } from '../useChat';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../cache', () => ({ cache: { messages: () => [], setMessages: () => {} } }));

const mockClient = {
  messages: jest.fn(async () => []),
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

const finished = async (_id: string, _t: string, onEvent: (e: ChatEvent) => void) => {
  onEvent({ kind: 'run.started', runId: 'r1', seq: 1 } as ChatEvent);
  onEvent({ kind: 'run.done', runId: 'r1', seq: 2 } as ChatEvent);
  onEvent({ kind: 'end' });
};

beforeEach(() => {
  jest.clearAllMocks();
  mockApp.conn = 'ok';
  mockApp.outbox = new Outbox(memoryStore());
  mockClient.request.mockImplementation(async () => ({ data: [] }));
});

async function idleHook() {
  const r = await renderHook(() => useChat('s1'));
  await waitFor(() => expect(mockClient.request).toHaveBeenCalledWith('/runs?active=1', expect.anything()));
  await waitFor(() => expect(mockApp.touchOutbox).toHaveBeenCalled());
  return r;
}

it('sends the extras with the text (empty text allowed with attachments)', async () => {
  mockClient.sendMessage.mockImplementation(finished);
  const r = await idleHook();
  let id: string | null = null;
  await act(async () => {
    id = r.result.current.sendWith('', { attachments: ['u1'] });
  });
  expect(id).toMatch(/^local_/);
  await waitFor(() => expect(mockClient.sendMessage).toHaveBeenCalledTimes(1));
  const call = mockClient.sendMessage.mock.calls[0] as unknown[];
  expect(call[0]).toBe('s1');
  expect(call[1]).toBe('');
  expect(call[4]).toEqual({ attachments: ['u1'], turnId: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/) });
});

it('a failure is not queued in the outbox; tap to retry re-sends with the same ids', async () => {
  mockClient.sendMessage.mockRejectedValueOnce(new ApiError('Network request failed', null, 'network'));
  const r = await idleHook();
  let id: string | null = null;
  await act(async () => {
    id = r.result.current.sendWith('look', { attachments: ['u1'], toolsets: ['web'] });
  });
  await waitFor(() => expect(r.result.current.state.items.find((i) => i.id === id)?.status).toBe('error'));
  expect(mockApp.outbox.forSession('s1')).toHaveLength(0);

  mockClient.sendMessage.mockImplementation(finished);
  await act(async () => {
    r.result.current.retry(id as unknown as string);
  });
  await waitFor(() => expect(mockClient.sendMessage).toHaveBeenCalledTimes(2));
  const first = (mockClient.sendMessage.mock.calls[0] as unknown[])[4] as { turnId: string };
  // SEND (P1-A): the retry of a send that never reached Hermes keeps its turn id.
  expect((mockClient.sendMessage.mock.calls[1] as unknown[])[4]).toEqual({ attachments: ['u1'], toolsets: ['web'], turnId: first.turnId });
  expect(mockApp.outbox.forSession('s1')).toHaveLength(0);
});

it('refuses (null) while offline, leaving nothing queued', async () => {
  mockApp.conn = 'offline';
  const r = await renderHook(() => useChat('s1'));
  let id: string | null = 'x';
  await act(async () => {
    id = r.result.current.sendWith('hi', { attachments: ['u1'] });
  });
  expect(id).toBeNull();
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
  expect(mockApp.outbox.forSession('s1')).toHaveLength(0);
});

it('a plain send() has no extras beyond its turn id (SEND P1-A)', async () => {
  mockClient.sendMessage.mockImplementation(finished);
  const r = await idleHook();
  await act(async () => {
    r.result.current.send('hi');
  });
  await waitFor(() => expect(mockClient.sendMessage).toHaveBeenCalledTimes(1));
  const call = mockClient.sendMessage.mock.calls[0] as unknown[];
  expect(call).toHaveLength(5);
  expect(call[4]).toEqual({ turnId: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/) });
});

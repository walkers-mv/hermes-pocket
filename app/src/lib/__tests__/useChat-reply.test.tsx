/**
 * RX: a quoted send goes through useChat.sendWith with reply_to (never the outbox),
 * the quote bar clears when it's handed off, and comes back when the send is rejected.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { ApiError } from '../api';
import { memoryStore, Outbox } from '../outbox';
import type { ChatEvent } from '../protocol';
import { useQuote } from '../reactions';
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

const QUOTE = { messageId: 1234, role: 'assistant' as const, snippet: 'Deploy now?' };

function useBoth() {
  const chat = useChat('s1');
  const q = useQuote(chat.state.items);
  return { chat, q };
}

async function ready(online = true) {
  const r = await renderHook(useBoth);
  if (online) {
    await waitFor(() => expect(mockClient.request).toHaveBeenCalledWith('/runs?active=1', expect.anything()));
    await waitFor(() => expect(mockApp.touchOutbox).toHaveBeenCalled());
  }
  return r;
}

/** What Composer does on Send with a quote. */
function sendQuoted(r: Awaited<ReturnType<typeof ready>>, text: string) {
  const id = r.result.current.chat.sendWith(text, { replyTo: { messageId: QUOTE.messageId, snippet: QUOTE.snippet } });
  if (id) r.result.current.q.sent(id);
  return id;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockApp.conn = 'ok';
  mockApp.outbox = new Outbox(memoryStore());
  mockClient.request.mockImplementation(async () => ({ data: [] }));
});

it('sends reply_to with the turn, clears the bar, and never queues it', async () => {
  mockClient.sendMessage.mockImplementation(finished);
  const r = await ready();
  await act(async () => r.result.current.q.setQuote(QUOTE));
  await act(async () => {
    sendQuoted(r, 'Yes');
  });
  await waitFor(() => expect(mockClient.sendMessage).toHaveBeenCalledTimes(1));
  const call = mockClient.sendMessage.mock.calls[0] as unknown[];
  expect(call[1]).toBe('Yes');
  expect(call[4]).toEqual({ replyTo: { messageId: 1234, snippet: 'Deploy now?' }, turnId: expect.any(String) });
  expect(r.result.current.q.quote).toBeNull();
  expect(mockApp.outbox.forSession('s1')).toHaveLength(0);
});

it('a rejecting send keeps the quote (it comes back)', async () => {
  mockClient.sendMessage.mockRejectedValueOnce(new ApiError('Network request failed', null, 'network'));
  const r = await ready();
  await act(async () => r.result.current.q.setQuote(QUOTE));
  let id: string | null = null;
  await act(async () => {
    id = sendQuoted(r, 'Hold on');
  });
  await waitFor(() => expect(r.result.current.chat.state.items.find((i) => i.id === id)?.status).toBe('error'));
  await waitFor(() => expect(r.result.current.q.quote).toEqual(QUOTE));
});

it('offline: sendWith refuses, the bar is untouched', async () => {
  mockApp.conn = 'offline';
  const r = await ready(false);
  await act(async () => r.result.current.q.setQuote(QUOTE));
  let id: string | null = 'x';
  await act(async () => {
    id = sendQuoted(r, 'Yes');
  });
  expect(id).toBeNull();
  expect(mockClient.sendMessage).not.toHaveBeenCalled();
  expect(r.result.current.q.quote).toEqual(QUOTE);
});

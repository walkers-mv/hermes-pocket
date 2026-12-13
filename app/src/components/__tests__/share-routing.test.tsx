/**
 * W3b-A share target routing: the picker offers New chat / Continue <last chat>;
 * text lands in the composer draft, files reach the composer (W2 upload path);
 * nothing is sent. The chat screen takes the share once.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { payloadFromIntent, stashShare, takeShare } from '@/lib/share';
import ShareScreen from '../../app/share';

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: jest.fn(() => true) };
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => ({
  get router() {
    return mockRouter;
  },
  useLocalSearchParams: () => mockParams,
}));
let mockSessions: unknown[] = [];
jest.mock('@/lib/cache', () => ({ cache: { sessions: () => mockSessions } }));
let mockApp: { client: unknown; conn: string; reportError: jest.Mock };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View };
});

const sess = (id: string, title: string, lastActive: number) => ({ id, title, preview: null, source: null, messageCount: 2, startedAt: 1, lastActive });

beforeEach(() => {
  for (const f of Object.values(mockRouter)) f.mockClear();
  mockRouter.canGoBack.mockReturnValue(true);
  mockSessions = [sess('old', 'Groceries', 10), sess('recent', 'Trip plan', 50)];
});

const CASES = [
  ['text', { text: 'buy oat milk' }, 'Some text to send to Hermes'],
  ['link', { text: 'https://example.com/x', webUrl: 'https://example.com/x' }, 'A link to send to Hermes'],
  ['image', { files: [{ path: 'file:///c/a.jpg', mimeType: 'image/jpeg', fileName: 'a.jpg', size: 9 }] }, 'An image to send to Hermes'],
  ['file', { files: [{ path: 'file:///c/r.pdf', mimeType: 'application/pdf', fileName: 'r.pdf', size: 9 }, { path: 'file:///c/n.txt', mimeType: 'text/plain', fileName: 'n.txt', size: 3 }] }, '2 files to send to Hermes'],
] as const;

describe.each(CASES)('%s share', (kind, intent, summary) => {
  it('continue: opens the most recent chat with the share key; nothing created or sent', async () => {
    const payload = payloadFromIntent(intent)!;
    expect(payload.kind).toBe(kind);
    const key = stashShare(payload);
    mockParams = { key };
    const createSession = jest.fn();
    mockApp = { conn: 'ok', reportError: jest.fn(), client: { createSession } };
    await render(<ShareScreen />);
    expect(screen.getByTestId('share-summary').props.children).toEqual([summary.replace(' to send to Hermes', ''), ' to send to Hermes']);
    expect(screen.getByLabelText('Continue Trip plan')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('share-continue'));
    expect(createSession).not.toHaveBeenCalled();
    expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: '/session/[id]', params: { id: 'recent', title: 'Trip plan', share: key } });
    // What the chat screen then gets, once:
    const got = takeShare(key)!;
    expect(got.text).toBe(payload.text);
    expect(got.files).toEqual(payload.files);
    expect(takeShare(key)).toBeNull();
  });

  it('new chat: creates a session, then opens it with the share key', async () => {
    const key = stashShare(payloadFromIntent(intent)!);
    mockParams = { key };
    const createSession = jest.fn(async () => sess('new1', '', 99));
    mockApp = { conn: 'ok', reportError: jest.fn(), client: { createSession } };
    await render(<ShareScreen />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('share-new'));
    });
    expect(createSession).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: '/session/[id]', params: { id: 'new1', title: '', share: key } }),
    );
  });
});

it('cold start (nothing underneath): the chat list goes in first', async () => {
  mockRouter.canGoBack.mockReturnValue(false);
  const key = stashShare(payloadFromIntent({ text: 'hi' })!);
  mockParams = { key };
  mockApp = { conn: 'ok', reportError: jest.fn(), client: { createSession: jest.fn() } };
  await render(<ShareScreen />);
  await fireEvent.press(screen.getByTestId('share-continue'));
  expect(mockRouter.replace).toHaveBeenCalledWith('/');
  expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/session/[id]', params: { id: 'recent', title: 'Trip plan', share: key } });
});

it('no previous chat: only New chat is offered', async () => {
  mockSessions = [];
  mockParams = { key: stashShare(payloadFromIntent({ text: 'hi' })!) };
  mockApp = { conn: 'ok', reportError: jest.fn(), client: { createSession: jest.fn() } };
  await render(<ShareScreen />);
  expect(screen.getByTestId('share-new')).toBeTruthy();
  expect(screen.queryByTestId('share-continue')).toBeNull();
});

it('new chat fails: says so and stays', async () => {
  mockParams = { key: stashShare(payloadFromIntent({ text: 'hi' })!) };
  mockApp = { conn: 'ok', reportError: jest.fn(), client: { createSession: jest.fn(async () => Promise.reject(new Error('Bridge error 502'))) } };
  await render(<ShareScreen />);
  await act(async () => {
    fireEvent.press(screen.getByTestId('share-new'));
  });
  expect(await screen.findByText(/Couldn’t start a chat \(Bridge error 502\)/)).toBeTruthy();
  expect(mockRouter.replace).not.toHaveBeenCalled();
});

it('a stale or unknown key: nothing to share', async () => {
  mockParams = { key: 'gone' };
  mockApp = { conn: 'ok', reportError: jest.fn(), client: {} };
  await render(<ShareScreen />);
  expect(screen.getByText('Nothing to share')).toBeTruthy();
});

/**
 * RD chats: the home composer docked on the Chats tab (rendered in the screen, since the
 * screen opens the chat). Send flow = contract C4, saved-prompt chips, Temp chat,
 * "+" save sheet, mic-first button, offline, and the no-FAB layout.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import { ApiError } from '@/lib/api';
import { TEMP_COPY } from '@/lib/temporary';
import SessionsScreen from '../../../app/(tabs)/index';

const mockPush = jest.fn();
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    router: { push: (...a: unknown[]) => mockPush(...a) },
    // Render the header's title and right button inline so they can be checked and pressed.
    Stack: {
      Screen: ({ options }: { options: { headerTitle?: () => unknown; headerRight?: () => unknown } }) => {
        const { View } = jest.requireActual('react-native');
        const { createElement } = jest.requireActual('react');
        return createElement(View, null, options.headerTitle?.() ?? null, options.headerRight?.() ?? null);
      },
    },
    useFocusEffect: (cb: () => void | (() => void)) => useEffect(cb, [cb]),
  };
});
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
jest.mock('@/lib/cache', () => ({ cache: { sessions: () => [], setSessions: () => {}, forgetSession: () => {} } }));

// Saved prompts live in their own SQLite file: an in-memory stand-in.
let mockStored: string | null = null;
const mockRunSync = jest.fn((_sql: string, args: string[]) => {
  mockStored = args[1];
});
jest.mock('expo-sqlite', () => ({
  openDatabaseSync: () => ({
    execSync: () => {},
    getFirstSync: () => (mockStored === null ? null : { v: mockStored }),
    runSync: (sql: string, args: string[]) => mockRunSync(sql, args),
  }),
}));

// Dictation: the real state machine is covered by composer-mic tests; here only the wiring.
const mockToggle = jest.fn();
const mockCancel = jest.fn();
let mockPhase: 'idle' | 'starting' | 'listening' = 'idle';
jest.mock('@/voice/ptt', () => ({
  usePushToTalk: () => ({ phase: mockPhase, notice: null, dismissNotice: () => {}, toggle: mockToggle, cancel: mockCancel }),
  runNoticeAction: jest.fn(),
}));

const NOW = Math.floor(Date.now() / 1000);
let createReply: unknown;
let tempReply: unknown;
const mockRequest = jest.fn(async (path: string, init: { method?: string; body?: unknown } = {}) => {
  if (path.startsWith('/sessions?')) return { object: 'list', data: [{ id: 's1', title: 'Garden plan', source: 'api_server', last_active: NOW }], has_more: false };
  if (path === '/sessions' && init.method === 'POST') {
    if (tempReply instanceof Error) throw tempReply;
    return tempReply;
  }
  if (path.startsWith('/pulse')) return { needs_you: {}, running: {}, today: {}, up_next: [], counts: { unread: 0, approvals: 0, running: 0, blocked: 0 } };
  throw new ApiError('Not Found', 404, 'not_found');
});
const mockCreate = jest.fn(async () => {
  if (createReply instanceof Error) throw createReply;
  return createReply;
});
const mockApp: Record<string, unknown> = {};
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

beforeEach(() => {
  jest.clearAllMocks();
  mockPhase = 'idle';
  mockStored = JSON.stringify([
    { id: 'p1', title: 'Lights off', text: 'Turn off all the lights' },
    { id: 'p2', title: 'What’s on today', text: 'What’s on my calendar today?' },
  ]);
  createReply = { id: 'n1', title: null, source: 'api_server', last_active: NOW };
  tempReply = { id: 't9', title: null, temporary: true, expires_at: NOW + 86400 };
  Object.assign(mockApp, {
    client: { request: mockRequest, createSession: mockCreate, deleteSession: jest.fn(), renameSession: jest.fn() },
    conn: 'ok',
    health: null,
    reportError: jest.fn(),
    outbox: { dropSession: jest.fn() },
  });
});

const type = async (text: string) => {
  await fireEvent.changeText(screen.getByTestId('home-input'), text);
};

it('empty box: the mic is the main button; with text it becomes Send', async () => {
  await render(<SessionsScreen />);
  expect(screen.getByTestId('home-input').props.placeholder).toBe('Ask Hermes…');
  expect(screen.getByTestId('home-mic')).toBeTruthy();
  expect(screen.queryByTestId('home-send')).toBeNull();
  await fireEvent.press(screen.getByTestId('home-mic'));
  expect(mockToggle).toHaveBeenCalledTimes(1);
  await type('hello');
  expect(screen.getByTestId('home-send')).toBeTruthy();
  expect(screen.queryByTestId('home-mic')).toBeNull();
});

it('Send: creates a chat, opens it with {draft, send:"1"} (C4), clears the box', async () => {
  await render(<SessionsScreen />);
  await type('  what is the weather  ');
  await act(async () => {
    await fireEvent.press(screen.getByTestId('home-send'));
  });
  expect(mockCreate).toHaveBeenCalledTimes(1);
  expect(mockCancel).toHaveBeenCalled(); // dictation dropped before the box clears
  expect(mockPush).toHaveBeenCalledTimes(1);
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/session/[id]',
    params: { id: 'n1', title: '', draft: 'what is the weather', send: '1' },
  });
  expect(screen.getByTestId('home-input').props.value).toBe('');
  expect(screen.getByTestId('row-n1')).toBeTruthy(); // the new chat is in the list already
});

it('a double tap creates one chat, not two', async () => {
  let release!: (v: unknown) => void;
  mockCreate.mockImplementationOnce(() => new Promise((r) => (release = r)));
  await render(<SessionsScreen />);
  await type('once');
  const send = screen.getByTestId('home-send');
  await act(async () => {
    fireEvent.press(send);
    fireEvent.press(send);
  });
  await act(async () => release(createReply));
  expect(mockCreate).toHaveBeenCalledTimes(1);
  expect(mockPush).toHaveBeenCalledTimes(1);
});

it('create fails: says so, keeps the text, opens nothing', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  createReply = new ApiError('Bridge error 500', 500, 'http');
  await render(<SessionsScreen />);
  await type('keep me');
  await act(async () => {
    await fireEvent.press(screen.getByTestId('home-send'));
  });
  expect(alert).toHaveBeenCalledWith('Couldn’t start a chat', 'Bridge error 500');
  expect(mockPush).not.toHaveBeenCalled();
  expect(screen.getByTestId('home-input').props.value).toBe('keep me');
  alert.mockRestore();
});

it('saved-prompt chip: tap sends that prompt', async () => {
  await render(<SessionsScreen />);
  expect(screen.getByTestId('prompt-chip-p1')).toHaveTextContent('Lights off');
  await act(async () => {
    await fireEvent.press(screen.getByTestId('prompt-chip-p1'));
  });
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/session/[id]',
    params: { id: 'n1', title: '', draft: 'Turn off all the lights', send: '1' },
  });
});

it('saved-prompt chip: long-press puts it in the box to edit, sends nothing', async () => {
  await render(<SessionsScreen />);
  await fireEvent(screen.getByTestId('prompt-chip-p2'), 'longPress');
  expect(screen.getByTestId('home-input').props.value).toBe('What’s on my calendar today?');
  expect(mockCreate).not.toHaveBeenCalled();
});

it('"Temp chat" chip: creates a temporary chat and opens it marked; typed text goes as an unsent draft', async () => {
  await render(<SessionsScreen />);
  await type('scratch idea');
  await act(async () => {
    await fireEvent.press(screen.getByTestId('new-temporary-chat'));
  });
  expect(screen.getByTestId('new-temporary-chat').props.accessibilityLabel).toBe(TEMP_COPY.option);
  expect(mockRequest).toHaveBeenCalledWith('/sessions', { method: 'POST', body: { temporary: true } });
  expect(mockCreate).not.toHaveBeenCalled();
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/session/[id]',
    params: { id: 't9', title: '', temporary: '1', expiresAt: String(NOW + 86400), draft: 'scratch idea' },
  });
});

it('"+" chip: saves the current text as a prompt, which becomes a chip', async () => {
  await render(<SessionsScreen />);
  await type('Water the garden zone 3');
  await fireEvent.press(screen.getByTestId('prompt-chip-add'));
  expect(screen.getByTestId('save-prompt-input').props.value).toBe('Water the garden zone 3');
  await act(async () => {
    await fireEvent.press(screen.getByTestId('save-prompt'));
  });
  expect(mockRunSync).toHaveBeenCalled();
  const saved = JSON.parse(mockStored!) as { title: string; text: string }[];
  expect(saved[0]).toMatchObject({ title: 'Water the garden zone 3', text: 'Water the garden zone 3' });
  expect(screen.getByText('Water the garden zone 3', { includeHiddenElements: true })).toBeTruthy();
});

it('"+" with an empty prompt cannot save', async () => {
  await render(<SessionsScreen />);
  await fireEvent.press(screen.getByTestId('prompt-chip-add'));
  await fireEvent.press(screen.getByTestId('save-prompt'));
  expect(mockRunSync).not.toHaveBeenCalled();
});

it('offline: typing and the mic still work; send, prompt chips and Temp chat do nothing', async () => {
  mockApp.conn = 'offline';
  await render(<SessionsScreen />);
  expect(screen.getByTestId('home-composer-offline')).toBeTruthy();
  await fireEvent.press(screen.getByTestId('home-mic'));
  expect(mockToggle).toHaveBeenCalled();
  await type('later');
  await act(async () => {
    await fireEvent.press(screen.getByTestId('home-send'));
    await fireEvent.press(screen.getByTestId('prompt-chip-p1'));
    await fireEvent.press(screen.getByTestId('new-temporary-chat'));
  });
  expect(mockCreate).not.toHaveBeenCalled();
  expect(mockRequest).not.toHaveBeenCalledWith('/sessions', expect.anything());
  expect(mockPush).not.toHaveBeenCalled();
  expect(screen.getByTestId('home-input').props.value).toBe('later');
  expect(screen.getByTestId('conn-pill')).toHaveTextContent('offline');
});

describe('layout', () => {
  it('no FABs: one "New chat" icon in the header, which opens an empty chat', async () => {
    await render(<SessionsScreen />);
    await screen.findByText('Garden plan');
    expect(screen.queryByText('Temporary')).toBeNull(); // the old second FAB
    expect(screen.queryByText('New chat')).toBeNull(); // the old text FAB
    expect(screen.getAllByRole('button', { name: 'New chat' })).toHaveLength(1);
    expect(screen.getByTestId('conn-pill')).toHaveTextContent('box online');
    await act(async () => {
      await fireEvent.press(screen.getByTestId('new-chat'));
    });
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith({ pathname: '/session/[id]', params: { id: 'n1', title: '' } }));
  });
});

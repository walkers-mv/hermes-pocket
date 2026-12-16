/**
 * STEER on the chat screen: while busy the composer's main button is Stop (RD-A2) and
 * a typed message steers, /cancel runs the existing stop() and adds nothing to history, /cancel
 * while idle only says "Nothing is running", and steer chips render after the
 * live reply. useChat is faked here; its steer logic is in lib/__tests__/useChat-steer.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { ChatState } from '@/lib/chat';
import { paletteEntries } from '@/lib/commands';
import { parseHealth } from '@/lib/protocol';
import ChatScreen from '../../app/session/[id]';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-sqlite', () => ({ openDatabaseSync: jest.fn() }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    router: { push: jest.fn(), replace: jest.fn(), back: jest.fn() },
    Stack: { Screen: () => null },
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
    useLocalSearchParams: () => ({ id: 's1', title: 'Heating' }),
    useNavigation: () => ({ dispatch: jest.fn() }),
    usePreventRemove: () => {},
  };
});
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
jest.mock('expo-image-picker', () => ({ getPendingResultAsync: async () => null }));
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('expo-speech-recognition', () => ({ ExpoSpeechRecognitionModule: { addListener: () => ({ remove: () => {} }) } }));
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
jest.mock('@/components/StreamKeepAwake', () => ({ StreamKeepAwake: () => null }));
jest.mock('@/components/VoiceMode', () => ({ VoiceMode: () => null, VoiceModeIcon: () => null }));
jest.mock('@/components/CommandSheets', () => ({ ModelSheet: () => null, PromptsSheet: () => null, SkillsSheet: () => null, UsageSheet: () => null }));
jest.mock('@/components/MessageActions', () => ({
  EditSheet: () => null,
  MessageActionSheet: () => null,
  RegenerateSheet: () => null,
  SelectTextSheet: () => null,
  SkillNameSheet: () => null,
  TraceSheet: () => null,
  useSpeech: () => ({ stop: jest.fn(), toggle: jest.fn(), speakingId: null }),
}));
jest.mock('@/components/MessageBubble', () => {
  const { Text } = jest.requireActual('react-native');
  return { MessageBubble: ({ item }: { item: { content: string } }) => <Text>{item.content}</Text> };
});
jest.mock('@/lib/cache', () => ({ cache: { forgetSession: jest.fn(), messages: () => [], setMessages: () => {}, sessions: () => [], setSessions: () => {} } }));

const mockRequest = jest.fn(async () => null);
const mockApp = {
  client: { request: mockRequest, baseUrl: 'https://box', authHeaders: () => ({}) },
  conn: 'ok',
  health: parseHealth({ status: 'ok', commands: { steer: { available: true, reason: null } } }),
  reportError: jest.fn(),
  outbox: { dropSession: jest.fn() },
};
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const mockChat = {
  state: { items: [], busy: false, runId: null, lastSeq: -1 } as ChatState,
  send: jest.fn(),
  stop: jest.fn(),
};
jest.mock('@/lib/useChat', () => ({
  ...jest.requireActual('@/lib/useChat'),
  useChat: () => ({
    ...mockChat,
    sendWith: jest.fn(),
    retry: jest.fn(),
    retryStream: jest.fn(),
    refresh: jest.fn(),
    retryLast: jest.fn(),
    regenerate: jest.fn(),
    editResend: jest.fn(),
    instruct: jest.fn(),
  }),
}));

const busyState = (over: Partial<ChatState> = {}): ChatState => ({
  items: [
    { id: 'u1', role: 'user', content: 'turn the heater on', status: 'sent', tools: [] },
    { id: 'm1', role: 'assistant', content: 'working on it', status: 'streaming', tools: [] },
  ],
  busy: true,
  runId: 'r1',
  lastSeq: 2,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockChat.state = { items: [], busy: false, runId: null, lastSeq: -1 };
});

async function typeAndSend(text: string) {
  await act(async () => {
    fireEvent.changeText(screen.getByLabelText('Message'), text);
  });
  await act(async () => {
    fireEvent.press(screen.getByTestId('composer-send'));
  });
}

describe('composer while a turn runs', () => {
  it('RD-A2: Stop is the main button; typed text shows Steer, which steers (no reply_to, no toolsets)', async () => {
    mockChat.state = busyState();
    await render(<ChatScreen />);
    expect(screen.getByLabelText('Stop run')).toBeTruthy();
    expect(screen.queryByTestId('composer-send')).toBeNull();
    await act(async () => {
      fireEvent.changeText(screen.getByLabelText('Message'), 'only the bedroom');
    });
    expect(screen.getByTestId('composer-send').props.accessibilityLabel).toBe('Steer (sends into the running turn)');
    await act(async () => {
      fireEvent.press(screen.getByTestId('composer-send'));
    });
    expect(mockChat.send).toHaveBeenCalledWith('only the bedroom', undefined);
    expect(mockChat.stop).not.toHaveBeenCalled();
  });

  it('RD-A2: Stop calls stop() (POST /cancel) without a confirm', async () => {
    mockChat.state = busyState();
    await render(<ChatScreen />);
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Stop run'));
    });
    expect(mockChat.stop).toHaveBeenCalledTimes(1);
    expect(mockChat.send).not.toHaveBeenCalled();
  });

  it('idle: plain "Send"; empty text is a no-op', async () => {
    await render(<ChatScreen />);
    expect(screen.getByTestId('composer-send').props.accessibilityLabel).toBe('Send');
    await typeAndSend('   ');
    expect(mockChat.send).not.toHaveBeenCalled();
  });

  it('steer chips render after the live reply', async () => {
    mockChat.state = busyState({ steers: [{ id: 'st1', text: `only the bedroom ${'x'.repeat(80)}` }] });
    await render(<ChatScreen />);
    const chips = screen.getAllByTestId('steer-chip');
    expect(chips).toHaveLength(1);
    expect(chips[0]).toHaveTextContent(`steered · «only the bedroom ${'x'.repeat(43)}…»`);
  });

  it('no chips without steers', async () => {
    mockChat.state = busyState();
    await render(<ChatScreen />);
    expect(screen.queryByTestId('steer-chip')).toBeNull();
  });
});

describe('/cancel', () => {
  it('while busy: runs stop(), sends nothing, clears the composer', async () => {
    mockChat.state = busyState();
    await render(<ChatScreen />);
    await typeAndSend('/cancel');
    expect(mockChat.stop).toHaveBeenCalledTimes(1);
    expect(mockChat.send).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Message').props.value).toBe('');
  });

  it('while the bridge confirms: "Stopping…" is shown', async () => {
    mockChat.state = busyState({ stopping: true });
    await render(<ChatScreen />);
    // One indicator: the Stop button (spinner, "Stopping…"); the reply's own line says it too (MessageBubble, mocked here).
    expect(screen.getByTestId('composer-stop').props.accessibilityLabel).toBe('Stopping…');
    expect(screen.queryByText('Stopping…')).toBeNull();
  });

  it('while idle: "Nothing is running", no request', async () => {
    await render(<ChatScreen />);
    await typeAndSend('/cancel');
    expect(screen.getByText('Nothing is running')).toBeTruthy();
    expect(mockChat.stop).not.toHaveBeenCalled();
    expect(mockChat.send).not.toHaveBeenCalled();
  });

  it('the palette lists cancel, available even on a bridge that doesn’t name it', () => {
    const e = paletteEntries('can', mockApp.health, []);
    expect(e[0]).toMatchObject({ kind: 'command', command: { label: 'cancel', hint: 'Stop the running turn' }, status: { available: true } });
    const off = paletteEntries('can', parseHealth({ status: 'ok', commands: { cancel: { available: false, reason: 'nope' } } }), []);
    expect(off[0]).toMatchObject({ status: { available: false, reason: 'nope' } });
    expect(paletteEntries('can', null, [])[0]).toMatchObject({ status: { available: false } });
  });
});

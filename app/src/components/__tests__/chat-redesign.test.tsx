import type { StoredToggles } from '@/lib/toolToggles';
/**
 * RD-A2 chat screen: header chips (model / tools / ctx) open their sheets and the
 * tools narrowing sticks per chat; the run summary replaces the tool strip; artifact
 * cards are one inline row; the newest pending approval docks above the composer
 * and leaves it (for a one-line record) once answered; C4 send=1 sends exactly once.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { router } from 'expo-router';
import { parseCard } from '@/lib/cards';
import type { ChatItem, ChatState, ToolActivity } from '@/lib/chat';
import { parseHealth } from '@/lib/protocol';
import { resetToggleMemory, setToggleStore } from '@/lib/toolToggles';
import ChatScreen, { __resetSentOnOpen } from '../../app/session/[id]';
import { CardView } from '../CardView';
import { dockMaxHeight, dockFit } from '../chat/ApprovalDock';
import { MessageBubble } from '../MessageBubble';

// Glass fix #2: a pass-through KeyboardAvoidingView that leaves its offset on the host view
// (jest has no keyboard, so the real one only adds layout we can't measure here).
jest.mock('react-native/Libraries/Components/Keyboard/KeyboardAvoidingView', () => {
  const { View } = jest.requireActual('react-native');
  const KAV = ({ behavior: _b, ...p }: Record<string, unknown>) => <View {...p} />;
  return { __esModule: true, default: KAV };
});
/** Every KeyboardAvoidingView's keyboardVerticalOffset in the tree (host views carry the prop through). */
const kavOffsets = (c: { queryAll: (p: (n: { props: Record<string, unknown> }) => boolean) => { props: Record<string, unknown> }[] }) => [
  ...new Set(c.queryAll((n) => typeof n.props.keyboardVerticalOffset === 'number').map((n) => n.props.keyboardVerticalOffset)),
];


jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-sqlite', () => ({ openDatabaseSync: jest.fn() }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
let mockParams: Record<string, string> = { id: 's1', title: 'Frigate keeps dropping' };
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    router: { push: jest.fn(), replace: jest.fn(), back: jest.fn(), setParams: jest.fn() },
    // The header title (with the chips) renders inline so tests can reach it.
    // The header title and right-hand buttons render inline so tests can reach them.
    Stack: {
      Screen: ({ options }: { options?: { headerTitle?: (p: object) => unknown; headerRight?: (p: object) => unknown } }) => (
        <>
          {options?.headerTitle ? options.headerTitle({}) : null}
          {options?.headerRight ? options.headerRight({}) : null}
        </>
      ),
    },
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
    useLocalSearchParams: () => mockParams,
    useNavigation: () => ({ dispatch: jest.fn() }),
    usePreventRemove: () => {},
  };
});
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
jest.mock('react-native-webview', () => ({ WebView: () => null }));
jest.mock('react-native-marked', () => ({
  __esModule: true,
  Renderer: class {
    getKey() {
      return 'k';
    }
  },
  useMarkdown: () => [],
}));
jest.mock('expo-image-picker', () => ({ getPendingResultAsync: async () => null }));
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('expo-speech-recognition', () => ({ ExpoSpeechRecognitionModule: { addListener: () => ({ remove: () => {} }) } }));
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
jest.mock('@/components/StreamKeepAwake', () => ({ StreamKeepAwake: () => null }));
// Voice mode answers through the chat's own handler (approvals.onAnswer): expose it.
jest.mock('@/components/VoiceMode', () => {
  const { Pressable, Text } = jest.requireActual('react-native');
  return {
    VoiceModeIcon: () => null,
    VoiceMode: ({
      approvals,
      send,
    }: {
      send: (text: string) => void;
      approvals: {
        onAnswer: (c: unknown, ch: 'once' | 'deny') => void;
        allCards: { id: string; approval?: unknown }[];
        locals: Record<string, { phase: string; message?: string }>;
      };
    }) => {
      const card = approvals.allCards.find((c) => c.approval);
      const local = card ? approvals.locals[card.id] : undefined;
      return (
        <>
          <Pressable testID="vm-say" onPress={() => send('dictated words')} />
          <Pressable testID="vm-once" onPress={() => approvals.onAnswer(card, 'once')} />
          <Pressable testID="vm-deny" onPress={() => approvals.onAnswer(card, 'deny')} />
          <Text testID="vm-local">{local ? `${local.phase}${local.message ? `: ${local.message}` : ''}` : 'idle'}</Text>
        </>
      );
    },
  };
});
jest.mock('@/components/CommandSheets', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    ModelSheet: ({ visible }: { visible: boolean }) => (visible ? <Text>model sheet open</Text> : null),
    PromptsSheet: () => null,
    SkillsSheet: () => null,
    UsageSheet: () => null,
  };
});
jest.mock('@/components/MessageActions', () => ({
  EditSheet: () => null,
  MessageActionSheet: () => null,
  RegenerateSheet: () => null,
  SelectTextSheet: () => null,
  SkillNameSheet: () => null,
  TraceSheet: () => null,
  useSpeech: () => ({ stop: jest.fn(), toggle: jest.fn(), speakingId: null }),
}));
jest.mock('@/lib/cache', () => ({ cache: { forgetSession: jest.fn(), messages: () => [], setMessages: () => {}, sessions: () => [], setSessions: () => {} } }));

const TOOLSETS = {
  data: [
    { name: 'web', label: 'Web', description: null, enabled: true },
    { name: 'terminal', label: 'Terminal', description: null, enabled: true },
  ],
};
const defaultRequest = async (path: string, _init?: unknown): Promise<unknown> => {
  if (path === '/toolsets') return TOOLSETS;
  if (path.endsWith('/context')) return { percent: null, model: 'anthropic/claude-x' };
  return null;
};
const mockRequest = jest.fn(defaultRequest);
const mockApp = {
  client: { request: mockRequest, baseUrl: 'https://box', authHeaders: () => ({}) },
  conn: 'ok',
  health: parseHealth({
    status: 'ok',
    commands: { steer: { available: true, reason: null }, model: { available: true, reason: null }, tool_toggles: { available: true, reason: null } },
  }),
  reportError: jest.fn(),
  outbox: { dropSession: jest.fn() },
};
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const mockChat = {
  state: { items: [], busy: false, runId: null, lastSeq: -1 } as ChatState,
  send: jest.fn(),
  sendWith: jest.fn((): string | null => 'local_1'),
  stop: jest.fn(),
  opened: true,
};
jest.mock('@/lib/useChat', () => ({
  ...jest.requireActual('@/lib/useChat'),
  useChat: () => ({
    ...mockChat,
    retry: jest.fn(),
    retryStream: jest.fn(),
    refresh: jest.fn(),
    retryLast: jest.fn(),
    regenerate: jest.fn(),
    editResend: jest.fn(),
    instruct: jest.fn(),
  }),
}));

const AP = '0123456789abcdef0123456789abcdef';
const approvalCard = parseCard({
  v: 1,
  id: 'c_ap_dock',
  kind: 'approval',
  author: 'bridge',
  actions: [
    { id: 'once', label: 'Allow once', action: { type: 'approve', approval: 'run_1', approval_id: AP, choice: 'once' } },
    { id: 'deny', label: 'Deny', action: { type: 'approve', approval: 'run_1', approval_id: AP, choice: 'deny' } },
  ],
  text: 'Approval needed: a command — systemctl restart frigate. Answer it in an app that supports approvals; unanswered means denied.',
  approval: {
    run_id: 'run_1',
    approval_id: AP,
    command: 'systemctl restart frigate',
    description: '',
    expires_at: null,
    trigger: { label: 'rule: Ask', rule: 'ask', pattern_keys: ['svc'], smart: false },
  },
})!;

const T0 = 1_800_000_000;
const tool = (status: ToolActivity['status'], s: number | null, e: number | null): ToolActivity => ({ name: 'terminal', status, preview: '', startedAt: s, endedAt: e });

const withApproval = (): ChatState => ({
  items: [
    { id: 'u1', role: 'user', content: 'Fix frigate', status: 'sent', tools: [] },
    { id: 'm1', role: 'assistant', content: '', status: 'streaming', tools: [tool('completed', T0, T0 + 1)], cards: [approvalCard] },
  ],
  busy: true,
  runId: 'run_1',
  lastSeq: 3,
});

let saved: Record<string, StoredToggles>;
beforeEach(() => {
  jest.clearAllMocks();
  mockRequest.mockImplementation(defaultRequest);
  mockParams = { id: 's1', title: 'Frigate keeps dropping' };
  mockChat.state = { items: [], busy: false, runId: null, lastSeq: -1 };
  mockChat.opened = true;
  mockChat.sendWith.mockImplementation(() => 'local_1');
  __resetSentOnOpen();
  resetToggleMemory();
  saved = {};
  setToggleStore({ load: (id) => saved[id] ?? null, save: (id, off) => void (saved[id] = off) });
});

describe('header chips', () => {
  it('model, tools and ctx chips; ctx shows "—" when the percent is null; each opens its sheet', async () => {
    await render(<ChatScreen />);
    await waitFor(() => expect(screen.getByTestId('chip-tools')).toHaveTextContent('all tools ▾'));
    expect(screen.getByTestId('chip-model')).toHaveTextContent('claude-x ▾');
    expect(screen.getByTestId('chip-context')).toHaveTextContent('ctx —');
    await fireEvent.press(screen.getByTestId('chip-model'));
    expect(screen.getByText('model sheet open')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('chip-context'));
    expect(screen.getByText('Context size isn’t known yet.')).toBeTruthy();
  });

  it('tools chip: switching one off sticks to this chat, relabels the chip and goes with every send', async () => {
    await render(<ChatScreen />);
    await waitFor(() => expect(screen.getByTestId('chip-tools')).toHaveTextContent('all tools ▾'));
    await fireEvent.press(screen.getByTestId('chip-tools'));
    await fireEvent(screen.getByTestId('tool-switch-terminal'), 'valueChange', false);
    expect(screen.getByTestId('chip-tools')).toHaveTextContent('1 tool ▾');
    expect(saved.s1).toEqual(['terminal']);
    expect(screen.queryByText(/next message only/)).toBeNull();
    await act(async () => {
      fireEvent.changeText(screen.getByLabelText('Message'), 'check it');
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('composer-send'));
    });
    expect(mockChat.sendWith).toHaveBeenCalledWith('check it', { toolsets: ['web'] });
  });

  it('the last tool on can’t be switched off (disabled, explained)', async () => {
    saved.s1 = ['terminal'];
    await render(<ChatScreen />);
    await waitFor(() => expect(screen.getByTestId('chip-tools')).toHaveTextContent('1 tool ▾'));
    await fireEvent.press(screen.getByTestId('chip-tools'));
    expect(screen.getByTestId('tool-switch-web').props.disabled).toBe(true);
    expect(screen.getByText(/At least one tool stays on/)).toBeTruthy();
  });

  it('glass fix #2: the keyboard offset is the measured header height (the KAV parent starts there)', async () => {
    const { HeaderHeightContext } = jest.requireActual('expo-router/react-navigation');
    const { container } = await render(
      <HeaderHeightContext.Provider value={77}>
        <ChatScreen />
      </HeaderHeightContext.Provider>,
    );
    await waitFor(() => expect(screen.getByTestId('chip-tools')).toBeTruthy());
    expect(kavOffsets(container)).toEqual([77]);
  });

  it('header buttons and chips are 44dp touch targets', async () => {
    await render(<ChatScreen />);
    await waitFor(() => expect(screen.getByTestId('chip-tools')).toBeTruthy());
    const { StyleSheet } = jest.requireActual('react-native');
    for (const id of ['chip-model', 'chip-tools', 'chip-context']) {
      const st = StyleSheet.flatten(screen.getByTestId(id).props.style);
      expect(st.minHeight).toBe(44);
    }
    expect(StyleSheet.flatten(screen.getByTestId('chip-model').props.style).flexShrink).toBe(1);
    expect(StyleSheet.flatten(screen.getByTestId('chip-context').props.style).flexShrink).toBe(0);
  });

  it('the narrowing is back when the chat opens again', async () => {
    saved.s1 = ['web'];
    await render(<ChatScreen />);
    await waitFor(() => expect(screen.getByTestId('chip-tools')).toHaveTextContent('1 tool ▾'));
  });
});

describe('approval dock', () => {
  it('glass fix #5: with room, the card caps at 45% of the column and only its command scrolls; Deny/Approve stay fixed', async () => {
    const { StyleSheet } = jest.requireActual('react-native');
    mockChat.state = withApproval();
    await render(<ChatScreen />);
    // Before the column is measured there's no cap.
    expect(StyleSheet.flatten(screen.getByTestId('approval-dock').props.style)?.maxHeight).toBeUndefined();
    await fireEvent(screen.getByTestId('chat-column'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 700 } } });
    expect(StyleSheet.flatten(screen.getByTestId('approval-dock').props.style).maxHeight).toBe(315);
    expect(StyleSheet.flatten(screen.getByTestId('approval-dock-c_ap_dock').props.style).maxHeight).toBe(315);
    const scroll = screen.getByTestId('approval-dock-c_ap_dock-command-scroll');
    expect(within(scroll).getByTestId('approval-dock-c_ap_dock-command')).toHaveTextContent('systemctl restart frigate');
    expect(within(scroll).queryByTestId('approval-dock-c_ap_dock-deny')).toBeNull();
    expect(screen.getByTestId('approval-dock-c_ap_dock-deny')).toBeTruthy();
    expect(screen.getByTestId('approval-dock-c_ap_dock-approve')).toBeTruthy();
  });

  it('re-check: a short column (keyboard up) never squeezes the card; the whole card scrolls instead', async () => {
    const { StyleSheet } = jest.requireActual('react-native');
    mockChat.state = withApproval();
    await render(<ChatScreen />);
    await fireEvent(screen.getByTestId('chat-column'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 240 } } });
    expect(StyleSheet.flatten(screen.getByTestId('approval-dock').props.style).maxHeight).toBe(204);
    expect(StyleSheet.flatten(screen.getByTestId('approval-dock-c_ap_dock').props.style)?.maxHeight).toBeUndefined();
    expect(screen.queryByTestId('approval-dock-c_ap_dock-command-scroll')).toBeNull();
    const scroll = screen.getByTestId('approval-dock-scroll');
    expect(scroll.props.scrollEnabled).toBe(true);
    expect(within(scroll).getByTestId('approval-dock-c_ap_dock-command')).toHaveTextContent('systemctl restart frigate');
    expect(within(scroll).getByTestId('approval-dock-c_ap_dock-deny')).toBeTruthy();
    expect(within(scroll).getByTestId('approval-dock-c_ap_dock-approve')).toBeTruthy();
  });

  it('re-check: resizing across the threshold keeps the same card instance (no remount)', async () => {
    mockChat.state = withApproval();
    await render(<ChatScreen />);
    await fireEvent(screen.getByTestId('chat-column'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 700 } } });
    const before = screen.getByTestId('approval-dock-c_ap_dock');
    expect(screen.getByTestId('approval-dock-scroll').props.scrollEnabled).toBe(false);
    await fireEvent(screen.getByTestId('chat-column'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 240 } } });
    expect(screen.getByTestId('approval-dock-c_ap_dock')).toBe(before);
  });

  it('dockFit: free before measuring, card cap with room, whole-card scroll when the cap would squeeze it', () => {
    expect(dockFit(0)).toEqual({ mode: 'free' });
    expect(dockFit(1000)).toEqual({ mode: 'card', max: 450 });
    expect(dockFit(578)).toEqual({ mode: 'card', max: 260 });
    expect(dockFit(577)).toEqual({ mode: 'scroll', max: 490 });
    expect(dockFit(240)).toEqual({ mode: 'scroll', max: 204 });
    expect(dockFit(1)).toEqual({ mode: 'scroll', max: 140 });
  });

  it('dockMaxHeight: 45% of a measured column, no cap before measuring', () => {
    expect(dockMaxHeight(0)).toBeUndefined();
    expect(dockMaxHeight(1000)).toBe(450);
    expect(dockMaxHeight(333)).toBe(149);
  });

  it('the pending approval docks above the composer with its rule line, and is not in the list', async () => {
    mockChat.state = withApproval();
    await render(<ChatScreen />);
    expect(screen.getByTestId('approval-dock')).toBeTruthy();
    expect(screen.getByTestId('approval-dock-c_ap_dock-command')).toHaveTextContent('systemctl restart frigate');
    expect(screen.getByTestId('approval-dock-c_ap_dock-rule')).toHaveTextContent('rule: Ask');
    expect(screen.queryByTestId('approval-inline-c_ap_dock')).toBeNull();
    expect(screen.queryByTestId('approval-record-c_ap_dock')).toBeNull();
    expect(screen.getByTestId('run-paused-approval')).toHaveTextContent('Paused · waiting for your approval');
  });

  it('answered in the dock (once, bound to the approval id) → it leaves for a one-line record', async () => {
    mockChat.state = withApproval();
    await render(<ChatScreen />);
    await act(async () => {
      fireEvent.press(screen.getByTestId('approval-dock-c_ap_dock-approve'));
    });
    expect(mockRequest).toHaveBeenCalledWith('/sessions/s1/runs/run_1/approval', { method: 'POST', body: { choice: 'once', approval_id: AP } });
    await waitFor(() => expect(screen.queryByTestId('approval-dock')).toBeNull());
    expect(screen.getByTestId('approval-record-c_ap_dock')).toHaveTextContent(/Approved once · systemctl restart frigate/);
    expect(screen.queryByTestId('run-paused-approval')).toBeNull();
  });

  it('answered elsewhere (approval.responded) or the run gone: no dock, a record', async () => {
    mockChat.state = { ...withApproval(), approvalAnswersById: { [AP]: 'deny' } };
    await render(<ChatScreen />);
    expect(screen.queryByTestId('approval-dock')).toBeNull();
    expect(screen.getByTestId('approval-record-c_ap_dock')).toHaveTextContent(/Denied/);
  });

  it('only one docked at a time: the newest; an older pending one stays inline as the shared card', async () => {
    const older = { ...approvalCard, id: 'c_ap_old', approval: { ...approvalCard.approval!, approvalId: 'fedcba9876543210fedcba9876543210' } };
    const st = withApproval();
    st.items[1] = { ...st.items[1], cards: [older, approvalCard] };
    mockChat.state = st;
    await render(<ChatScreen />);
    expect(screen.getAllByTestId('approval-dock')).toHaveLength(1);
    expect(screen.getByTestId('approval-dock-c_ap_dock')).toBeTruthy();
    expect(screen.getByTestId('approval-inline-c_ap_old')).toBeTruthy();
  });
});

describe('approval dock: expiry and repaint', () => {
  it('an expired docked approval leaves the dock and its cell repaints as a record (not a live card)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(T0 * 1000);
    try {
      const st = withApproval();
      const expiring = { ...approvalCard, approval: { ...approvalCard.approval!, expiresAt: T0 + 3 } };
      st.items[1] = { ...st.items[1], cards: [expiring] };
      mockChat.state = st;
      await render(<ChatScreen />);
      expect(screen.getByTestId('approval-dock')).toBeTruthy();
      await act(async () => jest.advanceTimersByTime(5000));
      expect(screen.queryByTestId('approval-dock')).toBeNull();
      expect(screen.queryByTestId('approval-inline-c_ap_dock')).toBeNull();
      expect(screen.getByTestId('approval-record-c_ap_dock')).toHaveTextContent(/Expired/);
      expect(screen.queryByTestId('run-paused-approval')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('while docked: the summary stops its clock ("Paused"), and the marker closes the turn', async () => {
    const st = withApproval();
    st.items[1] = { ...st.items[1], tools: [tool('completed', T0, T0 + 1), tool('running', T0 + 2, null)] };
    mockChat.state = st;
    await render(<ChatScreen />);
    expect(screen.getByTestId('run-summary-text-m1')).toHaveTextContent('Paused · 2 tools');
    expect(screen.getAllByTestId('run-dot-live')).toHaveLength(1);
    expect(screen.getByTestId('run-paused-approval')).toBeTruthy();
  });
});

async function typeAndSend(text: string) {
  await act(async () => {
    fireEvent.changeText(screen.getByLabelText('Message'), text);
  });
  await act(async () => {
    fireEvent.press(screen.getByTestId('composer-send'));
  });
}

describe('F4: a stored tool restriction that isn’t resolved yet', () => {
  it('slow /toolsets: nothing is sent or queued, the draft stays, "Tool settings are loading"; reset sends unrestricted', async () => {
    saved.s1 = ['terminal'];
    mockRequest.mockImplementation(async (path: string) => {
      if (path === '/toolsets') return new Promise(() => {}); // never answers
      if (path.endsWith('/context')) return { percent: null, model: null };
      return null;
    });
    await render(<ChatScreen />);
    expect(screen.getByTestId('chip-tools')).toHaveTextContent('tools … ▾');
    await typeAndSend('check the cameras');
    expect(mockChat.send).not.toHaveBeenCalled();
    expect(mockChat.sendWith).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Message').props.value).toBe('check the cameras');
    expect(screen.getByText(/Tool settings are loading/)).toBeTruthy();

    await fireEvent.press(screen.getByTestId('chip-tools'));
    expect(screen.getByTestId('tools-pending')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('tools-reset'));
    expect(saved.s1).toEqual([]);
    await act(async () => {
      fireEvent.press(screen.getByTestId('composer-send'));
    });
    expect(mockChat.send).toHaveBeenCalledWith('check the cameras', undefined);
  });

  it('the box lost tool toggles (capability off): still unresolved, never unrestricted', async () => {
    saved.s1 = ['terminal'];
    const prevHealth = mockApp.health;
    mockApp.health = parseHealth({ status: 'ok', commands: { steer: { available: true, reason: null } } });
    try {
      await render(<ChatScreen />);
      await typeAndSend('hello');
      expect(mockChat.send).not.toHaveBeenCalled();
      expect(mockChat.sendWith).not.toHaveBeenCalled();
    } finally {
      mockApp.health = prevHealth;
    }
  });

  it('a card reply button in a narrowed chat carries the toolsets', async () => {
    saved.s1 = ['terminal'];
    const card = parseCard({ v: 1, id: 'c1', kind: 'custom', text: 'Pick', actions: [{ id: 'b', label: 'Yes', action: { type: 'reply', text: 'yes please' } }] })!;
    mockChat.state = { items: [{ id: 'm1', role: 'assistant', content: 'q', status: 'done', tools: [], cards: [card] }], busy: false, runId: null, lastSeq: 1 };
    await render(<ChatScreen />);
    await waitFor(() => expect(screen.getByTestId('chip-tools')).toHaveTextContent('1 tool ▾'));
    await fireEvent.press(screen.getByText('Yes'));
    expect(mockChat.sendWith).toHaveBeenCalledWith('yes please', { toolsets: ['web'] });
    expect(mockChat.send).not.toHaveBeenCalled();
  });
});

describe('F1: the chat’s own answer path (voice mode) asks approvalActions', () => {
  const cardWith = (approval: Record<string, unknown>, text = 'Approval needed: Update the app. Answer it in an app that supports approvals; unanswered means denied.') =>
    parseCard({
      v: 1,
      id: 'c_ap_v',
      kind: 'approval',
      author: 'bridge',
      actions: [
        { id: 'once', label: 'Allow once', action: { type: 'approve', approval: 'run_1', approval_id: AP, choice: 'once' } },
        { id: 'deny', label: 'Deny', action: { type: 'approve', approval: 'run_1', approval_id: AP, choice: 'deny' } },
      ],
      text,
      approval: { run_id: 'run_1', approval_id: AP, ...approval },
    })!;
  const open = async (card: ReturnType<typeof cardWith>) => {
    mockChat.state = { ...withApproval(), items: [withApproval().items[0], { ...withApproval().items[1], cards: [card] }] };
    await render(<ChatScreen />);
    await fireEvent.press(screen.getByTestId('voice-mode-open'));
  };
  const posts = () => mockRequest.mock.calls.filter(([p]) => p.endsWith('/approval'));

  it.each([
    ['description only', { command: '', description: 'Update the application' }],
    ['whitespace command', { command: '   ', description: 'x' }],
    ['bridge says incomplete', { command: 'rm -rf /tmp/x', description: '', command_complete: false }],
    ['no structured command (fallback text only)', {}],
  ])('%s: once is refused locally, nothing posted; deny still goes', async (_n, approval) => {
    await open(cardWith(approval));
    await act(async () => {
      fireEvent.press(screen.getByTestId('vm-once'));
    });
    expect(posts()).toHaveLength(0);
    expect(screen.getByTestId('vm-local')).toHaveTextContent(/error: The full command isn’t available/);
    await act(async () => {
      fireEvent.press(screen.getByTestId('vm-deny'));
    });
    expect(posts()).toEqual([['/sessions/s1/runs/run_1/approval', { method: 'POST', body: { choice: 'deny', approval_id: AP } }]]);
  });

  it('complete command: once is posted, bound to the approval id', async () => {
    await open(cardWith({ command: 'systemctl restart frigate', description: '', command_complete: true }));
    await act(async () => {
      fireEvent.press(screen.getByTestId('vm-once'));
    });
    expect(posts()).toEqual([['/sessions/s1/runs/run_1/approval', { method: 'POST', body: { choice: 'once', approval_id: AP } }]]);
  });

  it('the bridge refusing an incomplete once (409 approval_incomplete) says so, not "answered elsewhere"', async () => {
    const { ApiError } = jest.requireActual('@/lib/api');
    mockRequest.mockImplementation(async (path: string, init?: unknown) => {
      if (path.endsWith('/approval')) throw new ApiError('incomplete', 409, 'http', { code: 'approval_incomplete' });
      return defaultRequest(path, init);
    });
    await open(cardWith({ command: 'ls', description: '', command_complete: true }));
    await act(async () => {
      fireEvent.press(screen.getByTestId('vm-once'));
    });
    await waitFor(() => expect(screen.getByTestId('vm-local')).toHaveTextContent(/error: The full command isn’t available/));
  });
});

describe('R2: chat voice mode sends keep the chat’s tool scope', () => {
  const openVoice = async () => {
    await render(<ChatScreen />);
    await fireEvent.press(screen.getByTestId('voice-mode-open'));
  };
  const say = async () => {
    await act(async () => {
      fireEvent.press(screen.getByTestId('vm-say'));
    });
  };

  it('narrowed: the dictated text goes with the toolsets, never a plain send', async () => {
    saved.s1 = ['terminal'];
    await openVoice();
    await waitFor(() => expect(screen.getByTestId('chip-tools')).toHaveTextContent('1 tool ▾'));
    await say();
    expect(mockChat.sendWith).toHaveBeenCalledWith('dictated words', { toolsets: ['web'] });
    expect(mockChat.send).not.toHaveBeenCalled();
    expect(screen.getByTestId('vm-local')).toBeTruthy(); // still in voice mode
  });

  it('narrowed but it can’t go now (offline/busy): not queued; text kept in the composer, voice mode stays open (it says Not sent)', async () => {
    saved.s1 = ['terminal'];
    mockChat.sendWith.mockReturnValueOnce(null);
    await openVoice();
    await waitFor(() => expect(screen.getByTestId('chip-tools')).toHaveTextContent('1 tool ▾'));
    await say();
    expect(mockChat.send).not.toHaveBeenCalled();
    expect(screen.getByTestId('vm-say')).toBeTruthy(); // VoiceMode got false: shows 'Not sent' in place
    expect(screen.getByLabelText('Message').props.value).toBe('dictated words');
    expect(screen.getByText(/can’t keep that/)).toBeTruthy();
  });

  it('unresolved (tool list never loads): nothing goes out; kept, notice, voice mode stays open (it says Not sent)', async () => {
    saved.s1 = ['terminal'];
    mockRequest.mockImplementation(async (path: string, init?: unknown) => (path === '/toolsets' ? new Promise(() => {}) : defaultRequest(path, init)));
    await openVoice();
    await say();
    expect(mockChat.send).not.toHaveBeenCalled();
    expect(mockChat.sendWith).not.toHaveBeenCalled();
    expect(screen.getByTestId('vm-say')).toBeTruthy(); // VoiceMode got false: shows 'Not sent' in place
    expect(screen.getByLabelText('Message').props.value).toBe('dictated words');
    expect(screen.getByText(/Tool settings are loading/)).toBeTruthy();
  });

  it('all tools: a plain send, voice mode stays', async () => {
    mockChat.send.mockReturnValueOnce('sent');
    await openVoice();
    await say();
    expect(mockChat.send).toHaveBeenCalledWith('dictated words');
    expect(screen.getByTestId('vm-say')).toBeTruthy();
  });
});

describe('R3: a stored choice the box can’t honour any more', () => {
  it('every remaining tool would be off: nothing sent, conflict notice, the sheet lets the user pick', async () => {
    saved.s1 = ['web', 'terminal']; // e.g. the tool that was on has gone
    await render(<ChatScreen />);
    await waitFor(() => expect(screen.getByTestId('chip-tools')).toHaveTextContent('pick tools ▾'));
    await typeAndSend('hello');
    expect(mockChat.send).not.toHaveBeenCalled();
    expect(mockChat.sendWith).not.toHaveBeenCalled();
    expect(screen.getByText(/aren’t on the box any more/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('chip-tools'));
    expect(screen.getByTestId('tools-conflict')).toBeTruthy();
    await act(async () => {
      fireEvent(screen.getByTestId('tool-switch-web'), 'valueChange', true);
    });
    expect(saved.s1).toEqual(['terminal']);
    expect(screen.getByTestId('chip-tools')).toHaveTextContent('1 tool ▾');
  });
});

describe('F5: a refused send keeps the text and the warning', () => {
  it('refused (sync): the draft is not cleared', async () => {
    mockChat.send.mockReturnValueOnce('refused');
    await render(<ChatScreen />);
    await typeAndSend('keep me');
    expect(mockChat.send).toHaveBeenCalledWith('keep me', undefined);
    expect(screen.getByLabelText('Message').props.value).toBe('keep me');
  });

  it('accepted: the draft is cleared', async () => {
    mockChat.send.mockReturnValueOnce('sent');
    await render(<ChatScreen />);
    await typeAndSend('go');
    expect(screen.getByLabelText('Message').props.value).toBe('');
  });
});

describe('C4 send on open', () => {
  it('F6: dedupe is by the opaque handoff id: a new handoff with the same text and session still sends', async () => {
    mockParams = { id: 's9', title: '', draft: 'same text', send: '1', handoff: 'h_abc_12345678' };
    const a = await render(<ChatScreen />);
    await a.unmount();
    await render(<ChatScreen />); // same handoff: consumed
    expect(mockChat.send).toHaveBeenCalledTimes(1);
    mockParams = { id: 's9', title: '', draft: 'same text', send: '1', handoff: 'h_def_87654321' };
    await render(<ChatScreen />);
    expect(mockChat.send).toHaveBeenCalledTimes(2);
  });

  it('send=1 + draft: sent once, not prefilled, params cleared; a remount does not send again', async () => {
    mockParams = { id: 's9', title: '', draft: 'what broke overnight?', send: '1' };
    const first = await render(<ChatScreen />);
    expect(mockChat.send).toHaveBeenCalledTimes(1);
    expect(mockChat.send).toHaveBeenCalledWith('what broke overnight?');
    expect(router.setParams).toHaveBeenCalledWith({ send: undefined, draft: undefined, toolsets: undefined });
    expect(screen.getByLabelText('Message').props.value).toBe('');
    await first.unmount();
    await render(<ChatScreen />); // same (stale) params
    expect(mockChat.send).toHaveBeenCalledTimes(1);
  });

  it('waits for the open-time run check (else it would be taken for a steer)', async () => {
    mockParams = { id: 's8', title: '', draft: 'hi', send: '1' };
    mockChat.opened = false;
    const r = await render(<ChatScreen />);
    expect(mockChat.send).not.toHaveBeenCalled();
    mockChat.opened = true;
    await r.rerender(<ChatScreen />);
    expect(mockChat.send).toHaveBeenCalledTimes(1);
  });

  it('with toolsets: sent with them, and they become the chat’s sticky narrowing', async () => {
    mockParams = { id: 's7', title: '', draft: 'search only', send: '1', toolsets: 'web' };
    await render(<ChatScreen />);
    expect(mockChat.sendWith).toHaveBeenCalledWith('search only', { toolsets: ['web'] });
    await waitFor(() => expect(saved.s7).toEqual(['terminal']));
  });

  it('draft alone (wiki "Ask Hermes") keeps the prefill and sends nothing', async () => {
    mockParams = { id: 's6', title: '', draft: 'about this page' };
    await render(<ChatScreen />);
    expect(mockChat.send).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Message').props.value).toBe('about this page');
  });
});

describe('run summary in the bubble', () => {
  const reply = (tools: ToolActivity[], over: Partial<ChatItem> = {}): ChatItem => ({ id: 'm1', role: 'assistant', content: 'ok', status: 'done', tools, ...over });

  it('finished: "Worked 42s · 4 tools", a dot per step, Details opens the timeline', async () => {
    await render(
      <MessageBubble item={reply([tool('completed', T0, T0 + 5), tool('completed', T0 + 6, T0 + 7), tool('failed', T0 + 8, T0 + 9), tool('completed', T0 + 10, T0 + 42)])} />,
    );
    expect(screen.getByTestId('run-summary-text-m1')).toHaveTextContent('Worked 42s · 4 tools · 1 failed');
    expect(screen.getAllByTestId('run-dot-done')).toHaveLength(3);
    expect(screen.getAllByTestId('run-dot-failed')).toHaveLength(1);
    expect(screen.getByText('Details ▸')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('run-summary-m1'));
    expect(screen.getByTestId('run-timeline')).toBeTruthy();
  });

  it('live: Working with a ticking clock; the live step is the accent dot', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(T0 * 1000 + 12_000);
    try {
      await render(<MessageBubble item={reply([tool('completed', T0, T0 + 1), tool('running', T0 + 2, null)], { status: 'streaming' })} />);
      expect(screen.getByTestId('run-summary-text-m1')).toHaveTextContent('Working 12s · 2 tools');
      expect(screen.getAllByTestId('run-dot-live')).toHaveLength(1);
      await act(async () => jest.advanceTimersByTime(3000));
      expect(screen.getByTestId('run-summary-text-m1')).toHaveTextContent('Working 15s · 2 tools');
    } finally {
      jest.useRealTimers();
    }
  });

  it('history (names only): "Used 2 tools", or the B6 duration', async () => {
    const r = await render(<MessageBubble item={reply([tool('completed', null, null), tool('completed', null, null)])} />);
    expect(screen.getByTestId('run-summary-text-m1')).toHaveTextContent('Used 2 tools');
    await r.rerender(<MessageBubble item={reply([tool('completed', null, null), tool('completed', null, null)])} runDurationMs={42_000} />);
    expect(screen.getByTestId('run-summary-text-m1')).toHaveTextContent('Worked 42s · 2 tools');
  });

  it('Full trace only for a settled reply with a server id', async () => {
    const onTrace = jest.fn();
    const r = await render(<MessageBubble item={reply([tool('completed', T0, T0 + 1)], { id: 'live_0', status: 'stopped' })} onTrace={onTrace} />);
    await fireEvent.press(screen.getByTestId('run-summary-live_0'));
    expect(screen.queryByTestId('run-timeline-trace')).toBeNull();
    await r.rerender(<MessageBubble item={reply([tool('completed', T0, T0 + 1)], { id: '42' })} onTrace={onTrace} />);
    await fireEvent.press(screen.getByTestId('run-summary-42'));
    await fireEvent.press(screen.getByTestId('run-timeline-trace'));
    expect(onTrace).toHaveBeenCalledTimes(1);
  });

  it('no tools: no summary', async () => {
    await render(<MessageBubble item={reply([])} />);
    expect(screen.queryByTestId('run-summary-m1')).toBeNull();
  });
});

describe('artifact card', () => {
  it('one inline row: title, "Artifact · opens full screen", › ; tap opens the artifact', async () => {
    const card = parseCard({
      v: 1,
      id: 'c_a_1',
      kind: 'artifact',
      author: 'bridge',
      title: 'Frigate uptime, last 7 days',
      actions: [{ id: 'b0', label: 'Open', action: { type: 'open_artifact', artifact: 'uptime.html' } }],
      fallback: { text: 'Artifact: Frigate uptime, last 7 days', artifact: 'uptime.html' },
      artifact: { id: 'uptime.html', url: '/artifacts/uptime.html' },
      render: { url: '/c/tok/', height: 200 },
    })!;
    const onAction = jest.fn();
    await render(<CardView card={card} baseUrl="https://box" online onAction={onAction} />);
    expect(screen.getByText('Frigate uptime, last 7 days')).toBeTruthy();
    expect(screen.getByText('Artifact · opens full screen')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('artifact-row-c_a_1'));
    expect(onAction).toHaveBeenCalledWith({ type: 'open_artifact', artifact: 'uptime.html' });
  });
});

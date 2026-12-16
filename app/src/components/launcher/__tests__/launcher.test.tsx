/**
 * RD lane `launcher`: component & screen tests
 * - StatusPill (counts, quiet state, unsupported hidden, tap -> /work)
 * - PromptGrid (2-col grid, tap -> send, long-press -> prefill, offline guard)
 * - RecentChips (capped at 4, tap -> /session/[id], empty hidden)
 * - HoldMicDock (hold -> stt dictation + release sends if text; tap -> full voice mode; >= 72dp target)
 * - StartScreenSetting (switch row toggling chats <-> launcher)
 * - LauncherScreen (?voice=1 opens VoiceMode once without auto-sending, All chats -> /, unpaired/offline)
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { useState } from 'react';
import { StyleSheet } from 'react-native';
import LauncherScreen from '@/app/launcher';
import { HoldMicDock, MIC_BUTTON_SIZE } from '@/components/launcher/HoldMicDock';
import { PromptGrid } from '@/components/launcher/PromptGrid';
import { RecentChips } from '@/components/launcher/RecentChips';
import { StartScreenSetting } from '@/components/launcher/StartScreenSetting';
import { StatusPill } from '@/components/launcher/StatusPill';
import type { ChatSession } from '@/lib/chatlist';
import type { SavedPrompt } from '@/lib/commands';
import { getStartScreen, resetLaunchStateForTests } from '@/lib/launch';
import type { Pulse } from '@/lib/pulse';
import type * as SttMod from '@/voice/stt';

// ---- Mocks ----

const mockKvStore = new Map<string, string>();
jest.mock('expo-sqlite', () => ({
  openDatabaseSync: jest.fn(() => ({
    execSync: jest.fn(),
    getFirstSync: jest.fn((_sql: string, params: string[]) => {
      const v = mockKvStore.get(params[0]);
      return v !== undefined ? { v } : null;
    }),
    runSync: jest.fn((_sql: string, params: string[]) => {
      mockKvStore.set(params[0], params[1]);
    }),
  })),
}));

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return {
    SafeAreaView: View,
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  };
});

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  setParams: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
};
let mockParams: Record<string, string | undefined> = {};
jest.mock('expo-router', () => ({
  get router() {
    return mockRouter;
  },
  Stack: { Screen: () => null },
  useLocalSearchParams: () => mockParams,
  useFocusEffect: (cb: () => void | (() => void)) => {
    const { useEffect } = jest.requireActual('react');
    useEffect(() => cb(), [cb]);
  },
  usePathname: () => '/launcher',
  useRootNavigationState: () => ({ key: 'root-1' }),
}));

jest.mock('expo-share-intent', () => ({
  useShareIntent: () => ({ hasShareIntent: false }),
}));

let mockPulseState: { pulse: Pulse | null; unsupported: boolean; refresh: jest.Mock } = {
  pulse: null,
  unsupported: false,
  refresh: jest.fn(async () => {}),
};
jest.mock('@/lib/pulse', () => ({
  usePulse: () => mockPulseState,
}));

let mockPromptsList: SavedPrompt[] = [];
const mockAddPrompt = jest.fn();
const mockRemovePrompt = jest.fn();
jest.mock('@/lib/savedPrompts', () => ({
  useSavedPrompts: () => ({ prompts: mockPromptsList, add: mockAddPrompt, remove: mockRemovePrompt }),
}));

let mockCachedSessions: ChatSession[] = [];
jest.mock('@/lib/cache', () => ({
  cache: {
    sessions: () => mockCachedSessions,
    setSessions: jest.fn(),
  },
}));

const mockVoiceModeSpy = jest.fn();
jest.mock('@/components/VoiceMode', () => {
  const { Text: RNText } = jest.requireActual('react-native');
  return {
    VoiceMode: (props: { onClose: () => void; send: (t: string) => void; busy: boolean }) => {
      mockVoiceModeSpy(props);
      return <RNText testID="mock-voice-mode">VoiceModeActive</RNText>;
    },
  };
});

const mockCreateSession = jest.fn();
const mockRequest = jest.fn();
let mockApp: {
  creds: { baseUrl: string; token: string } | null;
  client: { createSession: jest.Mock; request: jest.Mock } | null;
  conn: 'ok' | 'offline' | 'unreachable' | 'degraded' | 'checking' | 'outdated';
  reportError: jest.Mock;
  recheck: jest.Mock;
};
jest.mock('@/lib/AppContext', () => ({
  useApp: () => mockApp,
}));

// Mock src/voice/stt.ts directly for clean, deterministic hold-vs-tap tests.
let activeListen: {
  onPartial?: (t: string) => void;
  resolve: (r: SttMod.ListenResult) => void;
} | null = null;

const mockStt = {
  readiness: jest.fn(async (): Promise<SttMod.VoiceVerdict> => ({ verdict: 'READY', reason: 'installed' })),
  verdictNeedsMic: jest.fn(() => false),
  ensureMicPermission: jest.fn(async (): Promise<SttMod.MicPermission> => 'granted'),
  listenOnce: jest.fn(
    (opts?: SttMod.ListenOptions) =>
      new Promise<SttMod.ListenResult>((resolve) => {
        activeListen = { onPartial: opts?.onPartial, resolve };
      }),
  ),
  stop: jest.fn(async () => {
    // Tests finish listenOnce explicitly or via stop callback if configured.
  }),
  abort: jest.fn(() => {
    if (activeListen) {
      const a = activeListen;
      activeListen = null;
      a.resolve({ error: 'aborted' });
    }
  }),
};
jest.mock('@/voice/stt', () => ({
  readiness: (...a: unknown[]) => mockStt.readiness(...(a as [])),
  verdictNeedsMic: (...a: unknown[]) => mockStt.verdictNeedsMic(...(a as [])),
  ensureMicPermission: (...a: unknown[]) => mockStt.ensureMicPermission(...(a as [])),
  listenOnce: (opts?: SttMod.ListenOptions) => mockStt.listenOnce(opts),
  stop: () => mockStt.stop(),
  abort: () => mockStt.abort(),
}));

const makePulse = (approvals: number, blocked: number, running: number): Pulse => ({
  needsYou: { approvals: [], approvalsTotal: approvals, blocked: [], blockedTotal: blocked },
  running: { items: [], total: running },
  today: [],
  upNext: [],
  counts: { unread: 0, approvals, running, blocked },
});

const makeChat = (id: string, title: string, lastActive: number): ChatSession => ({
  id,
  title,
  displayTitle: title,
  preview: null,
  source: null,
  messageCount: 3,
  startedAt: lastActive - 10,
  lastActive,
  pinned: false,
  archived: false,
  temporary: false,
  expiresAt: null,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockKvStore.clear();
  resetLaunchStateForTests();
  activeListen = null;
  mockParams = {};
  mockPulseState = { pulse: makePulse(1, 1, 2), unsupported: false, refresh: jest.fn(async () => {}) };
  mockPromptsList = [
    { id: 'p1', title: 'Lights off', text: 'Turn off all living room lights' },
    { id: 'p2', title: 'Morning brief', text: 'Give me today’s brief' },
  ];
  mockCachedSessions = [
    makeChat('s1', 'Camera check', 300),
    makeChat('s2', 'Zone 3 schedule', 200),
  ];
  mockCreateSession.mockResolvedValue({
    id: 's_new',
    title: null,
    preview: null,
    source: null,
    messageCount: 0,
    startedAt: null,
    lastActive: null,
  });
  mockRequest.mockResolvedValue({
    data: [
      { id: 's1', title: 'Camera check', last_active: 300, message_count: 3 },
      { id: 's2', title: 'Zone 3 schedule', last_active: 200, message_count: 2 },
    ],
  });
  mockApp = {
    creds: { baseUrl: 'https://box.tail1234.ts.net', token: 'tok' },
    client: { createSession: mockCreateSession, request: mockRequest },
    conn: 'ok',
    reportError: jest.fn(),
    recheck: jest.fn(),
  };
  mockStt.readiness.mockResolvedValue({ verdict: 'READY', reason: 'installed' });
  mockStt.verdictNeedsMic.mockReturnValue(false);
  mockStt.ensureMicPermission.mockResolvedValue('granted');
  mockStt.stop.mockImplementation(async () => {});
});

// ---- StatusPill ----

describe('StatusPill', () => {
  it('shows needs-you (approvals + blocked) and running counts and handles tap', async () => {
    const onPress = jest.fn();
    await render(<StatusPill pulse={makePulse(2, 1, 4)} unsupported={false} onPress={onPress} />);
    expect(screen.getByTestId('launcher-pill-needs-count').props.children).toBe(3);
    expect(screen.getByTestId('launcher-pill-running-count').props.children).toBe(4);
    await fireEvent.press(screen.getByTestId('launcher-status-pill'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('shows neutral quiet state when counts are all zero', async () => {
    const onPress = jest.fn();
    await render(<StatusPill pulse={makePulse(0, 0, 0)} unsupported={false} onPress={onPress} />);
    expect(screen.getByTestId('launcher-pill-quiet')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('launcher-status-pill'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('is hidden when unsupported or pulse is null', async () => {
    const { rerender } = await render(<StatusPill pulse={makePulse(1, 0, 1)} unsupported={true} onPress={jest.fn()} />);
    expect(screen.queryByTestId('launcher-status-pill')).toBeNull();

    await rerender(<StatusPill pulse={null} unsupported={false} onPress={jest.fn()} />);
    expect(screen.queryByTestId('launcher-status-pill')).toBeNull();
  });
});

// ---- PromptGrid ----

describe('PromptGrid', () => {
  const prompts: SavedPrompt[] = [
    { id: 'p1', title: 'Lights off', text: 'Turn off the lights' },
    { id: 'p2', title: 'Daily brief', text: 'Summarize my day' },
  ];

  it('tap sends the prompt and long-press prefills without sending', async () => {
    const onSend = jest.fn();
    const onPrefill = jest.fn();
    const onManage = jest.fn();
    await render(
      <PromptGrid prompts={prompts} onSendPrompt={onSend} onPrefillPrompt={onPrefill} onManage={onManage} />,
    );

    await fireEvent.press(screen.getByTestId('launcher-prompt-p1'));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(prompts[0]);
    expect(onPrefill).not.toHaveBeenCalled();

    await fireEvent(screen.getByTestId('launcher-prompt-p2'), 'longPress');
    expect(onPrefill).toHaveBeenCalledTimes(1);
    expect(onPrefill).toHaveBeenCalledWith(prompts[1]);
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('when sendDisabled (offline), tap does not send but long-press still prefills', async () => {
    const onSend = jest.fn();
    const onPrefill = jest.fn();
    await render(
      <PromptGrid
        prompts={prompts}
        sendDisabled
        onSendPrompt={onSend}
        onPrefillPrompt={onPrefill}
        onManage={jest.fn()}
      />,
    );

    await fireEvent.press(screen.getByTestId('launcher-prompt-p1'));
    expect(onSend).not.toHaveBeenCalled();

    await fireEvent(screen.getByTestId('launcher-prompt-p1'), 'longPress');
    expect(onPrefill).toHaveBeenCalledWith(prompts[0]);
  });
});

// ---- RecentChips ----

describe('RecentChips', () => {
  it('renders up to 4 chips and opens the tapped chat', async () => {
    const sessions = [
      makeChat('c1', 'One', 50),
      makeChat('c2', 'Two', 40),
      makeChat('c3', 'Three', 30),
      makeChat('c4', 'Four', 20),
      makeChat('c5', 'Five', 10),
    ];
    const onOpen = jest.fn();
    await render(<RecentChips sessions={sessions} onOpenChat={onOpen} />);
    expect(screen.getByTestId('launcher-recent-c1')).toBeTruthy();
    expect(screen.getByTestId('launcher-recent-c4')).toBeTruthy();
    expect(screen.queryByTestId('launcher-recent-c5')).toBeNull();

    await fireEvent.press(screen.getByTestId('launcher-recent-c2'));
    expect(onOpen).toHaveBeenCalledWith(sessions[1]);
  });

  it('renders nothing when there are no recent chats', async () => {
    await render(<RecentChips sessions={[]} onOpenChat={jest.fn()} />);
    expect(screen.queryByTestId('launcher-recent-section')).toBeNull();
  });
});

// ---- HoldMicDock ----

describe('HoldMicDock', () => {
  function DockHarness({
    initial = '',
    onSend = jest.fn(),
    onEnterVoiceMode = jest.fn(),
    sendDisabled = false,
  }: {
    initial?: string;
    onSend?: jest.Mock;
    onEnterVoiceMode?: jest.Mock;
    sendDisabled?: boolean;
  }) {
    const [draft, setDraft] = useState(initial);
    return (
      <HoldMicDock
        draft={draft}
        onChangeDraft={setDraft}
        onSend={onSend}
        onEnterVoiceMode={onEnterVoiceMode}
        sendDisabled={sendDisabled}
      />
    );
  }

  it('mic target is >= 72dp and quick tap enters full voice mode without starting STT', async () => {
    const onSend = jest.fn();
    const onVoice = jest.fn();
    await render(<DockHarness onSend={onSend} onEnterVoiceMode={onVoice} />);
    const mic = screen.getByTestId('launcher-mic');
    const flat = StyleSheet.flatten(mic.props.style);
    expect(MIC_BUTTON_SIZE).toBeGreaterThanOrEqual(72);
    expect(flat.width).toBeGreaterThanOrEqual(72);
    expect(flat.height).toBeGreaterThanOrEqual(72);

    await fireEvent(mic, 'pressIn');
    await fireEvent(mic, 'pressOut');
    await fireEvent.press(mic);

    expect(onVoice).toHaveBeenCalledTimes(1);
    expect(mockStt.listenOnce).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('hold dictates into the text field and release stops and sends the dictated text', async () => {
    const onSend = jest.fn();
    const onVoice = jest.fn();
    let lastPartial = '';
    mockStt.stop.mockImplementation(async () => {
      const a = activeListen;
      activeListen = null;
      a?.resolve({ text: lastPartial || 'Turn off the porch light' });
    });

    await render(<DockHarness onSend={onSend} onEnterVoiceMode={onVoice} />);
    const mic = screen.getByTestId('launcher-mic');

    await fireEvent(mic, 'pressIn');
    await fireEvent(mic, 'longPress');

    await waitFor(() => expect(mockStt.listenOnce).toHaveBeenCalledTimes(1));
    expect(onVoice).not.toHaveBeenCalled();

    await act(async () => {
      lastPartial = 'Turn off the porch light';
      activeListen?.onPartial?.(lastPartial);
    });
    expect(screen.getByTestId('launcher-input').props.value).toBe('Turn off the porch light');
    expect(onSend).not.toHaveBeenCalled();

    await fireEvent(mic, 'pressOut');

    await waitFor(() => expect(mockStt.stop).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith('Turn off the porch light');
    expect(onVoice).not.toHaveBeenCalled();
  });

  it('hold + release with no_speech shows notice and does not send', async () => {
    const onSend = jest.fn();
    mockStt.stop.mockImplementation(async () => {
      const a = activeListen;
      activeListen = null;
      a?.resolve({ error: 'no_speech' });
    });

    await render(<DockHarness onSend={onSend} />);
    const mic = screen.getByTestId('launcher-mic');

    await fireEvent(mic, 'pressIn');
    await fireEvent(mic, 'longPress');
    await waitFor(() => expect(mockStt.listenOnce).toHaveBeenCalledTimes(1));

    await fireEvent(mic, 'pressOut');

    await waitFor(() => expect(screen.getByTestId('launcher-ptt-notice')).toBeTruthy());
    expect(onSend).not.toHaveBeenCalled();
  });

  it('hold when STT is not ready shows notice with Voice check action and does not send', async () => {
    mockStt.readiness.mockResolvedValue({ verdict: 'MODEL_NOT_INSTALLED', reason: 'missing' });
    const onSend = jest.fn();

    await render(<DockHarness onSend={onSend} />);
    const mic = screen.getByTestId('launcher-mic');

    await fireEvent(mic, 'pressIn');
    await fireEvent(mic, 'longPress');

    await waitFor(() => expect(screen.getByTestId('launcher-ptt-notice')).toBeTruthy());
    expect(screen.getByTestId('launcher-ptt-notice-action')).toBeTruthy();
    expect(mockStt.listenOnce).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('typed text sends via Send button', async () => {
    const onSend = jest.fn();
    await render(<DockHarness onSend={onSend} />);
    await fireEvent.changeText(screen.getByTestId('launcher-input'), 'Ping the server');
    await fireEvent.press(screen.getByTestId('launcher-send'));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith('Ping the server');
  });
});

// ---- StartScreenSetting ----

describe('StartScreenSetting', () => {
  it('toggles startScreen preference between chats and launcher', async () => {
    await render(<StartScreenSetting />);
    const sw = screen.getByTestId('start-screen-switch');
    expect(sw.props.value).toBe(false);
    expect(getStartScreen()).toBe('chats');

    await fireEvent(sw, 'valueChange', true);
    expect(getStartScreen()).toBe('launcher');
    expect(screen.getByTestId('start-screen-switch').props.value).toBe(true);

    await fireEvent.press(screen.getByTestId('start-screen-row'));
    expect(getStartScreen()).toBe('chats');
  });
});

// ---- LauncherScreen integration ----

describe('LauncherScreen', () => {
  it('routes pill -> /work, All chats -> /, recent chip -> /session/[id], and prompt tap -> C4 send', async () => {
    await render(<LauncherScreen />);

    await fireEvent.press(screen.getByTestId('launcher-status-pill'));
    expect(mockRouter.push).toHaveBeenCalledWith('/work');

    await fireEvent.press(screen.getByTestId('launcher-all-chats'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/');

    await fireEvent.press(screen.getByTestId('launcher-recent-s1'));
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/session/[id]',
      params: { id: 's1', title: 'Camera check' },
    });

    // Long-press prefills input without creating a session:
    await fireEvent(screen.getByTestId('launcher-prompt-p2'), 'longPress');
    expect(screen.getByTestId('launcher-input').props.value).toBe('Give me today’s brief');
    expect(mockCreateSession).not.toHaveBeenCalled();

    // Tap sends via C4 exactly once:
    await fireEvent.press(screen.getByTestId('launcher-prompt-p1'));
    await waitFor(() => expect(mockCreateSession).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(mockRouter.push).toHaveBeenCalledWith({
        pathname: '/session/[id]',
        params: { id: 's_new', title: '', draft: 'Turn off all living room lights', send: '1' },
      }),
    );
  });

  it('?voice=1 opens VoiceMode once, clears the param, and never auto-sends or creates a session', async () => {
    mockParams = { voice: '1' };
    await render(<LauncherScreen />);

    await waitFor(() => expect(screen.getByTestId('mock-voice-mode')).toBeTruthy());
    expect(mockRouter.setParams).toHaveBeenCalledWith({ voice: undefined });
    expect(mockCreateSession).not.toHaveBeenCalled();
  });

  it('shows unpaired view and refuses ?voice=1 when creds are null', async () => {
    mockApp = { ...mockApp, creds: null, client: null };
    mockParams = { voice: '1' };
    await render(<LauncherScreen />);
    expect(screen.getByTestId('launcher-unpaired')).toBeTruthy();
    expect(screen.queryByTestId('mock-voice-mode')).toBeNull();
    await fireEvent.press(screen.getByTestId('launcher-pair-btn'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/pair');
  });

  it('shows ConnectionBanner when offline and disables prompt tap-send', async () => {
    mockApp = { ...mockApp, conn: 'offline' };
    await render(<LauncherScreen />);
    expect(screen.getByText('No network')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('launcher-prompt-p1'));
    expect(mockCreateSession).not.toHaveBeenCalled();
  });
});

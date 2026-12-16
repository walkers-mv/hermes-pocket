/**
 * RD lane `launcher`: component & screen tests
 * - StatusPill (counts, quiet state, offline dimmed state without stale counts, unsupported hidden, tap -> /work)
 * - PromptGrid (2-col grid capped at 5 + Save prompt = 6 tiles, tap -> send, long-press -> prefill, offline tap shows notice)
 * - RecentChips (capped at 4, tap -> /session/[id], empty hidden)
 * - HoldMicDock (hold -> stt dictation + release sends if text; tap -> full voice mode; >= 72dp; dark-safe accent fill + danger ring)
 * - StartScreenSetting (switch row toggling chats <-> launcher; single TalkBack focus)
 * - LauncherVoiceHost approvals (R1 approvalId bound, R2 only once/deny, R4 no blind approve without command/desc)
 * - LauncherScreen (?voice=1 opens VoiceMode once and reopens on second incoming param when already focused;
 *   All chats uses dismissTo('/') when canGoBack else replace('/'); VoiceMode close opens created chat; offline/unpaired)
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { useState } from 'react';
import { StyleSheet } from 'react-native';
import LauncherScreen from '@/app/launcher';
import { HoldMicDock, MIC_BUTTON_SIZE } from '@/components/launcher/HoldMicDock';
import { validateVoiceApproval } from '@/components/launcher/LauncherVoiceHost';
import { MAX_LAUNCHER_PROMPTS, PromptGrid } from '@/components/launcher/PromptGrid';
import { RecentChips } from '@/components/launcher/RecentChips';
import { StartScreenSetting } from '@/components/launcher/StartScreenSetting';
import { StatusPill } from '@/components/launcher/StatusPill';
import { parseCard, type Card } from '@/lib/cards';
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
  dismissTo: jest.fn(),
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
  ShareIntentModule: { hasShareIntent: () => false },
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

let mockLatestVoiceProps: { onClose: () => void; send: (t: string) => void; busy: boolean } | null = null;
const mockVoiceModeSpy = jest.fn();
jest.mock('@/components/VoiceMode', () => {
  const { Text: RNText } = jest.requireActual('react-native');
  return {
    VoiceMode: (props: { onClose: () => void; send: (t: string) => void; busy: boolean }) => {
      mockLatestVoiceProps = props;
      mockVoiceModeSpy(props);
      return <RNText testID="mock-voice-mode">VoiceModeActive</RNText>;
    },
  };
});

const mockChatState = { items: [], busy: false, runId: null, lastSeq: 0 };
const mockChatSend = jest.fn();
jest.mock('@/lib/useChat', () => ({
  useChat: () => ({
    state: mockChatState,
    send: mockChatSend,
  }),
}));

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
  stop: jest.fn(async () => {}),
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
  mockLatestVoiceProps = null;
  mockParams = {};
  mockRouter.canGoBack.mockReturnValue(true);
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

  it('shows dimmed Offline state instead of stale counts when offline', async () => {
    const onPress = jest.fn();
    await render(<StatusPill pulse={makePulse(3, 1, 2)} unsupported={false} online={false} onPress={onPress} />);
    expect(screen.getByTestId('launcher-pill-offline')).toBeTruthy();
    expect(screen.queryByTestId('launcher-pill-needs-count')).toBeNull();
    expect(screen.queryByTestId('launcher-pill-running-count')).toBeNull();
    await fireEvent.press(screen.getByTestId('launcher-status-pill'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('is hidden when unsupported or online with null pulse', async () => {
    const { rerender } = await render(<StatusPill pulse={makePulse(1, 0, 1)} unsupported={true} onPress={jest.fn()} />);
    expect(screen.queryByTestId('launcher-status-pill')).toBeNull();

    await rerender(<StatusPill pulse={null} unsupported={false} online={true} onPress={jest.fn()} />);
    expect(screen.queryByTestId('launcher-status-pill')).toBeNull();
  });
});

// ---- PromptGrid ----

describe('PromptGrid', () => {
  const prompts: SavedPrompt[] = [
    { id: 'p1', title: 'Lights off', text: 'Turn off the lights' },
    { id: 'p2', title: 'Daily brief', text: 'Summarize my day' },
  ];

  it('caps visible prompts at 5 so grid stays at 3 even rows with Save prompt', async () => {
    expect(MAX_LAUNCHER_PROMPTS).toBe(5);
    const six = Array.from({ length: 6 }, (_, i) => ({ id: `p${i + 1}`, title: `Prompt ${i + 1}`, text: `Body ${i + 1}` }));
    await render(<PromptGrid prompts={six} onSendPrompt={jest.fn()} onPrefillPrompt={jest.fn()} onManage={jest.fn()} />);
    expect(screen.getByTestId('launcher-prompt-p5')).toBeTruthy();
    expect(screen.queryByTestId('launcher-prompt-p6')).toBeNull();
    expect(screen.getByTestId('launcher-prompt-add')).toBeTruthy();
    expect(screen.getByText('All (6)')).toBeTruthy();
  });

  it('tap sends the prompt and long-press prefills without sending', async () => {
    const onSend = jest.fn();
    const onPrefill = jest.fn();
    await render(
      <PromptGrid prompts={prompts} onSendPrompt={onSend} onPrefillPrompt={onPrefill} onManage={jest.fn()} />,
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

  it('when offline, tap still fires onSendPrompt (so screen shows offline notice) and long-press prefills', async () => {
    const onSend = jest.fn();
    const onPrefill = jest.fn();
    await render(
      <PromptGrid
        prompts={prompts}
        offline
        onSendPrompt={onSend}
        onPrefillPrompt={onPrefill}
        onManage={jest.fn()}
      />,
    );

    await fireEvent.press(screen.getByTestId('launcher-prompt-p1'));
    expect(onSend).toHaveBeenCalledWith(prompts[0]);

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

  it('hold dictates into the text field, keeps accent fill + danger ring while listening, and sends on release', async () => {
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
    const idleBg = StyleSheet.flatten(mic.props.style).backgroundColor;
    expect(StyleSheet.flatten(screen.getByTestId('launcher-mic-ring').props.style).borderColor).toBe('transparent');

    await fireEvent(mic, 'pressIn');
    await fireEvent(mic, 'longPress');

    await waitFor(() => expect(mockStt.listenOnce).toHaveBeenCalledTimes(1));
    expect(onVoice).not.toHaveBeenCalled();

    // Listening preserves accent fill (high contrast in dark) and shows the danger ring.
    expect(StyleSheet.flatten(screen.getByTestId('launcher-mic').props.style).backgroundColor).toBe(idleBg);
    expect(StyleSheet.flatten(screen.getByTestId('launcher-mic-ring').props.style).borderColor).not.toBe('transparent');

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
  it('toggles startScreen preference and keeps single TalkBack focus with default thumbColor', async () => {
    await render(<StartScreenSetting />);
    const row = screen.getByTestId('start-screen-row');
    // Inner Switch is hidden from TalkBack so the Pressable row owns the single switch focus.
    expect(screen.queryByTestId('start-screen-switch')).toBeNull();
    const sw = screen.getByTestId('start-screen-switch', { includeHiddenElements: true });

    expect(row.props.accessibilityRole).toBe('switch');
    expect(row.props.accessibilityLabel).toBe('Open to Launcher');
    expect(sw.props.accessible).toBe(false);
    expect(sw.props.importantForAccessibility).toBe('no-hide-descendants');
    expect(sw.props.thumbColor).toBeUndefined();
    expect(sw.props.value).toBe(false);
    expect(getStartScreen()).toBe('chats');

    await fireEvent(sw, 'valueChange', true);
    expect(getStartScreen()).toBe('launcher');
    expect(screen.getByTestId('start-screen-switch', { includeHiddenElements: true }).props.value).toBe(true);

    await fireEvent.press(row);
    expect(getStartScreen()).toBe('chats');
  });
});

// ---- LauncherVoiceHost R1/R2/R4 approval guard ----

describe('validateVoiceApproval (R1/R2/R4)', () => {
  const VALID_APR_ID = 'apr_0123456789abcdef';
  const baseCard = (overrides: Partial<Card> = {}): Card => ({
    id: 'card_1',
    kind: 'approval',
    text: 'Approval needed: Restart service — systemctl restart frigate. Answer it in an app that supports approvals; unanswered means denied.',
    renderUrl: null,
    height: 120,
    buttons: [],
    artifactId: null,
    approval: { runId: 'run_1', approvalId: VALID_APR_ID, expiresAt: null, command: 'systemctl restart frigate', description: 'Restart service' },
    ...overrides,
  });

  it('accepts bound once and deny with a complete structured command', () => {
    expect(validateVoiceApproval(baseCard(), 's1', 'once')).toEqual({ ok: true, runId: 'run_1', approvalId: VALID_APR_ID });
    expect(validateVoiceApproval(baseCard(), 's1', 'deny')).toEqual({ ok: true, runId: 'run_1', approvalId: VALID_APR_ID });
  });

  it('N2: a bound card parsed with no actions still takes deny', () => {
    const bare = parseCard({
      v: 1,
      id: 'c_ap_bare',
      kind: 'approval',
      author: 'bridge',
      text: 'Approval needed.',
      actions: [],
      approval: { run_id: 'run_1', approval_id: VALID_APR_ID, command: 'ls', command_complete: true },
    })!;
    expect(validateVoiceApproval(bare, 's1', 'deny')).toEqual({ ok: true, runId: 'run_1', approvalId: VALID_APR_ID });
  });

  it('R2: rejects choices other than once or deny', () => {
    expect(validateVoiceApproval(baseCard(), 's1', 'always' as 'once')).toEqual({ ok: false, reason: 'invalid_choice' });
    expect(validateVoiceApproval(baseCard(), 's1', 'session' as 'once')).toEqual({ ok: false, reason: 'invalid_choice' });
  });

  it('R1: rejects unbound cards without a valid approvalId', () => {
    expect(validateVoiceApproval(baseCard({ approval: undefined }), 's1', 'once')).toEqual({ ok: false, reason: 'unbound' });
    expect(
      validateVoiceApproval(baseCard({ approval: { runId: 'run_1', approvalId: 'short', expiresAt: null } }), 's1', 'once'),
    ).toEqual({ ok: false, reason: 'unbound' });
  });

  it.each([
    ['description only', { command: '', description: 'Update the application' }],
    ['whitespace command', { command: '   ', description: '' }],
    ['command the bridge marks cut', { command: 'rm -rf /tmp/a', description: '', commandComplete: false }],
    ['older bridge, command at the 4000 limit', { command: 'x'.repeat(4000), description: '' }],
  ])('F1/F2: refuses once for %s, still allows deny', (_n, fields) => {
    const card = baseCard({ approval: { runId: 'run_1', approvalId: VALID_APR_ID, expiresAt: null, ...fields } });
    expect(validateVoiceApproval(card, 's1', 'once')).toEqual({ ok: false, reason: 'blind_approve' });
    expect(validateVoiceApproval(card, 's1', 'deny')).toEqual({ ok: true, runId: 'run_1', approvalId: VALID_APR_ID });
  });

  it('F2: a command only in the fallback text is display-only: once refused, deny allowed', () => {
    const legacy = baseCard({ approval: { runId: 'run_1', approvalId: VALID_APR_ID, expiresAt: null } });
    expect(validateVoiceApproval(legacy, 's1', 'once')).toEqual({ ok: false, reason: 'blind_approve' });
    expect(validateVoiceApproval(legacy, 's1', 'deny')).toEqual({ ok: true, runId: 'run_1', approvalId: VALID_APR_ID });
  });

  it('R4: refuses blind approve (once) when command and description are empty, while still allowing deny', () => {
    const empty = baseCard({ text: '', approval: { runId: 'run_1', approvalId: VALID_APR_ID, expiresAt: null } });
    expect(validateVoiceApproval(empty, 's1', 'once')).toEqual({ ok: false, reason: 'blind_approve' });
    expect(validateVoiceApproval(empty, 's1', 'deny')).toEqual({ ok: true, runId: 'run_1', approvalId: VALID_APR_ID });
  });
});

// ---- LauncherScreen integration ----

describe('LauncherScreen', () => {
  it('routes pill -> /work, All chats -> dismissTo/replace /, recent chip -> /session/[id], and prompt tap -> C4 send', async () => {
    await render(<LauncherScreen />);

    await fireEvent.press(screen.getByTestId('launcher-status-pill'));
    expect(mockRouter.push).toHaveBeenCalledWith('/work');

    // When canGoBack() is true (pushed over tabs), All chats dismisses back to / instead of stacking a 2nd (tabs):
    mockRouter.canGoBack.mockReturnValue(true);
    await fireEvent.press(screen.getByTestId('launcher-all-chats'));
    expect(mockRouter.dismissTo).toHaveBeenCalledWith('/');
    expect(mockRouter.replace).not.toHaveBeenCalled();

    // When canGoBack() is false (cold-start root), All chats replaces with /:
    mockRouter.canGoBack.mockReturnValue(false);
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
        params: { id: 's_new', title: '', draft: 'Turn off all living room lights', send: '1', handoff: expect.any(String) },
      }),
    );
  });

  it('?voice=1 opens VoiceMode once, clears param, and reopens on a second incoming ?voice=1 while focused', async () => {
    mockParams = { voice: '1' };
    const { rerender } = await render(<LauncherScreen />);

    await waitFor(() => expect(screen.getByTestId('mock-voice-mode')).toBeTruthy());
    expect(mockRouter.setParams).toHaveBeenCalledWith({ voice: undefined });
    expect(mockCreateSession).not.toHaveBeenCalled();

    // Close VoiceMode (no session created -> stays on launcher) and simulate setParams clearing voice:
    await act(async () => {
      mockLatestVoiceProps?.onClose();
    });
    expect(screen.queryByTestId('mock-voice-mode')).toBeNull();
    expect(mockRouter.push).not.toHaveBeenCalled();

    mockParams = { voice: undefined };
    await rerender(<LauncherScreen />);

    // Second Quick Settings tile tap while /launcher is still the focused route:
    mockParams = { voice: '1' };
    await rerender(<LauncherScreen />);
    await waitFor(() => expect(screen.getByTestId('mock-voice-mode')).toBeTruthy());
    expect(mockRouter.setParams).toHaveBeenCalledTimes(2);
    expect(mockCreateSession).not.toHaveBeenCalled();
  });

  it('opens the created session when VoiceMode closes after a spoken turn', async () => {
    mockParams = { voice: '1' };
    await render(<LauncherScreen />);
    await waitFor(() => expect(screen.getByTestId('mock-voice-mode')).toBeTruthy());

    await act(async () => {
      mockLatestVoiceProps?.send('What is the weather?');
    });
    await waitFor(() => expect(mockCreateSession).toHaveBeenCalledTimes(1));

    await act(async () => {
      mockLatestVoiceProps?.onClose();
    });
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/session/[id]',
      params: { id: 's_new', title: '' },
    });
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

  it('offline: shows ConnectionBanner, dimmed Offline pill (no stale counts), and error notice on prompt tap', async () => {
    mockApp = { ...mockApp, conn: 'offline' };
    await render(<LauncherScreen />);
    expect(screen.getByText('No network')).toBeTruthy();
    expect(screen.getByTestId('launcher-pill-offline')).toBeTruthy();
    expect(screen.queryByTestId('launcher-pill-needs-count')).toBeNull();

    await fireEvent.press(screen.getByTestId('launcher-prompt-p1'));
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(screen.getByTestId('launcher-error-notice')).toBeTruthy();
    expect(screen.getByText('Connect to your box before starting a new chat.')).toBeTruthy();
  });
});

/**
 * Jobs screens against a fake bridge (expo/fetch mocked, routed by path):
 * the list's badges, the form's live preview and validation, the detail
 * screen's last_error, actions, app delivery and run history → run log.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import JobDetailScreen from '../../app/jobs/[id]/index';
import RunLogScreen from '../../app/jobs/[id]/runs/[sid]';
import JobsScreen from '../../app/jobs/index';
import EditJobScreen from '../../app/jobs/[id]/edit';
import NewJobScreen from '../../app/jobs/new';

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


const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockBack = jest.fn();
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    router: { push: (...a: unknown[]) => mockPush(...a), replace: (...a: unknown[]) => mockReplace(...a), back: () => mockBack() },
    Stack: { Screen: () => null },
    Redirect: () => null,
    useLocalSearchParams: () => mockParams,
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
  };
});
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
// The run log reuses MessageBubble; cards pull in the WebView native module, and markdown isn't under test.
jest.mock('@/components/CardView', () => ({ CardView: () => null }));
jest.mock('@/components/Markdown', () => {
  const { Text } = jest.requireActual('react-native');
  return { Markdown: ({ value, children }: { value?: string; children?: string }) => <Text>{value ?? children}</Text> };
});

const mockReportError = jest.fn();
const mockMessages = jest.fn();
const mockSkills = jest.fn(async () => [{ name: 'arxiv-daily', description: 'papers', category: null }]);
// One stable object, like the real provider (a fresh client per render would re-run effects forever).
const mockAppValue = {
  creds: { baseUrl: 'https://box', token: 'tok' },
  client: { baseUrl: 'https://box', messages: (sid: string) => mockMessages(sid), skills: () => mockSkills() },
  conn: 'ok',
  reportError: (e: unknown) => mockReportError(e),
};
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockAppValue }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fetchMock: jest.Mock = require('expo/fetch').fetch;
type Call = { method: string; path: string; body: any };
let calls: Call[] = [];
type Handler = (c: Call) => { status?: number; body: unknown } | undefined;
let handler: Handler = () => undefined;
beforeEach(() => {
  calls = [];
  mockPush.mockClear();
  mockReplace.mockClear();
  mockBack.mockClear();
  mockReportError.mockClear();
  fetchMock.mockImplementation(async (url: string, init: { method: string; body?: string }) => {
    const c = { method: init.method, path: url.replace('https://box', ''), body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(c);
    const r = handler(c) ?? { status: 404, body: { error: { code: 'not_found' } } };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  });
});

const job = (over: Record<string, unknown> = {}) => ({
  id: 'abc123def456',
  name: 'Morning brief',
  prompt: 'do the thing',
  skills: [],
  schedule: { kind: 'cron', expr: '0 8 * * *', display: '0 8 * * *' },
  schedule_display: '0 8 * * *',
  enabled: true,
  state: 'scheduled',
  next_run_at: '2026-11-28T08:00:00-08:00',
  last_run_at: '2026-11-27T08:00:00-08:00',
  last_status: 'ok',
  last_error: null,
  deliver: 'telegram:12345',
  app_delivery: 'off',
  ...over,
});

describe('jobs list', () => {
  it('shows name, schedule_display, next run, an error badge with the redacted error, and paused', async () => {
    handler = (c) =>
      c.path === '/jobs'
        ? {
            body: {
              jobs: [
                job(),
                job({ id: 'bbb', name: 'HA monitor', last_status: 'error', last_error: 'Provider error: [REDACTED]' }),
                job({ id: 'ccc', name: 'Lifting', state: 'paused', enabled: false, schedule_display: 'Mondays at 8:00am' }),
              ],
            },
          }
        : undefined;
    await render(<JobsScreen />);
    expect(await screen.findByText('HA monitor')).toBeTruthy();
    expect(screen.getByText('Morning brief')).toBeTruthy();
    expect(screen.getAllByText('0 8 * * *').length).toBe(2);
    expect(screen.getByText('Mondays at 8:00am')).toBeTruthy();
    expect(screen.getByLabelText('Status: Error')).toBeTruthy();
    expect(screen.getByText('Provider error: [REDACTED]')).toBeTruthy();
    expect(screen.getByLabelText('Status: Paused')).toBeTruthy();
    expect(screen.getAllByText(/^Next /).length).toBe(2);
    await fireEvent.press(screen.getByTestId('job-bbb'));
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/jobs/[id]', params: { id: 'bbb' } });
  });

  it('says why when the list fails to load', async () => {
    handler = () => ({ status: 502, body: { error: { code: 'upstream', message: 'Hermes is unreachable' } } });
    await render(<JobsScreen />);
    expect(await screen.findByText('Hermes is unreachable')).toBeTruthy();
    expect(mockReportError).toHaveBeenCalled();
  });
});

describe('new job form', () => {
  const previews: Record<string, unknown> = {
    'every 15m': { valid: true, human: 'Every 15 minutes', next_runs: [] },
    '0 8 * * *': {
      valid: true,
      human: 'Every day at 08:00',
      next_runs: [1, 2, 3, 4, 5].map((d) => `2026-12-0${d}T08:00:00-08:00`),
    },
    '0 8 * *': { valid: false, reason: 'Cron needs 5 fields (minute hour day month weekday).' },
  };
  beforeEach(() => {
    handler = (c) => {
      if (c.path === '/jobs/schedule-preview') return { body: previews[c.body.schedule] ?? { valid: false, reason: 'Unknown format' } };
      if (c.method === 'POST' && c.path === '/jobs') return { body: { job: job({ id: 'newjob000001', name: c.body.name }) } };
      if (c.method === 'PUT' && c.path === '/jobs/newjob000001/app-delivery') return { body: { mode: c.body.mode } };
      return undefined;
    };
  });

  it('glass fix #2: new and edit job forms take the measured header height as keyboard offset', async () => {
    const { HeaderHeightContext } = jest.requireActual('expo-router/react-navigation');
    for (const Screen of [NewJobScreen, EditJobScreen]) {
      const { container } = await render(
        <HeaderHeightContext.Provider value={64}>
          <Screen />
        </HeaderHeightContext.Provider>,
      );
      expect(kavOffsets(container)).toEqual([64]);
    }
  });

  it('shows the live preview (human text + next 5 runs) and creates the job', async () => {
    await render(<NewJobScreen />);
    // Default preset: daily at 08:00.
    expect(await screen.findByText('Every day at 08:00')).toBeTruthy();
    expect(screen.getAllByText(/^• /)).toHaveLength(5);
    await fireEvent.changeText(screen.getByLabelText('Job name'), 'Morning brief');
    await fireEvent.changeText(screen.getByLabelText('Job prompt'), 'do the thing');
    await fireEvent.press(screen.getByRole('radio', { name: 'Alert' }));
    await act(async () => {
      await fireEvent.press(screen.getByText('Create job'));
    });
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith({ pathname: '/jobs/[id]', params: { id: 'newjob000001' } }));
    const post = calls.find((c) => c.method === 'POST' && c.path === '/jobs')!;
    expect(post.body).toEqual({ name: 'Morning brief', schedule: '0 8 * * *', prompt: 'do the thing' });
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ mode: 'alert' });
  });

  it('shows why a typed cron is invalid and refuses to save it', async () => {
    await render(<NewJobScreen />);
    await screen.findByText('Every day at 08:00');
    await fireEvent.press(screen.getByText('Custom'));
    await fireEvent.changeText(screen.getByLabelText('Schedule (cron or every N m/h/d)'), '0 8 * *');
    expect(await screen.findByText('Cron needs 5 fields (minute hour day month weekday).')).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText('Job name'), 'X');
    await fireEvent.changeText(screen.getByLabelText('Job prompt'), 'y');
    await act(async () => {
      await fireEvent.press(screen.getByText('Create job'));
    });
    expect(calls.some((c) => c.method === 'POST' && c.path === '/jobs')).toBe(false);
  });

  it('flags a missing name and prompt only after a save attempt', async () => {
    await render(<NewJobScreen />);
    await screen.findByText('Every day at 08:00');
    expect(screen.queryByText('Give the job a name.')).toBeNull();
    await act(async () => {
      await fireEvent.press(screen.getByText('Create job'));
    });
    expect(screen.getByText('Give the job a name.')).toBeTruthy();
    expect(screen.getByText('Say what the job should do, or pick a skill.')).toBeTruthy();
    expect(calls.some((c) => c.path === '/jobs' && c.method === 'POST')).toBe(false);
  });

  it('a preset chip switches the schedule and re-previews', async () => {
    await render(<NewJobScreen />);
    await screen.findByText('Every day at 08:00');
    await fireEvent.press(screen.getByText('Every 15 min'));
    expect(await screen.findByText('Every 15 minutes')).toBeTruthy();
    expect(calls.filter((c) => c.path === '/jobs/schedule-preview').map((c) => c.body.schedule)).toEqual(['0 8 * * *', 'every 15m']);
  });

  it('shows the bridge’s reason when create fails', async () => {
    const base = handler;
    handler = (c) => (c.method === 'POST' && c.path === '/jobs' ? { status: 400, body: { error: 'Prompt blocked by the cron scanner' } } : base(c));
    await render(<NewJobScreen />);
    await screen.findByText('Every day at 08:00');
    await fireEvent.changeText(screen.getByLabelText('Job name'), 'X');
    await fireEvent.changeText(screen.getByLabelText('Job prompt'), 'y');
    await act(async () => {
      await fireEvent.press(screen.getByText('Create job'));
    });
    expect(await screen.findByText('Prompt blocked by the cron scanner')).toBeTruthy();
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

describe('job detail', () => {
  const runs = [
    { session_id: 'cron_abc123def456_20261126_080000', started_at: 1764172800, ended_at: 1764172865, end_reason: 'cron_complete', title: 'Morning brief · 08:00' },
    { session_id: 'cron_abc123def456_20261127_080000', started_at: 1764259200, ended_at: 1764259230, end_reason: 'agent_error', title: 'Morning brief · 08:00' },
  ];
  let current: ReturnType<typeof job>;
  beforeEach(() => {
    mockParams = { id: 'abc123def456' };
    current = job({ last_status: 'error', last_error: 'Error: token [REDACTED] rejected' });
    handler = (c) => {
      const base = '/jobs/abc123def456';
      if (c.method === 'GET' && c.path === base) return { body: { job: current } };
      if (c.path === `${base}/runs?limit=20`) return { body: { runs } };
      if (c.path === `${base}/pause`) {
        current = { ...current, state: 'paused', enabled: false };
        return { body: { job: current } };
      }
      if (c.path === `${base}/run`) return { body: { job: current } };
      if (c.path === `${base}/app-delivery`) return { body: { mode: c.body.mode } };
      if (c.method === 'DELETE' && c.path === base) return { body: { ok: true } };
      return undefined;
    };
  });

  it('shows last_error as given, Hermes delivery without the chat id, and run history newest first', async () => {
    await render(<JobDetailScreen />);
    expect(await screen.findByText('Error: token [REDACTED] rejected')).toBeTruthy();
    expect(screen.getByText('telegram')).toBeTruthy();
    expect(screen.queryByText(/12345/)).toBeNull();
    const rows = await screen.findAllByTestId(/^run-/);
    expect(rows.map((r) => r.props.testID)).toEqual(['run-cron_abc123def456_20261127_080000', 'run-cron_abc123def456_20261126_080000']);
    expect(screen.getByText('1 m 5 s')).toBeTruthy();
    expect(screen.getAllByText('Error')).toHaveLength(2); // the job badge + the failed run
    expect(screen.getByText('OK')).toBeTruthy();
    await fireEvent.press(rows[1]);
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/jobs/[id]/runs/[sid]',
      params: { id: 'abc123def456', sid: 'cron_abc123def456_20261126_080000', title: 'Morning brief · 08:00' },
    });
  });

  it('pause, run now and app delivery call the bridge; the screen reloads', async () => {
    await render(<JobDetailScreen />);
    await screen.findByText('Pause');
    await act(async () => {
      await fireEvent.press(screen.getByText('Pause'));
    });
    expect(await screen.findByText('Resume')).toBeTruthy();
    await act(async () => {
      await fireEvent.press(screen.getByText('Run now'));
    });
    expect(await screen.findByText(/^Started\./)).toBeTruthy();
    await act(async () => {
      await fireEvent.press(screen.getByRole('radio', { name: 'Brief' }));
    });
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Brief' }).props.accessibilityState.checked).toBe(true));
    const posts = calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`);
    expect(posts).toEqual(['POST /jobs/abc123def456/pause', 'POST /jobs/abc123def456/run', 'PUT /jobs/abc123def456/app-delivery']);
  });

  it('reverts app delivery if the bridge refuses it', async () => {
    const base = handler;
    handler = (c) => (c.path.endsWith('/app-delivery') ? { status: 500, body: { error: { message: 'db locked' } } } : base(c));
    await render(<JobDetailScreen />);
    await screen.findByText('Pause');
    await act(async () => {
      await fireEvent.press(screen.getByRole('radio', { name: 'Alert' }));
    });
    expect(await screen.findByText('db locked')).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Off' }).props.accessibilityState.checked).toBe(true);
  });

  it('delete asks first (destructive) and only deletes on confirm', async () => {
    const spy = jest.spyOn(Alert, 'alert');
    await render(<JobDetailScreen />);
    await screen.findByText('Delete');
    await fireEvent.press(screen.getByText('Delete'));
    expect(spy).toHaveBeenCalledTimes(1);
    const buttons = spy.mock.calls[0][2]!;
    expect(buttons.map((b) => b.style)).toEqual(['cancel', 'destructive']);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await act(async () => {
      buttons[1].onPress!();
    });
    await waitFor(() => expect(mockBack).toHaveBeenCalled());
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/jobs/abc123def456']);
    spy.mockRestore();
  });

  it('a history failure does not hide the job', async () => {
    const base = handler;
    handler = (c) => (c.path.includes('/runs') ? { status: 502, body: { error: { message: 'history unavailable' } } } : base(c));
    await render(<JobDetailScreen />);
    expect(await screen.findByText('history unavailable')).toBeTruthy();
    expect(screen.getByText('Error: token [REDACTED] rejected')).toBeTruthy();
  });
});

describe('run log', () => {
  it('renders the cron session’s messages read-only', async () => {
    mockParams = { id: 'abc123def456', sid: 'cron_abc123def456_20261126_080000', title: 'Morning brief · 08:00' };
    mockMessages.mockResolvedValue([
      { id: '1', role: 'user', content: 'cron prompt', toolName: null, timestamp: 1 },
      { id: '2', role: 'assistant', content: 'Here is your brief.', toolName: null, timestamp: 2 },
    ]);
    await render(<RunLogScreen />);
    expect(await screen.findByText('Here is your brief.')).toBeTruthy();
    expect(mockMessages).toHaveBeenCalledWith('cron_abc123def456_20261126_080000');
    expect(screen.getByText('Read-only run log')).toBeTruthy();
    expect(screen.queryByPlaceholderText(/message/i)).toBeNull();
  });
});

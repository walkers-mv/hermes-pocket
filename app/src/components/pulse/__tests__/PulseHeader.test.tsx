/**
 * RD chats: the Pulse header on the Chats tab against a fake bridge — sections and caps,
 * "+N more" → Work, taps, Approve from the Chats tab (card leaves, Pulse refreshed),
 * the collapsed line, pull to refresh, and the fallback for a bridge without B1/B2.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { RefreshControl } from 'react-native';
import { ApiError } from '@/lib/api';
import SessionsScreen from '../../../app/(tabs)/index';
import { TODAY_CARD_WIDTH } from '../PulseHeader';

const mockPush = jest.fn();
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    router: { push: (...a: unknown[]) => mockPush(...a) },
    Stack: { Screen: () => null },
    useFocusEffect: (cb: () => void | (() => void)) => useEffect(cb, [cb]),
  };
});
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
jest.mock('expo-sqlite', () => ({ openDatabaseSync: jest.fn() }));
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
jest.mock('@/lib/cache', () => ({ cache: { sessions: () => [], setSessions: () => {}, forgetSession: () => {} } }));

const NOW = Math.floor(Date.now() / 1000);
const APPROVAL_A = 'apprAAAAAAAAAAAAAAAA';
const appr = (id: string, n: number) => ({
  approval_id: id,
  session_id: `s${n}`,
  run_id: `run_${n}`,
  session_title: `Chat ${n}`,
  command: 'systemctl restart frigate',
  description: 'Run a shell command',
  expires_at: NOW + 600,
});
const evt = (n: number, extra: Record<string, unknown> = {}) => ({
  event_id: `evt${String(n).padStart(16, '0')}`,
  kind: 'brief',
  title: `Morning brief ${n}`,
  created_at: NOW - 60,
  read_at: null,
  data: {},
  ...extra,
});

type PulseBody = Record<string, unknown> | ApiError;
let pulseBody: PulseBody;
let approvalsBody: Record<string, unknown> | ApiError;
let runsBody: unknown;
let calls: { path: string; method: string; body?: unknown }[] = [];
const fullPulse = () => ({
  needs_you: {
    approvals: [appr(APPROVAL_A, 1)],
    approvals_total: 1,
    blocked: [
      { task_id: 't1', title: 'DuckLake snapshot', question: null },
      { task_id: 't2', title: 'Second task', question: null },
      { task_id: 't3', title: 'Third task', question: null },
    ],
    blocked_total: 4,
  },
  running: {
    items: [
      { session_id: 's1', run_id: 'run_a', session_title: 'Draft Q1 eval report', started_at: NOW - 240, step: 6, current_tool: 'web.search', current_preview: 'emmabench rubric' },
      { session_id: 's2', run_id: 'run_b', started_at: NOW - 60 },
    ],
    total: 2,
  },
  today: { items: [evt(1, { body: 'Rain after 3pm; bins tomorrow' }), evt(2, { kind: 'job_failed', title: 'Backup failed', data: { job_id: 'job_9' } })] },
  up_next: [],
  counts: { unread: 1, approvals: 1, running: 2, blocked: 4 },
});
const emptyPulse = () => ({ needs_you: {}, running: {}, today: {}, up_next: [], counts: { unread: 0, approvals: 0, running: 0, blocked: 0 } });

const notFound = () => new ApiError('Not Found', 404, 'not_found');
const makeRequest = () =>
  jest.fn(async (path: string, init: { method?: string; body?: unknown } = {}) => {
    calls.push({ path, method: init.method ?? 'GET', body: init.body });
    if (path.startsWith('/pulse')) {
      if (pulseBody instanceof ApiError) throw pulseBody;
      return pulseBody;
    }
    if (path === '/approvals') {
      if (approvalsBody instanceof ApiError) throw approvalsBody;
      return approvalsBody;
    }
    if (path.startsWith('/sessions?'))
      return { object: 'list', data: [{ id: 's2', title: 'Bin day', source: 'api_server', last_active: NOW - 30 }], has_more: false };
    if (path === '/runs?active=1') return runsBody;
    if (path.endsWith('/approval') && init.method === 'POST') return null;
    throw notFound();
  });

const mockInbox = { dismiss: jest.fn(async (_id: string) => undefined), markRead: jest.fn(async (_id: string) => undefined) };
jest.mock('@/components/inbox/useInboxClient', () => ({ useInboxClient: () => mockInbox }));

const mockApp: Record<string, unknown> = {};
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

beforeEach(() => {
  calls = [];
  mockPush.mockClear();
  pulseBody = fullPulse();
  approvalsBody = { object: 'list', bound: true, data: [] };
  runsBody = { data: [] };
  // A fresh client per test: the Pulse poller is shared per client object.
  Object.assign(mockApp, {
    client: { request: makeRequest(), createSession: jest.fn(), deleteSession: jest.fn(), renameSession: jest.fn() },
    conn: 'ok',
    health: null,
    reportError: jest.fn(),
    outbox: { dropSession: jest.fn() },
  });
});

const pulseCalls = () => calls.filter((c) => c.path.startsWith('/pulse')).length;

it('asks /pulse for today with cap 3 and shows the three sections', async () => {
  await render(<SessionsScreen />);
  expect(await screen.findByTestId('pulse-needs-you')).toBeTruthy();
  const p = calls.find((c) => c.path.startsWith('/pulse'))!.path;
  expect(p).toMatch(/^\/pulse\?since=\d+&cap=3$/);
  expect(screen.getByTestId('pulse-needs-you-head')).toHaveTextContent('Needs you · 5');
  expect(screen.getByTestId('pulse-running-head')).toHaveTextContent('Running · 2');
  expect(screen.getByTestId('pulse-today-head')).toHaveTextContent('Today');
  expect(screen.getByTestId(`approval-card-${APPROVAL_A}-command`)).toHaveTextContent('systemctl restart frigate');
  expect(screen.queryByTestId('pulse-update-hint')).toBeNull();
  expect(screen.queryByTestId('run-strip')).toBeNull();
});

it('Needs you is capped at 3 rows; "+N more" opens Work', async () => {
  await render(<SessionsScreen />);
  await screen.findByTestId('pulse-needs-you');
  expect(screen.getByTestId('pulse-blocked-t1')).toBeTruthy();
  expect(screen.getByTestId('pulse-blocked-t2')).toBeTruthy();
  expect(screen.queryByTestId('pulse-blocked-t3')).toBeNull();
  expect(screen.getByTestId('pulse-needs-you-more')).toHaveTextContent('+2 more');
  expect(screen.queryByTestId('pulse-running-more')).toBeNull();
  await fireEvent.press(screen.getByTestId('pulse-needs-you-more'));
  expect(mockPush).toHaveBeenCalledWith('/work');
});

it('blocked row opens the Kanban task', async () => {
  await render(<SessionsScreen />);
  await fireEvent.press(await screen.findByTestId('pulse-blocked-t1'));
  expect(screen.getByTestId('pulse-blocked-t1')).toHaveTextContent(/Blocked · DuckLake snapshot needs input/);
  expect(mockPush).toHaveBeenCalledWith('/kanban/t1');
});

it('Running: B4 line, title from the chat list when the bridge sent none, tap attaches to the run', async () => {
  await render(<SessionsScreen />);
  const a = await screen.findByTestId('run-run_a');
  expect(a).toHaveTextContent(/Draft Q1 eval report/);
  expect(a).toHaveTextContent(/4m/);
  expect(a).toHaveTextContent(/Step 6 · web\.search “emmabench rubric”/);
  expect(a.props.accessibilityLabel).toBe('Draft Q1 eval report, Step 6 · web.search “emmabench rubric”, 4m');
  await waitFor(() => expect(screen.getByTestId('run-run_b')).toHaveTextContent(/Bin day/));
  // No B4 fields: the time is in the line, not printed twice.
  expect(screen.getByTestId('run-run_b')).toHaveTextContent('Bin dayrunning · 1m');
  expect(screen.getByTestId('run-run_b').props.accessibilityLabel).toBe('Bin day, running · 1m');
  await fireEvent.press(a);
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/session/[id]',
    params: { id: 's1', title: 'Draft Q1 eval report', runId: 'run_a', after: '0' },
  });
});

it('Today cards: "time · kind", tap goes where the Inbox would', async () => {
  await render(<SessionsScreen />);
  const card = await screen.findByTestId(`today-evt${String(2).padStart(16, '0')}`);
  expect(card).toHaveTextContent(/· job failed/);
  expect(screen.getByTestId(`today-evt${String(1).padStart(16, '0')}`)).toHaveTextContent(/· scheduled/);
  expect(screen.getByTestId(`today-evt${String(1).padStart(16, '0')}-body`)).toHaveTextContent('Rain after 3pm; bins tomorrow');
  expect(screen.queryByTestId(`today-evt${String(2).padStart(16, '0')}-body`)).toBeNull();
  // Fixed-width cards in a horizontal row, so three never squeeze to ~85dp.
  const { StyleSheet } = jest.requireActual('react-native');
  expect(screen.getByTestId('pulse-today-row').props.horizontal).toBe(true);
  expect(StyleSheet.flatten(card.props.style).width).toBe(TODAY_CARD_WIDTH);
  await fireEvent.press(card);
  expect(mockPush).toHaveBeenCalledWith('/jobs/job_9');
});

it('Approve on the Chats tab: posts once with the approval id, the card leaves, the Pulse refreshes', async () => {
  await render(<SessionsScreen />);
  const approve = await screen.findByTestId(`approval-card-${APPROVAL_A}-approve`);
  const before = pulseCalls();
  pulseBody = { ...fullPulse(), needs_you: { ...fullPulse().needs_you, approvals: [], approvals_total: 0 } };
  await act(async () => {
    await fireEvent.press(approve);
  });
  expect(calls).toContainEqual({ path: '/sessions/s1/runs/run_1/approval', method: 'POST', body: { choice: 'once', approval_id: APPROVAL_A } });
  await waitFor(() => expect(screen.queryByTestId(`approval-card-${APPROVAL_A}`)).toBeNull());
  expect(screen.getByTestId('snackbar')).toHaveTextContent('Approved once');
  await waitFor(() => expect(pulseCalls()).toBeGreaterThan(before));
  expect(screen.getByTestId('pulse-needs-you-head')).toHaveTextContent('Needs you · 4');
});

it('Deny works the same way', async () => {
  await render(<SessionsScreen />);
  await act(async () => {
    await fireEvent.press(await screen.findByTestId(`approval-card-${APPROVAL_A}-deny`));
  });
  expect(calls).toContainEqual({ path: '/sessions/s1/runs/run_1/approval', method: 'POST', body: { choice: 'deny', approval_id: APPROVAL_A } });
  await waitFor(() => expect(screen.queryByTestId(`approval-card-${APPROVAL_A}`)).toBeNull());
  expect(screen.getByTestId('snackbar')).toHaveTextContent('Denied');
});

it('everything empty: the Pulse is one line', async () => {
  pulseBody = emptyPulse();
  await render(<SessionsScreen />);
  expect(await screen.findByTestId('pulse-quiet')).toBeTruthy();
  for (const id of ['pulse-needs-you', 'pulse-running', 'pulse-today']) expect(screen.queryByTestId(id)).toBeNull();
});

it('only some sections empty: those hide, the others stay', async () => {
  pulseBody = { ...emptyPulse(), today: { items: [evt(1)] } };
  await render(<SessionsScreen />);
  expect(await screen.findByTestId('pulse-today')).toBeTruthy();
  expect(screen.queryByTestId('pulse-needs-you')).toBeNull();
  expect(screen.queryByTestId('pulse-running')).toBeNull();
  expect(screen.queryByTestId('pulse-quiet')).toBeNull();
});

it('pull to refresh reloads the Pulse too', async () => {
  const { container } = await render(<SessionsScreen />);
  await screen.findByTestId('pulse-needs-you');
  const before = pulseCalls();
  const list = container.queryAll((n) => n.props.refreshControl != null)[0];
  const control = list.props.refreshControl as { type: unknown; props: { onRefresh: () => Promise<void> } };
  expect(control.type).toBe(RefreshControl);
  await act(async () => {
    await control.props.onRefresh();
  });
  expect(pulseCalls()).toBeGreaterThan(before);
});

it('offline: no Pulse request, nothing drawn', async () => {
  mockApp.conn = 'offline';
  await render(<SessionsScreen />);
  await act(async () => {});
  expect(pulseCalls()).toBe(0);
  expect(screen.queryByTestId('pulse')).toBeNull();
});

describe('bridge without /pulse', () => {
  beforeEach(() => {
    pulseBody = notFound();
    runsBody = { data: [{ session_id: 's2', run_id: 'run_7', started_at: 1, detached: true, last_seq: 41 }] };
  });

  it('keeps the old run strip and says to update the bridge', async () => {
    await render(<SessionsScreen />);
    expect(await screen.findByTestId('pulse-update-hint')).toHaveTextContent('Update the bridge for Needs you / Today.');
    expect(await screen.findByTestId('run-strip')).toBeTruthy();
    expect(screen.getByLabelText('Bin day, running')).toBeTruthy();
    expect(screen.queryByTestId('pulse-today')).toBeNull();
    expect(screen.queryByTestId('pulse-quiet')).toBeNull();
  });

  it('Needs you from GET /approvals when the bridge has it', async () => {
    approvalsBody = { object: 'list', bound: true, data: [appr(APPROVAL_A, 1)] };
    await render(<SessionsScreen />);
    expect(await screen.findByTestId(`approval-card-${APPROVAL_A}`)).toBeTruthy();
  });

  it('no /approvals either: Needs you hidden', async () => {
    approvalsBody = notFound();
    await render(<SessionsScreen />);
    await screen.findByTestId('run-strip');
    await waitFor(() => expect(calls.some((c) => c.path === '/approvals')).toBe(true));
    expect(screen.queryByTestId('pulse-needs-you')).toBeNull();
  });
});

describe('Today: long-press to dismiss, opened cards read', () => {
  const E1 = `evt${String(1).padStart(16, '0')}`;
  const E2 = `evt${String(2).padStart(16, '0')}`;
  beforeEach(() => {
    mockInbox.dismiss.mockReset().mockResolvedValue(undefined);
    mockInbox.markRead.mockReset().mockResolvedValue(undefined);
  });

  it('long-press → Dismiss: the card goes at once and the bridge is told; the other stays', async () => {
    await render(<SessionsScreen />);
    const card = await screen.findByTestId(`today-${E1}`);
    await fireEvent(card, 'longPress');
    await act(async () => {
      await fireEvent.press(screen.getByText('Dismiss'));
    });
    expect(mockInbox.dismiss).toHaveBeenCalledWith(E1);
    expect(screen.queryByTestId(`today-${E1}`)).toBeNull();
    expect(screen.getByTestId(`today-${E2}`)).toBeTruthy();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('the bridge refusing the dismiss puts the card back and reports it', async () => {
    mockInbox.dismiss.mockRejectedValueOnce(new Error('offline'));
    await render(<SessionsScreen />);
    await fireEvent(await screen.findByTestId(`today-${E1}`), 'longPress');
    await act(async () => {
      await fireEvent.press(screen.getByText('Dismiss'));
    });
    await waitFor(() => expect(screen.getByTestId(`today-${E1}`)).toBeTruthy());
    expect(mockApp.reportError).toHaveBeenCalled();
  });

  it('screen readers get a Dismiss action', async () => {
    await render(<SessionsScreen />);
    const card = await screen.findByTestId(`today-${E2}`);
    expect(card.props.accessibilityActions).toEqual([{ name: 'dismiss', label: 'Dismiss' }]);
    await act(async () => {
      card.props.onAccessibilityAction({ nativeEvent: { actionName: 'dismiss' } });
    });
    expect(mockInbox.dismiss).toHaveBeenCalledWith(E2);
    expect(screen.queryByTestId(`today-${E2}`)).toBeNull();
  });

  it('opening an unread card marks it read and dims it; Open in the menu does the same', async () => {
    await render(<SessionsScreen />);
    const { StyleSheet } = jest.requireActual('react-native');
    const card = await screen.findByTestId(`today-${E1}`);
    expect(StyleSheet.flatten(card.props.style).opacity).toBe(1);
    await fireEvent.press(card);
    expect(mockInbox.markRead).toHaveBeenCalledWith(E1);
    await waitFor(() => expect(StyleSheet.flatten(screen.getByTestId(`today-${E1}`).props.style).opacity).toBe(0.6));
    await fireEvent(screen.getByTestId(`today-${E2}`), 'longPress');
    await fireEvent.press(screen.getByText('Open'));
    expect(mockInbox.markRead).toHaveBeenCalledWith(E2);
    expect(mockPush).toHaveBeenCalledWith('/jobs/job_9');
  });
});

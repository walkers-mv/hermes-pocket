/**
 * RD Work tab (C1) against a fake bridge (one fake fetch for every client): Needs you
 * first, chip filtering + counts, the job switch (optimistic, rollback + snackbar,
 * survives a refetch), lane counts, and the fallbacks on a bridge without /pulse or kanban.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import WorkScreen from '../../../app/(tabs)/work';

const mockPush = jest.fn();
jest.mock('expo-router', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { useEffect } = require('react');
  return {
    router: { push: (...a: unknown[]) => mockPush(...a), back: jest.fn(), canGoBack: () => false },
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
    useNavigation: () => ({ setOptions: jest.fn() }),
  };
});
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
jest.mock('@/components/Markdown', () => ({ Markdown: () => null }));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fetchMock: jest.Mock = require('expo/fetch').fetch;
let mockApp: Record<string, unknown>;
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const AP = '0123456789abcdef0123456789abcdef';
const evt = (n: number) => `evt_${String(n).padStart(16, '0')}`;
const nowSec = () => Math.floor(Date.now() / 1000);
function todayAt(h: number, m = 0): number {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

let pulseStatus: number;
let kanbanStatus: number;
let pauseStatus: number;
let jobsStatus: number;
/** Holds the pause/resume answer until released (to see the optimistic state). */
let gate: Promise<void> | null = null;
let jobs: Record<string, unknown>[];
const seen: string[] = [];

function pulseBody() {
  return {
    needs_you: {
      approvals: [
        { approval_id: AP, session_id: 's1', run_id: 'run_1', session_title: 'Frigate keeps dropping', command: 'systemctl restart frigate', description: '', expires_at: nowSec() + 60, trigger: null },
      ],
      approvals_total: 1,
      blocked: [{ task_id: 't_1', title: 'Refresh DuckLake snapshot', question: null }],
      blocked_total: 1,
    },
    running: { items: [{ session_id: 's2', run_id: 'run_2', session_title: 'Draft Q1 eval report', started_at: nowSec() - 240, step: 6, current_tool: 'web.search', current_preview: 'eval rubric', awaiting_approval: false }], total: 1 },
    today: { items: [] },
    up_next: [],
    counts: { unread: 2, approvals: 1, running: 1, blocked: 1 },
  };
}

const notifications = () => ({
  object: 'list',
  has_more: false,
  unread: 2,
  data: [
    { event_id: evt(1), kind: 'approval', title: 'Run a command?', body: '', data: { session_id: 's1', run_id: 'run_1', approval_id: AP, expires_at: nowSec() + 60 }, created_at: 10, read_at: null, dismissed_at: null, state: 'pending' },
    { event_id: evt(2), kind: 'brief', title: 'Morning brief', body: 'Three things', data: { job_id: 'j1', session_id: 'cron_j1_1' }, created_at: 20, read_at: null, dismissed_at: null },
  ],
});

const board = () => ({
  board: { id: 'default', name: 'Default' },
  default_lane: 'running',
  lanes: [
    { id: 'triage', count: 2 },
    { id: 'todo', count: 5 },
    { id: 'ready', count: 3 },
    { id: 'running', count: 3 },
    { id: 'blocked', count: 1 },
    { id: 'done', count: 9 },
  ],
  blocked: { count: 1, needs_you: 1, alert: true },
});

beforeEach(() => {
  mockPush.mockClear();
  seen.length = 0;
  pulseStatus = 200;
  kanbanStatus = 200;
  pauseStatus = 200;
  jobsStatus = 200;
  gate = null;
  jobs = [
    { id: 'j1', name: 'Morning brief', schedule: '0 7 * * *', enabled: true, state: 'scheduled', next_run_at: todayAt(7) },
    { id: 'j2', name: 'Nightly wiki sync', schedule: '0 22 * * *', enabled: false, state: 'paused', next_run_at: todayAt(22) },
    { id: 'j3', name: 'Weekly review', schedule: '0 9 * * 1', enabled: true, state: 'scheduled', next_run_at: todayAt(9) + 3 * 86_400 },
  ];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init: { method?: string }) => {
    const path = url.replace('https://box', '');
    const method = init?.method ?? 'GET';
    seen.push(`${method} ${path}`);
    if (path.startsWith('/pulse')) return pulseStatus === 200 ? json(pulseBody()) : json({ detail: 'Not Found' }, pulseStatus);
    if (path.startsWith('/notifications?')) return json(notifications());
    if (path === '/jobs') return jobsStatus === 200 ? json({ jobs }) : json({ error: 'boom' }, jobsStatus);
    const act = /^\/jobs\/(\w+)\/(pause|resume)$/.exec(path);
    if (act) {
      if (gate) await gate;
      if (pauseStatus !== 200) return json({ error: 'boom' }, pauseStatus);
      const j = jobs.find((x) => x.id === act[1])!;
      Object.assign(j, act[2] === 'pause' ? { enabled: false, state: 'paused' } : { enabled: true, state: 'scheduled' });
      return json({ job: j });
    }
    if (path === '/kanban/boards/default')
      return kanbanStatus === 200 ? json(board()) : json({ error: { code: 'native_kanban_unavailable', message: 'no kanban' } }, kanbanStatus);
    if (path.startsWith('/kanban/boards/default/lanes/blocked'))
      return json({ lane: 'blocked', items: [{ id: 't_9', board: 'default', lane: 'blocked', title: 'Pick a backup disk', created_at: 1, updated_at: 1, moved_at: 1, needs_you: true }], next: null });
    if (path.startsWith('/runs?active=1')) return json({ data: [{ session_id: 's7', run_id: 'run_7', started_at: nowSec() - 30 }] });
    if (path.endsWith('/approval')) return json({ object: 'list', data: [{ approval_id: AP, command: 'systemctl restart frigate', description: '', expires_at: nowSec() + 60 }] });
    return json({ detail: 'Not Found' }, 404);
  });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { BridgeClient } = require('@/lib/api');
  mockApp = { creds: { baseUrl: 'https://box', token: 'tok' }, client: new BridgeClient('https://box', 'tok'), health: null, conn: 'ok', reportError: jest.fn() };
});

const sectionOrder = () => screen.getAllByTestId(/^work-section-/).map((n) => String(n.props.testID).replace('work-section-', ''));

describe('Work tab', () => {
  it('All: Needs you first, then Running, Inbox, Up next, Board; chip counts from Pulse + jobs', async () => {
    await render(<WorkScreen />);
    await waitFor(() => expect(screen.getByTestId('work-board')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('work-upnext')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId(`inbox-card-${evt(2)}`)).toBeTruthy());
    expect(sectionOrder()).toEqual(['needs', 'running', 'inbox', 'upnext', 'board']);
    const needs = screen.getByTestId('work-needs');
    expect(within(needs).getByText('systemctl restart frigate')).toBeTruthy();
    expect(within(needs).getByText('Refresh DuckLake snapshot')).toBeTruthy();
    // Approval rows come before blocked tasks.
    const ids = within(needs).getAllByTestId(/^work-(approval|blocked)-[^-]+$/).map((n) => n.props.testID);
    expect(ids).toEqual([`work-approval-${AP}`, 'work-blocked-t_1']);
    expect(screen.getByText('Inbox 2')).toBeTruthy();
    expect(screen.getByText('Runs 1')).toBeTruthy();
    expect(screen.getByText('Jobs 3')).toBeTruthy();
    // Running: B4 title, elapsed, step line.
    expect(screen.getByText('Draft Q1 eval report')).toBeTruthy();
    expect(screen.getByText('4m')).toBeTruthy();
    expect(screen.getByText('Step 6 · web.search “eval rubric”')).toBeTruthy();
    // The Inbox preview leaves the approval to Needs you.
    expect(screen.queryByTestId(`inbox-card-${evt(1)}`)).toBeNull();
    expect(screen.getByTestId(`inbox-card-${evt(2)}`)).toBeTruthy();
    // Up next: today only, in time order; the paused one is there, switched off.
    const upnext = screen.getByTestId('work-upnext');
    expect(within(upnext).getAllByTestId(/^work-job-j\d$/).map((n) => n.props.testID)).toEqual(['work-job-j1', 'work-job-j2']);
    expect(screen.getByTestId('work-job-switch-j1').props.value).toBe(true);
    expect(screen.getByTestId('work-job-switch-j2').props.value).toBe(false);
  });

  it('Review opens the chat; blocked opens the task; New job and the "All" rows reach the old screens', async () => {
    await render(<WorkScreen />);
    await waitFor(() => expect(screen.getByTestId(`work-approval-${AP}-review`)).toBeTruthy());
    await fireEvent.press(screen.getByTestId(`work-approval-${AP}-review`));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/session/[id]', params: { id: 's1' } });
    await fireEvent.press(screen.getByTestId('work-blocked-t_1'));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/kanban/[id]', params: { id: 't_1' } });
    await fireEvent.press(screen.getByTestId('work-new-job'));
    expect(mockPush).toHaveBeenLastCalledWith('/jobs/new');
    await fireEvent.press(screen.getByTestId('work-inbox'));
    expect(mockPush).toHaveBeenLastCalledWith('/inbox');
    await fireEvent.press(screen.getByTestId('work-jobs'));
    expect(mockPush).toHaveBeenLastCalledWith('/jobs');
    await waitFor(() => expect(screen.getByTestId('work-kanban')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('work-kanban'));
    expect(mockPush).toHaveBeenLastCalledWith('/kanban');
    await fireEvent.press(screen.getByTestId('work-run-run_2'));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/session/[id]', params: { id: 's2' } });
  });

  it('chips narrow the list to one source', async () => {
    await render(<WorkScreen />);
    await waitFor(() => expect(screen.getByTestId('work-board')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('work-chip-runs'));
    expect(sectionOrder()).toEqual(['running']);

    await fireEvent.press(screen.getByTestId('work-chip-jobs'));
    expect(sectionOrder()).toEqual(['upnext', 'later']);
    expect(within(screen.getByTestId('work-later')).getByText('Weekly review')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('work-chip-board'));
    expect(sectionOrder()).toEqual(['blocked', 'board']);

    await fireEvent.press(screen.getByTestId('work-chip-inbox'));
    expect(sectionOrder()).toEqual(['inbox']);
    // Under Inbox the approval is a full card that can be answered here (R4: after the fetched command).
    await waitFor(() => expect(screen.getByTestId(`inbox-approval-${evt(1)}-approve`).props.accessibilityState.disabled).toBe(false));
    expect(seen).toContain('GET /sessions/s1/runs/run_1/approval');

    await fireEvent.press(screen.getByTestId('work-chip-all'));
    expect(sectionOrder()[0]).toBe('needs');
  });

  it('job switch: optimistic pause that survives a refetch', async () => {
    await render(<WorkScreen />);
    await waitFor(() => expect(screen.getByTestId('work-job-switch-j1').props.value).toBe(true));
    await act(async () => {
      fireEvent(screen.getByTestId('work-job-switch-j1'), 'valueChange', false);
    });
    expect(screen.getByTestId('work-job-switch-j1').props.value).toBe(false);
    await waitFor(() => expect(seen).toContain('POST /jobs/j1/pause'));
    await waitFor(() => expect(screen.getByTestId('work-job-switch-j1').props.disabled).toBe(false));
    expect(screen.getByTestId('work-job-switch-j1').props.value).toBe(false);
    // Pull to refresh: the bridge's state, still off.
    const scroll = screen.getByTestId('work-scroll');
    await act(async () => {
      await scroll.props.refreshControl.props.onRefresh();
    });
    expect(seen.filter((s) => s === 'GET /jobs').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId('work-job-switch-j1').props.value).toBe(false);
    expect(screen.queryByTestId('work-snackbar')).toBeNull();
  });

  it('job switch: a failure rolls back and shows a snackbar', async () => {
    pauseStatus = 500;
    let release = () => {};
    gate = new Promise<void>((r) => (release = r));
    await render(<WorkScreen />);
    await waitFor(() => expect(screen.getByTestId('work-job-switch-j2').props.value).toBe(false));
    await act(async () => {
      fireEvent(screen.getByTestId('work-job-switch-j2'), 'valueChange', true);
    });
    expect(screen.getByTestId('work-job-switch-j2').props.value).toBe(true);
    expect(screen.queryByTestId('work-snackbar')).toBeNull();
    await act(async () => {
      gate = null;
      release();
    });
    await waitFor(() => expect(screen.getByTestId('work-snackbar')).toBeTruthy());
    expect(screen.getByText(/Couldn’t turn on “Nightly wiki sync”/)).toBeTruthy();
    expect(screen.getByTestId('work-job-switch-j2').props.value).toBe(false);
    expect(seen).toContain('POST /jobs/j2/resume');
  });

  it('Board: the four summary lanes with their counts; a tile opens the board on that lane', async () => {
    await render(<WorkScreen />);
    await waitFor(() => expect(screen.getByTestId('work-board')).toBeTruthy());
    const tiles = within(screen.getByTestId('work-board')).getAllByTestId(/^work-lane-/);
    expect(tiles.map((t) => t.props.testID)).toEqual(['work-lane-triage', 'work-lane-ready', 'work-lane-running', 'work-lane-blocked']);
    expect(within(screen.getByTestId('work-lane-ready')).getByText('3')).toBeTruthy();
    expect(within(screen.getByTestId('work-lane-triage')).getByText('2')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('work-lane-ready'));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/kanban', params: { lane: 'ready' } });
  });

  it('fallbacks: no /pulse → inbox approvals, /runs?active=1, Blocked lane; no kanban → no Board', async () => {
    pulseStatus = 404;
    await render(<WorkScreen />);
    await waitFor(() => expect(screen.getByTestId('work-old-bridge')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId(`work-approval-${AP}`)).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('work-run-run_7')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('work-blocked-t_9')).toBeTruthy());
    expect(screen.getByText('Inbox 2')).toBeTruthy(); // B5 unread from /notifications
    expect(screen.getByText('Runs 1')).toBeTruthy();
    expect(sectionOrder()[0]).toBe('needs');
  });

  it('no kanban on the box: Board chip and section are hidden', async () => {
    kanbanStatus = 503;
    await render(<WorkScreen />);
    await waitFor(() => expect(seen).toContain('GET /kanban/boards/default'));
    await waitFor(() => expect(screen.queryByTestId('work-chip-board')).toBeNull());
    expect(screen.queryByTestId('work-section-board')).toBeNull();
    expect(screen.getByTestId('work-chip-jobs')).toBeTruthy();
  });
  it('fallback approval rows show the command fetched for that approval', async () => {
    pulseStatus = 404;
    await render(<WorkScreen />);
    await waitFor(() => expect(within(screen.getByTestId(`work-approval-${AP}`)).getByText('systemctl restart frigate')).toBeTruthy());
    expect(seen).toContain('GET /sessions/s1/runs/run_1/approval');
  });

  it('board: an error keeps the section with Open board and a Retry', async () => {
    kanbanStatus = 500;
    await render(<WorkScreen />);
    await waitFor(() => expect(screen.getByTestId('work-board-error')).toBeTruthy());
    expect(screen.getByTestId('work-kanban')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('work-chip-board'));
    expect(screen.getByTestId('work-board-error')).toBeTruthy();
    kanbanStatus = 200;
    await fireEvent.press(screen.getByTestId('work-board-error-retry'));
    await waitFor(() => expect(screen.getByTestId('work-board')).toBeTruthy());
  });

  it('board: kanban turning out unavailable while on the Board chip falls back to All', async () => {
    await render(<WorkScreen />);
    await waitFor(() => expect(screen.getByTestId('work-board')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('work-chip-board'));
    kanbanStatus = 503;
    await act(async () => {
      await screen.getByTestId('work-scroll').props.refreshControl.props.onRefresh();
    });
    expect(screen.queryByTestId('work-chip-board')).toBeNull();
    expect(screen.getByTestId('work-chip-all').props.accessibilityState.selected).toBe(true);
    expect(sectionOrder()).toContain('upnext');
  });

  it('offline: no made-up counts, explicit offline lines, Open board and All notifications still there', async () => {
    mockApp.conn = 'unreachable';
    await render(<WorkScreen />);
    expect(screen.getByText('Runs')).toBeTruthy();
    expect(screen.queryByText(/^Runs \d/)).toBeNull();
    expect(screen.getByTestId('work-jobs-loading').props.children).toMatch(/when your box is reachable/);
    expect(screen.getByTestId('work-board-loading').props.children).toMatch(/when your box is reachable/);
    expect(screen.getByTestId('work-kanban')).toBeTruthy();
    expect(screen.getByTestId('work-inbox')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('work-chip-runs'));
    expect(screen.getByTestId('work-running-offline')).toBeTruthy();
  });

  it('jobs: a failed load says so with Retry (no endless "Loading"), Later hidden', async () => {
    jobsStatus = 500;
    pulseStatus = 404;
    await render(<WorkScreen />);
    await waitFor(() => expect(screen.getByTestId('work-jobs-error')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('work-chip-jobs'));
    expect(screen.queryByTestId('work-section-later')).toBeNull();
    jobsStatus = 200;
    await fireEvent.press(screen.getByTestId('work-jobs-error-retry'));
    await waitFor(() => expect(screen.getByTestId('work-upnext')).toBeTruthy());
    expect(screen.getByTestId('work-section-later')).toBeTruthy();
  });
});

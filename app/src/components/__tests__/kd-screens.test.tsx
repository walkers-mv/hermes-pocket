/**
 * Kanban dispatcher screens (docs/design/kanban-dispatcher.md §6, lane kd-app) against a
 * fake bridge. Response bodies are the real bridge phone-route captures in
 * lib/__tests__/fixtures/kd (README there names the bridge test each replays), with
 * times shifted to "now" (captured at kd-phase1 008b01a, detail `dispatch` block included).
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import KanbanTaskScreen from '../../app/kanban/[id]';
import DispatcherScreen from '../../app/kanban/dispatcher';
import KanbanBoardScreen from '../../app/kanban/index';
import KanbanTimelineScreen from '../../app/kanban/timeline';
import { overlayStore } from '../../lib/kanban';
import detailRunning from '../../lib/__tests__/fixtures/kd/detail_running.json';
import detailMergeGate from '../../lib/__tests__/fixtures/kd/detail_merge_gate.json';
import dispatchActive from '../../lib/__tests__/fixtures/kd/dispatch_active.json';
import dispatchIdle from '../../lib/__tests__/fixtures/kd/dispatch_idle.json';
import dispatchOff from '../../lib/__tests__/fixtures/kd/dispatch_off.json';
import laneRunning from '../../lib/__tests__/fixtures/kd/lane_running.json';
import runEvents from '../../lib/__tests__/fixtures/kd/run_events.json';
import stop200 from '../../lib/__tests__/fixtures/kd/stop_200.json';
import revoke404 from '../../lib/__tests__/fixtures/kd/revoke_404.json';

const mockPush = jest.fn();
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    router: { push: (...a: unknown[]) => mockPush(...a), back: jest.fn(), dismissTo: jest.fn() },
    Stack: { Screen: () => null },
    Redirect: () => null,
    useLocalSearchParams: () => mockParams,
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
  };
});
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
jest.mock('@/components/MainDrawer', () => ({ MainDrawer: () => null }));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
const mockRequest = jest.fn(async () => ({ data: [], has_more: false }));
const mockAppValue = { creds: { baseUrl: 'https://box', token: 'tok' }, client: { request: mockRequest }, conn: 'ok', reportError: jest.fn() };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockAppValue }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fetchMock: jest.Mock = require('expo/fetch').fetch;
type Call = { method: string; path: string; body: any };
type Reply = { status?: number; body?: unknown };
let calls: Call[] = [];
let handler: (c: Call) => Reply | undefined = () => undefined;

beforeEach(() => {
  calls = [];
  mockPush.mockClear();
  mockParams = {};
  overlayStore.reset();
  fetchMock.mockImplementation(async (url: string, init: { method: string; body?: string }) => {
    const c = { method: init.method, path: url.replace('https://box', ''), body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(c);
    const r = handler(c) ?? { status: 404, body: { error: { code: 'not_found', message: 'nope' } } };
    return new Response(r.status === 204 ? null : JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  });
});

// ---------------------------------------------------------------- fixtures (real captures, times moved to now)

const NOW = Date.now() / 1000;
const TID = detailRunning.id;
/** GET /kanban/dispatch with the leader seen `leaderAgo` s ago and the active lease alive `aliveAgo` s ago. */
function status(base: any, { leaderAgo = 30, aliveAgo = 120 }: { leaderAgo?: number | null; aliveAgo?: number } = {}) {
  const s = JSON.parse(JSON.stringify(base));
  s.leader.seen_at = leaderAgo === null ? null : NOW - leaderAgo;
  s.picker.seen_at = NOW - 20;
  if (s.active) s.active.last_alive_at = NOW - aliveAgo;
  return s;
}
const LEASE = { ...detailRunning.dispatch.lease, last_alive_at: NOW - 120, last_progress_at: NOW - 120 };
const MERGE_GATE = { ...detailMergeGate.dispatch.gate, asked_at: NOW - 60 };
const counts = (running: number) => ({
  board: { id: 'default', name: 'default' },
  default_lane: 'running',
  lanes: ['triage', 'todo', 'ready', 'running', 'blocked', 'done'].map((id) => ({ id, label: id, count: id === 'running' ? running : 0 })),
  blocked: { count: 0, needs_you: 0, alert: false },
});

function server(opts: { dispatch?: unknown; detail?: unknown; extra?: (c: Call) => Reply | undefined } = {}) {
  return (c: Call): Reply | undefined => {
    const x = opts.extra?.(c);
    if (x) return x;
    if (c.method === 'GET' && c.path === '/kanban/dispatch') return opts.dispatch ? { body: opts.dispatch } : undefined;
    if (c.method === 'GET' && c.path === '/kanban/boards/default') return { body: counts(1) };
    if (c.method === 'GET' && c.path.startsWith('/kanban/boards/default/lanes/running/tasks')) return { body: laneRunning };
    if (c.method === 'GET' && /^\/kanban\/boards\/default\/lanes\/\w+\/tasks/.test(c.path)) return { body: { lane: 'x', items: [], next: null } };
    if (c.method === 'GET' && c.path === `/kanban/tasks/${TID}`) return opts.detail ? { body: opts.detail } : undefined;
    return undefined;
  };
}

// ---------------------------------------------------------------- Running card + hints

describe('board', () => {
  it('Running card: claimed line from the live lease, heartbeat age, dispatcher hint while live', async () => {
    handler = server({ dispatch: status(dispatchActive) });
    await render(<KanbanBoardScreen />);
    const card = await screen.findByTestId(`task-card-${TID}`);
    expect(await within(card).findByTestId(`card-claimed-${TID}`)).toHaveTextContent('claimed by kd-leader · lane kd-abc123');
    expect(within(card).getByTestId(`card-heartbeat-${TID}`)).toHaveTextContent('heartbeat 2m ago');
    expect(within(card).getByText('Tests pass')).toBeTruthy(); // the leader's note, as the bridge sent it
    expect(screen.getByTestId('lane-hint')).toHaveTextContent('A worker has claimed these and is sending heartbeats.');
  });

  it('stale heartbeat (> 5 min): "no heartbeat for 12m" in the warn colour', async () => {
    handler = server({ dispatch: status(dispatchActive, { aliveAgo: 12 * 60 }) });
    await render(<KanbanBoardScreen />);
    const hb = await screen.findByTestId(`card-heartbeat-${TID}`);
    expect(hb).toHaveTextContent('no heartbeat for 12m');
    expect(StyleSheet.flatten(hb.props.style).color).toBe('#8A4B00'); // light theme noteWarn
  });

  it('a card with no live lease shows no claimed/heartbeat line (nothing invented)', async () => {
    handler = server({ dispatch: status(dispatchIdle) });
    await render(<KanbanBoardScreen />);
    const card = await screen.findByTestId(`task-card-${TID}`);
    await waitFor(() => expect(calls.some((c) => c.path === '/kanban/dispatch')).toBe(true));
    expect(within(card).queryByTestId(`card-claimed-${TID}`)).toBeNull();
    expect(within(card).queryByTestId(`card-heartbeat-${TID}`)).toBeNull();
  });

  it('hint when off: v1 copy + "Dispatcher is off"', async () => {
    handler = server({ dispatch: status(dispatchOff) });
    await render(<KanbanBoardScreen />);
    await waitFor(() => expect(screen.getByTestId('lane-hint')).toHaveTextContent('Being worked on. Dispatcher is off.'));
  });

  it('hint when enabled but the leader was last seen > 5 min ago: v1 copy + "leader offline"', async () => {
    handler = server({ dispatch: status(dispatchActive, { leaderAgo: 6 * 60 }) });
    await render(<KanbanBoardScreen />);
    await waitFor(() => expect(screen.getByTestId('lane-hint')).toHaveTextContent('Being worked on. Dispatcher leader offline.'));
  });

  it('hint with no dispatcher status (404, another profile): v1 copy only', async () => {
    handler = server({});
    await render(<KanbanBoardScreen />);
    await screen.findByTestId(`task-card-${TID}`);
    await waitFor(() => expect(calls.some((c) => c.path === '/kanban/dispatch')).toBe(true));
    expect(screen.getByTestId('lane-hint')).toHaveTextContent(/^Being worked on\.$/);
  });

  it('503 native_kanban_unavailable → the "Kanban unavailable" state', async () => {
    handler = (c) =>
      c.path === '/kanban/boards/default'
        ? { status: 503, body: { error: { code: 'native_kanban_unavailable', message: 'Kanban unavailable (Hermes’s board can’t be reached or changed shape)' } } }
        : undefined;
    await render(<KanbanBoardScreen />);
    const st = await screen.findByTestId('kanban-unavailable');
    expect(st).toHaveTextContent(/Kanban unavailable/);
    expect(screen.queryByTestId('lane-hint')).toBeNull();
  });

  it('board menu → Dispatcher status, with a one-line state', async () => {
    handler = server({ dispatch: status(dispatchOff) });
    await render(<KanbanBoardScreen />);
    await screen.findByTestId(`task-card-${TID}`);
    await fireEvent.press(screen.getByTestId('board-menu'));
    await waitFor(() => expect(screen.getByTestId('open-dispatcher')).toHaveTextContent(/Dispatch off/));
    await fireEvent.press(screen.getByTestId('open-dispatcher'));
    expect(mockPush).toHaveBeenCalledWith('/kanban/dispatcher');
  });
});

// ---------------------------------------------------------------- New task

describe('new task', () => {
  const created = (c: Call): Reply | undefined => (c.method === 'POST' && c.path === '/kanban/tasks' ? { status: 201, body: { ...detailRunning, lane: 'triage' } } : undefined);

  it('"Let the dispatcher do it" = assignee @kd + an allowlist workspace picked from chips', async () => {
    handler = server({ dispatch: status(dispatchIdle), extra: created });
    await render(<KanbanBoardScreen />);
    await screen.findByTestId(`task-card-${TID}`);
    await fireEvent.press(screen.getByTestId('new-task'));
    await fireEvent.changeText(screen.getByTestId('new-task-title'), 'FIXTURE: dispatched');
    expect(screen.queryByTestId('new-task-workspace-section')).toBeNull();
    await fireEvent(screen.getByTestId('new-task-kd'), 'valueChange', true);
    await fireEvent.press(await screen.findByTestId('workspace-kd-scratch'));
    expect(screen.queryByTestId('workspace-warning')).toBeNull();
    await fireEvent.press(screen.getByTestId('new-task-create'));
    await waitFor(() => expect(calls.find((c) => c.method === 'POST')).toBeTruthy());
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ title: 'FIXTURE: dispatched', lane: 'triage', assignee: '@kd', workspace: 'kd-scratch' });
  });

  it('free-text workspace is allowed but flagged; toggle off sends no assignee', async () => {
    handler = server({ dispatch: status(dispatchIdle), extra: created });
    await render(<KanbanBoardScreen />);
    await screen.findByTestId(`task-card-${TID}`);
    await fireEvent.press(screen.getByTestId('new-task'));
    await fireEvent.changeText(screen.getByTestId('new-task-title'), 'FIXTURE: elsewhere');
    await fireEvent(screen.getByTestId('new-task-kd'), 'valueChange', true);
    await fireEvent.changeText(screen.getByTestId('new-task-workspace'), '~/fixture-elsewhere');
    expect(screen.getByTestId('workspace-warning')).toHaveTextContent('Not on the allowlist, won’t be dispatched.');
    await fireEvent(screen.getByTestId('new-task-kd'), 'valueChange', false);
    await fireEvent.press(screen.getByTestId('new-task-create'));
    await waitFor(() => expect(calls.find((c) => c.method === 'POST')).toBeTruthy());
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ title: 'FIXTURE: elsewhere', lane: 'triage' });
  });

  it('400 assignee_is_profile shows its v2.2c copy', async () => {
    handler = server({
      dispatch: status(dispatchIdle),
      extra: (c) =>
        c.method === 'POST' && c.path === '/kanban/tasks'
          ? { status: 400, body: { error: { code: 'assignee_is_profile', message: 'That assignee is a Hermes profile' } } }
          : undefined,
    });
    await render(<KanbanBoardScreen />);
    await screen.findByTestId(`task-card-${TID}`);
    await fireEvent.press(screen.getByTestId('new-task'));
    await fireEvent.changeText(screen.getByTestId('new-task-title'), 'FIXTURE');
    await fireEvent.press(screen.getByTestId('new-task-create'));
    expect(await screen.findByText('That’s a Hermes profile: Hermes would run it with no approvals. Use @kd to dispatch.')).toBeTruthy();
  });
});

// ---------------------------------------------------------------- R5 non-admin device

describe('R5: a non-admin device', () => {
  const app = mockAppValue as typeof mockAppValue & { health?: unknown };
  beforeEach(() => {
    app.health = { admin: false };
  });
  afterEach(() => {
    delete app.health;
  });

  it('new task: no "Let the dispatcher do it" toggle', async () => {
    handler = server({ dispatch: status(dispatchIdle) });
    await render(<KanbanBoardScreen />);
    await screen.findByTestId(`task-card-${TID}`);
    await fireEvent.press(screen.getByTestId('new-task'));
    expect(screen.getByTestId('new-task-title')).toBeTruthy();
    expect(screen.queryByTestId('new-task-kd')).toBeNull();
  });

  it('a @kd task\'s gate: no Approve/Deny, no Ready chip, a line saying why', async () => {
    mockParams = { id: TID };
    handler = server({ dispatch: status(dispatchIdle), detail: { ...detailMergeGate, dispatch: { lease: detailMergeGate.dispatch.lease, gate: MERGE_GATE } } });
    await render(<KanbanTaskScreen />);
    expect(await screen.findByTestId('decide-admin-only')).toHaveTextContent('Only an admin device can answer this.');
    expect(screen.queryByTestId('approve')).toBeNull();
    expect(screen.queryByTestId('deny')).toBeNull();
    expect(screen.queryByTestId('move-ready')).toBeNull();
    expect(screen.getByTestId('move-todo')).toBeTruthy(); // other moves stay
  });
});

// ---------------------------------------------------------------- detail

describe('task detail', () => {
  beforeEach(() => {
    mockParams = { id: TID };
  });

  it('Lease (status, attempt N of failure_limit) + Branch meta; Timeline link for the native run; no Running chip', async () => {
    handler = server({ dispatch: status(dispatchActive), detail: { ...detailRunning, dispatch: { lease: LEASE, gate: null } } });
    await render(<KanbanTaskScreen />);
    expect(await screen.findByText('active, attempt 1 of 2')).toBeTruthy();
    expect(screen.getByText(`kd/${TID}`)).toBeTruthy();
    expect(screen.getByTestId('lease-live-line')).toHaveTextContent('claimed by kd-leader · lane kd-abc123 · heartbeat 2m ago');
    expect(screen.queryByTestId('move-running')).toBeNull();
    expect(screen.getByText('Run 1 · running')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('run-timeline-2'));
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/kanban/timeline', params: { id: TID, runId: '2', label: 'Run 1 · running' } });
  });

  it('without a dispatch block (an older bridge): no Lease/Branch rows, Stop still offered from the status active lease', async () => {
    handler = server({ dispatch: status(dispatchActive), detail: { ...detailRunning, dispatch: null } });
    await render(<KanbanTaskScreen />);
    await screen.findByText('FIXTURE: show me');
    expect(await screen.findByTestId('stop-lease')).toBeTruthy();
    expect(screen.queryByText('Lease')).toBeNull();
    expect(screen.queryByText('Branch')).toBeNull();
    expect(screen.getByTestId('lease-live-line')).toHaveTextContent('claimed by kd-leader · lane kd-abc123 · heartbeat 2m ago');
  });

  it('Stop: confirm first, then POST /stop; nothing sent on the first tap', async () => {
    handler = server({
      dispatch: status(dispatchActive),
      detail: { ...detailRunning, dispatch: { lease: LEASE, gate: null } },
      extra: (c) => (c.method === 'POST' && c.path === `/kanban/tasks/${TID}/stop` ? { body: stop200 } : undefined),
    });
    await render(<KanbanTaskScreen />);
    await fireEvent.press(await screen.findByTestId('stop-lease'));
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    await fireEvent.press(await screen.findByTestId('stop-confirm'));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual([`/kanban/tasks/${TID}/stop`]));
  });

  it('Stop is not offered without a live lease', async () => {
    handler = server({ dispatch: status(dispatchIdle), detail: { ...detailRunning, dispatch: { lease: { ...LEASE, status: 'gated' }, gate: null } } });
    await render(<KanbanTaskScreen />);
    expect(await screen.findByText('gated, attempt 1 of 2')).toBeTruthy();
    expect(screen.queryByTestId('stop-lease')).toBeNull();
  });

  it('Stop answered 409 no_live_lease → "Nothing is running this task."', async () => {
    handler = server({
      dispatch: status(dispatchActive),
      detail: { ...detailRunning, dispatch: { lease: LEASE, gate: null } },
      extra: (c) => (c.method === 'POST' && c.path.endsWith('/stop') ? { status: 409, body: { error: { code: 'no_live_lease', message: 'nothing is running this task' } } } : undefined),
    });
    await render(<KanbanTaskScreen />);
    await fireEvent.press(await screen.findByTestId('stop-lease'));
    await fireEvent.press(await screen.findByTestId('stop-confirm'));
    expect(await screen.findByTestId('task-notice')).toHaveTextContent('Nothing is running this task.');
  });

  it('Needs you, merge gate: chip, params, what happens next under Approve', async () => {
    handler = server({ dispatch: status(dispatchIdle), detail: { ...detailMergeGate, dispatch: { lease: detailMergeGate.dispatch.lease, gate: MERGE_GATE } } });
    await render(<KanbanTaskScreen />);
    expect(await screen.findByTestId('gate-chip')).toHaveTextContent('Merge to main');
    expect(screen.getByText(detailMergeGate.question.text)).toBeTruthy(); // the bridge-composed question, verbatim
    const params = screen.getByTestId('gate-params');
    for (const v of ['kd-scratch', `kd/${TID}`, '3', '1a2b3c4d5e']) expect(within(params).getByText(v)).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId('gate-next')).toHaveTextContent(
        'The leader will merge this exact commit (1a2b3c4). If the branch moves, it asks again. Deny sends it to Triage.',
      ),
    );
    expect(screen.getByTestId('approve')).toBeTruthy();
  });

  it('a blocked task with no gate keeps the v1 Needs you card (no chip, no next-step line)', async () => {
    handler = server({ dispatch: status(dispatchIdle), detail: { ...detailMergeGate, dispatch: null } });
    await render(<KanbanTaskScreen />);
    await screen.findByTestId('needs-you');
    expect(screen.queryByTestId('gate-chip')).toBeNull();
    expect(screen.queryByTestId('gate-next')).toBeNull();
  });

  it('move refused 409 dependency_open → its v2.2c copy', async () => {
    handler = server({
      dispatch: status(dispatchIdle),
      detail: { ...detailRunning, lane: 'todo', note: null, note_kind: null },
      extra: (c) => (c.method === 'POST' && c.path.endsWith('/move') ? { status: 409, body: { error: { code: 'dependency_open', message: 'x' } } } : undefined),
    });
    await render(<KanbanTaskScreen />);
    await fireEvent.press(await screen.findByTestId('move-ready'));
    expect(await screen.findByTestId('task-notice')).toHaveTextContent('Waiting on a task it depends on. Finish that first.');
  });
});

// ---------------------------------------------------------------- Timeline

describe('timeline', () => {
  it('lists the run events and heartbeat notes, labelled not-a-transcript', async () => {
    mockParams = { id: TID, runId: '2', label: 'Run 1 · running' };
    handler = (c) => (c.method === 'GET' && c.path === `/kanban/tasks/${TID}/runs/2/events` ? { body: runEvents } : undefined);
    await render(<KanbanTimelineScreen />);
    for (const t of ['Claimed', 'Claimed by kd-leader', 'Starting', 'Tests pass']) expect(await screen.findByText(t)).toBeTruthy();
    expect(screen.getByText(/Not a transcript/)).toBeTruthy();
  });
});

// ---------------------------------------------------------------- Dispatcher status

describe('dispatcher status', () => {
  it('switch, leader/picker seen, active task, claims today/cap, allowlist, credentials', async () => {
    let cur = status(dispatchActive);
    handler = (c) => {
      if (c.path !== '/kanban/dispatch') return undefined;
      if (c.method === 'PUT') cur = { ...status(dispatchOff), active: cur.active };
      return { body: cur };
    };
    await render(<DispatcherScreen />);
    expect(await screen.findByTestId('dispatcher-state')).toHaveTextContent('On');
    expect(screen.getByTestId('dispatcher-switch').props.value).toBe(true);
    expect(screen.getByTestId('claims-today')).toHaveTextContent(/1 of 6$/);
    expect(screen.getByTestId('dispatcher-active')).toHaveTextContent(new RegExp(`^Active task ${TID}`));
    expect(screen.getByTestId('dispatcher-active')).toHaveTextContent(/claimed by kd-leader · lane kd-abc123 · heartbeat 2m ago/);
    expect(screen.getByTestId('allow-kd-scratch')).toHaveTextContent('kd-scratchmerges after you approve');
    expect(screen.getByTestId('allowlist-sha')).toHaveTextContent(`sha ${dispatchActive.allowlist.sha.slice(0, 12)}`);
    expect(screen.getByTestId('cred-1')).toHaveTextContent(/^hermes-picker.*picker · used/);
    expect(screen.getByTestId('cred-2')).toHaveTextContent(/^kd-leader.*leader · used.*Revoke$/);
    expect(screen.getByTestId('leader-seen')).toBeTruthy();
    await fireEvent(screen.getByTestId('dispatcher-switch'), 'valueChange', false);
    await waitFor(() => expect(calls.find((c) => c.method === 'PUT')).toMatchObject({ path: '/kanban/dispatch', body: { enabled: false } }));
    await waitFor(() => expect(screen.getByTestId('dispatcher-state')).toHaveTextContent('Dispatch off'));
  });

  it('Revoke asks first; only the confirm sends it; a 404 shows its copy', async () => {
    handler = (c) => {
      if (c.method === 'GET' && c.path === '/kanban/dispatch') return { body: status(dispatchIdle) };
      if (c.method === 'POST' && c.path === '/kanban/dispatch/credentials/2/revoke') return revoke404;
      return undefined;
    };
    await render(<DispatcherScreen />);
    await fireEvent.press(await screen.findByTestId('revoke-2'));
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    expect(screen.getByText('Revoke kd-leader?')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('revoke-confirm'));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual(['/kanban/dispatch/credentials/2/revoke']));
    expect(await screen.findByTestId('dispatcher-notice')).toHaveTextContent('That credential is already revoked.');
  });

  it('a revoked credential has no Revoke button', async () => {
    const s = status(dispatchIdle);
    s.credentials[0].revoked_at = NOW - 60;
    handler = (c) => (c.path === '/kanban/dispatch' ? { body: s } : undefined);
    await render(<DispatcherScreen />);
    expect(await screen.findByTestId('cred-1')).toHaveTextContent(/revoked/);
    expect(screen.queryByTestId('revoke-1')).toBeNull();
    expect(screen.getByTestId('revoke-2')).toBeTruthy();
  });

  it('allowlist parse error and every off reason are shown', async () => {
    const s = status(dispatchOff);
    s.allowlist = { sha: 'ab12cd34ef56aa', error: 'FIXTURE parse error at line 3', repos: [] };
    s.reasons = ['switched_off', 'allowlist_invalid'];
    handler = (c) => (c.path === '/kanban/dispatch' ? { body: s } : undefined);
    await render(<DispatcherScreen />);
    expect(await screen.findByTestId('allowlist-error')).toHaveTextContent('FIXTURE parse error at line 3');
    expect(screen.getByTestId('dispatcher-reasons')).toHaveTextContent(/Dispatch off/);
    expect(screen.getByTestId('dispatcher-reasons')).toHaveTextContent(/Allowlist has an error/);
  });

  it('another profile (404) → "default profile only"', async () => {
    handler = (c) => (c.path === '/kanban/dispatch' ? { status: 404, body: { detail: { code: 'not_found', message: 'dispatch is only on the default profile' } } } : undefined);
    await render(<DispatcherScreen />);
    expect(await screen.findByTestId('dispatcher-not-here')).toBeTruthy();
  });

});

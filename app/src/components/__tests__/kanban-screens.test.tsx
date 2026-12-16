/**
 * Kanban board + task detail against a fake bridge (expo/fetch mocked, routed
 * by path) speaking docs/design/kanban-api.md. All task data below is TEST
 * FIXTURE data; nothing like it ships in app code.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import KanbanTaskScreen from '../../app/kanban/[id]';
import KanbanBoardScreen from '../../app/kanban/index';
import { decisionPatch, overlayStore, parseTask } from '../../lib/kanban';
import { THEMES } from '../theme';

const mockPush = jest.fn();
const mockBack = jest.fn();
let mockCanGoBack = true;
const mockReplace = jest.fn();
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    router: { push: (...a: unknown[]) => mockPush(...a), back: () => mockBack(), dismissTo: jest.fn(), canGoBack: () => mockCanGoBack, replace: (...a: unknown[]) => mockReplace(...a) },
    Stack: { Screen: () => null },
    Redirect: () => null,
    useLocalSearchParams: () => mockParams,
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
  };
});
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

// The chat client is only used for the Notifications unread count (same source as the chat list).
let mockUnread = 0;
const mockRequest = jest.fn(async (path: string) => {
  if (path.startsWith('/notifications?')) return { data: Array.from({ length: 4 }, (_, i) => ({ read_at: i < mockUnread ? null : 5 })), has_more: false };
  throw new Error('unexpected');
});
const mockAppValue = { creds: { baseUrl: 'https://box', token: 'tok' }, client: { request: mockRequest }, conn: 'ok', reportError: jest.fn() };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockAppValue }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fetchMock: jest.Mock = require('expo/fetch').fetch;
type Call = { method: string; path: string; body: any };
let calls: Call[] = [];
type Reply = { status?: number; body?: unknown } | Promise<{ status?: number; body?: unknown }>;
let handler: (c: Call) => Reply | undefined = () => undefined;

beforeEach(() => {
  calls = [];
  mockPush.mockClear();
  mockBack.mockClear();
  mockParams = {};
  mockUnread = 0;
  mockRequest.mockClear();
  overlayStore.reset();
  fetchMock.mockImplementation(async (url: string, init: { method: string; body?: string }) => {
    const c = { method: init.method, path: url.replace('https://box', ''), body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(c);
    const r = (await handler(c)) ?? { status: 404, body: { error: { code: 'task_not_found', message: 'nope' } } };
    return new Response(r.status === 204 ? null : JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  });
});

// ------------------------------------------------------------- fixtures

const T0 = Date.now() / 1000;
const task = (over: Record<string, unknown> = {}) => ({
  id: 'k_fixture01',
  board: 'default',
  lane: 'running',
  title: 'Fixture task one',
  note: null,
  note_kind: null,
  assignee: null,
  workspace: null,
  created_at: T0 - 7200,
  updated_at: T0 - 600,
  moved_at: T0 - 600,
  blocked_at: null,
  needs_you: false,
  ...over,
});
const detail = (over: Record<string, unknown> = {}) => ({
  ...task(over),
  question: null,
  links: [],
  runs: [],
  comments: [],
  comments_truncated: false,
  ...over,
});
const counts = (c: Partial<Record<string, number>>) => ({
  board: { id: 'default', name: 'default' },
  default_lane: 'running',
  lanes: ['triage', 'todo', 'ready', 'running', 'blocked', 'done'].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1), count: c[id] ?? 0 })),
  blocked: { count: c.blocked ?? 0, needs_you: c.blocked ?? 0, alert: (c.blocked ?? 0) > 0 },
});
const lanePath = (lane: string) => new RegExp(`^/kanban/boards/default/lanes/${lane}/tasks\\?limit=\\d+$`);

/** A small in-memory board: lanes → tasks, used by both screens. */
function boardServer(lanes: Record<string, ReturnType<typeof task>[]>) {
  return (c: Call): Reply | undefined => {
    if (c.method === 'GET' && c.path === '/kanban/boards/default') {
      return { body: counts(Object.fromEntries(Object.entries(lanes).map(([k, v]) => [k, v.length]))) };
    }
    const m = /^\/kanban\/boards\/default\/lanes\/(\w+)\/tasks\?/.exec(c.path);
    if (c.method === 'GET' && m) return { body: { lane: m[1], items: lanes[m[1]] ?? [], next: null } };
    if (c.method === 'GET' && c.path === '/kanban/boards') return { body: { boards: [{ id: 'default', name: 'default' }] } };
    return undefined;
  };
}

// ---------------------------------------------------------------- board

describe('board', () => {
  it('renders the six lane tabs with server counts, Running selected by default, its hint and newest-first cards', async () => {
    handler = boardServer({
      running: [task({ id: 'k_new', title: 'Newer fixture', moved_at: T0 - 60 }), task({ id: 'k_old', title: 'Older fixture', moved_at: T0 - 3600 })],
      done: [task({ id: 'k_d1', lane: 'done' }), task({ id: 'k_d2', lane: 'done' })],
    });
    await render(<KanbanBoardScreen />);
    await screen.findByText('Newer fixture');
    const tabs = within(screen.getByTestId('lane-tabs')).getAllByRole('tab');
    expect(tabs.map((t) => t.props.accessibilityLabel)).toEqual(['Triage, 0', 'Todo, 0', 'Ready, 0', 'Running, 2', 'Blocked, 0', 'Done, 2']);
    expect(screen.getByTestId('lane-tab-running').props.accessibilityState).toEqual({ selected: true });
    expect(screen.getByText('Being worked on.')).toBeTruthy();
    const titles = screen.getAllByTestId(/^task-card-/).map((c) => c.props.testID);
    expect(titles).toEqual(['task-card-k_new', 'task-card-k_old']);
    expect(calls.some((c) => lanePath('running').test(c.path))).toBe(true);
    // A card shows only what the API returned: no note, "unassigned" pill, age from moved_at.
    const card = screen.getByTestId('task-card-k_new');
    expect(within(card).getByText('unassigned')).toBeTruthy();
    expect(within(card).getByText('1m')).toBeTruthy();
  });

  it('?lane=<id> (Work tab tiles) opens that lane instead of the default', async () => {
    mockParams = { lane: 'blocked' };
    handler = boardServer({ running: [task()], blocked: [task({ id: 'k_b', lane: 'blocked', title: 'Blocked fixture' })] });
    await render(<KanbanBoardScreen />);
    await screen.findByText('Blocked fixture');
    expect(screen.getByTestId('lane-tab-blocked').props.accessibilityState).toEqual({ selected: true });
    expect(calls.some((c) => lanePath('running').test(c.path))).toBe(false);
  });

  it.each([['bogus'], ['']])('an unknown lane param (%p) falls back to the default lane', async (lane) => {
    mockParams = { lane };
    handler = boardServer({ running: [task()] });
    await render(<KanbanBoardScreen />);
    await screen.findByText('Fixture task one');
    expect(screen.getByTestId('lane-tab-running').props.accessibilityState).toEqual({ selected: true });
  });

  it('switching lanes fetches that lane and shows its cards', async () => {
    handler = boardServer({ running: [task()], todo: [task({ id: 'k_todo', lane: 'todo', title: 'Todo fixture', assignee: '@ops', note: 'fixture note', note_kind: 'warn' })] });
    await render(<KanbanBoardScreen />);
    await screen.findByText('Fixture task one');
    await fireEvent.press(screen.getByTestId('lane-tab-todo'));
    await screen.findByText('Todo fixture');
    expect(screen.queryByText('Fixture task one')).toBeNull();
    expect(screen.getByTestId('lane-tab-todo').props.accessibilityState).toEqual({ selected: true });
    expect(screen.getByText('Planned, waiting on something first.')).toBeTruthy();
    expect(screen.getByText('@ops')).toBeTruthy();
    expect(screen.getByText('fixture note')).toBeTruthy();
    expect(calls.some((c) => lanePath('todo').test(c.path))).toBe(true);
  });

  it('the Blocked tab shows the alert dot when it has cards, and hides it while selected', async () => {
    handler = boardServer({ running: [task()], blocked: [task({ id: 'k_b', lane: 'blocked', title: 'Blocked fixture', needs_you: true })] });
    await render(<KanbanBoardScreen />);
    await screen.findByText('Fixture task one');
    const dot = screen.getByTestId('blocked-alert-dot');
    expect(screen.getByTestId('lane-tab-blocked')).toContainElement(dot);
    expect(screen.getAllByTestId('blocked-alert-dot')).toHaveLength(1);
    await fireEvent.press(screen.getByTestId('lane-tab-blocked'));
    await screen.findByText('Blocked fixture');
    expect(screen.queryByTestId('blocked-alert-dot')).toBeNull();
  });

  it('no alert dot when Blocked is empty', async () => {
    handler = boardServer({ running: [task()] });
    await render(<KanbanBoardScreen />);
    await screen.findByText('Fixture task one');
    expect(screen.queryByTestId('blocked-alert-dot')).toBeNull();
  });

  it('an empty lane says so honestly', async () => {
    handler = boardServer({ running: [] });
    await render(<KanbanBoardScreen />);
    expect(await screen.findByText('No tasks in Running')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('lane-tab-ready'));
    expect(await screen.findByText('No tasks in Ready')).toBeTruthy();
    expect(screen.queryAllByTestId(/^task-card-/)).toHaveLength(0);
  });

  it('a fresh bridge (nothing seeded) shows zero counts and no cards', async () => {
    handler = boardServer({});
    await render(<KanbanBoardScreen />);
    await screen.findByText('No tasks in Running');
    expect(within(screen.getByTestId('lane-tabs')).getAllByRole('tab').map((t) => t.props.accessibilityLabel)).toEqual(
      ['Triage', 'Todo', 'Ready', 'Running', 'Blocked', 'Done'].map((l) => `${l}, 0`),
    );
  });

  it('no drawer: the header has Back, which goes back (or to the Work tab on a cold deep link)', async () => {
    handler = boardServer({ running: [] });
    await render(<KanbanBoardScreen />);
    await screen.findByText('No tasks in Running');
    expect(screen.queryByTestId('kanban-menu')).toBeNull();
    expect(screen.queryByTestId('drawer-modal')).toBeNull();
    mockCanGoBack = true;
    await fireEvent.press(screen.getByTestId('kanban-back'));
    expect(mockBack).toHaveBeenCalled();
    mockCanGoBack = false;
    await fireEvent.press(screen.getByTestId('kanban-back'));
    expect(mockReplace).toHaveBeenCalledWith('/work');
  });

  it('a card tap opens the task detail', async () => {
    handler = boardServer({ running: [task({ id: 'k_tap' })] });
    await render(<KanbanBoardScreen />);
    await fireEvent.press(await screen.findByTestId('task-card-k_tap'));
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/kanban/[id]', params: { id: 'k_tap' } });
  });

  it('the board switcher shows the one board the bridge has', async () => {
    handler = boardServer({ running: [] });
    await render(<KanbanBoardScreen />);
    await screen.findByText('No tasks in Running');
    expect(screen.getByTestId('board-switcher')).toHaveTextContent('default');
    await fireEvent.press(screen.getByTestId('board-switcher'));
    await waitFor(() => expect(calls.some((c) => c.path === '/kanban/boards')).toBe(true));
    expect(screen.getByText('Current')).toBeTruthy();
  });

  it('pages with Load more using the next cursor', async () => {
    const base = boardServer({});
    handler = (c) => {
      if (c.path.includes('/lanes/running/tasks') && c.path.includes('before=')) return { body: { lane: 'running', items: [task({ id: 'k_p2', title: 'Page two', moved_at: T0 - 9999 })], next: null } };
      if (c.path.includes('/lanes/running/tasks')) return { body: { lane: 'running', items: [task({ id: 'k_p1', title: 'Page one' })], next: '123.0:k_p1' } };
      return base(c);
    };
    await render(<KanbanBoardScreen />);
    await screen.findByText('Page one');
    await fireEvent.press(screen.getByTestId('load-more'));
    await screen.findByText('Page two');
    expect(calls.some((c) => c.path.endsWith('before=123.0%3Ak_p1'))).toBe(true);
    expect(screen.queryByTestId('load-more')).toBeNull();
  });

  it('New task creates in Triage and switches there', async () => {
    const lanes: Record<string, ReturnType<typeof task>[]> = { running: [] };
    const base = boardServer(lanes);
    handler = (c) => {
      if (c.method === 'POST' && c.path === '/kanban/tasks') {
        const t = task({ id: 'k_created', lane: 'triage', title: c.body.title });
        lanes.triage = [t];
        return { status: 201, body: detail(t) };
      }
      return base(c);
    };
    await render(<KanbanBoardScreen />);
    await screen.findByText('No tasks in Running');
    await fireEvent.press(screen.getByTestId('new-task'));
    await fireEvent.changeText(screen.getByTestId('new-task-title'), '  Fixture created  ');
    await fireEvent.press(screen.getByTestId('new-task-create'));
    await screen.findByTestId('task-card-k_created');
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ title: 'Fixture created', lane: 'triage' });
    expect(screen.getByTestId('lane-tab-triage').props.accessibilityState).toEqual({ selected: true });
  });

  it('render note (dark): active tab and alert dot use the kanban tokens', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    jest.spyOn(require('react-native'), 'useColorScheme').mockReturnValue('dark');
    handler = boardServer({ running: [task()], blocked: [task({ id: 'k_b', lane: 'blocked' })] });
    await render(<KanbanBoardScreen />);
    await screen.findByText('Fixture task one');
    expect(StyleSheet.flatten(screen.getByTestId('lane-tab-running').props.style)).toMatchObject({ height: 44, borderRadius: 22, backgroundColor: THEMES.dark.kanban.tabActive });
    expect(StyleSheet.flatten(screen.getByTestId('lane-tab-todo').props.style)).toMatchObject({ backgroundColor: THEMES.dark.kanban.tab });
    expect(StyleSheet.flatten(screen.getByTestId('blocked-alert-dot').props.style)).toMatchObject({ width: 8, height: 8, backgroundColor: THEMES.dark.kanban.alert });
    jest.restoreAllMocks();
  });
});

// --------------------------------------------------------------- detail

const blocked = () =>
  detail({
    id: 'k_blk',
    lane: 'blocked',
    title: 'Blocked fixture',
    assignee: '@ops',
    workspace: '~/fixture',
    blocked_at: T0 - 300,
    needs_you: true,
    question: { text: 'Fixture question?', asked_at: T0 - 300 },
  });

/** One task on a fake server; `apply` mutates it for the write routes. */
function taskServer(initial: Record<string, unknown>, writes: Record<string, (c: Call, cur: any) => Reply> = {}) {
  let cur: any = initial;
  return {
    get current() {
      return cur;
    },
    handler: (c: Call): Reply | undefined => {
      if (c.method === 'GET' && c.path === `/kanban/tasks/${cur.id}`) return { body: cur };
      for (const [suffix, fn] of Object.entries(writes)) {
        if (c.method === 'POST' && c.path === `/kanban/tasks/${cur.id}${suffix}`) {
          const take = (r: { status?: number; body?: unknown }) => {
            if (r.body && (r.status ?? 200) < 300 && (r.body as any).lane) cur = r.body;
            return r;
          };
          const r = fn(c, cur);
          return r instanceof Promise ? r.then(take) : take(r);
        }
      }
      return undefined;
    },
    set(next: any) {
      cur = next;
    },
  };
}

describe('task detail', () => {
  it('shows title, Needs you, meta (Blocked cell only when blocked), and honest empty links/runs/comments', async () => {
    const s = taskServer(blocked());
    handler = s.handler;
    mockParams = { id: 'k_blk' };
    await render(<KanbanTaskScreen />);
    await screen.findByText('Blocked fixture');
    expect(screen.getByTestId('status-pill')).toHaveTextContent('Blocked');
    expect(screen.getByText('default board')).toBeTruthy();
    expect(within(screen.getByTestId('needs-you')).getByText('Fixture question?')).toBeTruthy();
    expect(screen.getByText('Assignee')).toBeTruthy();
    expect(screen.getByText('~/fixture')).toBeTruthy();
    // The status pill and the Blocked meta cell (no "Move to Blocked" chip: it's the current lane).
    expect(screen.getAllByText('Blocked')).toHaveLength(2);
    expect(screen.queryByTestId('move-blocked')).toBeNull();
    expect(screen.getByText('No linked tasks.')).toBeTruthy();
    expect(screen.getByText('No runs yet.')).toBeTruthy();
    expect(screen.getByText('No comments yet.')).toBeTruthy();
  });

  it('no Needs you card and no Blocked/Workspace cells when the API has none', async () => {
    handler = taskServer(detail({ id: 'k_plain' })).handler;
    mockParams = { id: 'k_plain' };
    await render(<KanbanTaskScreen />);
    await screen.findByText('Fixture task one');
    expect(screen.queryByTestId('needs-you')).toBeNull();
    expect(screen.queryByText('Workspace')).toBeNull();
    expect(screen.getByText('Unassigned')).toBeTruthy();
    // "Blocked" appears only as the move chip, never as a meta cell.
    expect(screen.getAllByText('Blocked')).toHaveLength(1);
    expect(screen.getByTestId('move-blocked')).toBeTruthy();
  });

  it('Approve moves the task out of Blocked at once, then reconciles to the server (Ready)', async () => {
    let release!: () => void;
    const s = taskServer(blocked(), {
      '/approve': (_c, cur) =>
        new Promise((resolve) => {
          release = () =>
            resolve({ body: { ...cur, lane: 'ready', question: null, needs_you: false, blocked_at: null, comments: [{ id: 1, author: 'alice', author_kind: 'user', kind: 'decision', body: 'Approved', created_at: T0 }] } });
        }),
    });
    handler = s.handler;
    mockParams = { id: 'k_blk' };
    await render(<KanbanTaskScreen />);
    await screen.findByTestId('needs-you');
    await fireEvent.press(screen.getByTestId('approve'));
    // Optimistic: before the bridge answers.
    expect(screen.queryByTestId('needs-you')).toBeNull();
    expect(screen.getByTestId('status-pill')).toHaveTextContent('Ready');
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({ path: '/kanban/tasks/k_blk/approve', body: {} });
    await act(async () => release());
    await screen.findByText('Approved');
    expect(screen.getByTestId('status-pill')).toHaveTextContent('Ready');
  });

  it('Deny moves the task out of Blocked to Triage', async () => {
    const s = taskServer(blocked(), { '/deny': (_c, cur) => ({ body: { ...cur, lane: 'triage', question: null, needs_you: false, blocked_at: null } }) });
    handler = s.handler;
    mockParams = { id: 'k_blk' };
    await render(<KanbanTaskScreen />);
    await screen.findByTestId('needs-you');
    await fireEvent.press(screen.getByTestId('deny'));
    expect(screen.getByTestId('status-pill')).toHaveTextContent('Triage');
    expect(screen.queryByTestId('needs-you')).toBeNull();
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET').length).toBeGreaterThanOrEqual(2));
    expect(screen.getByTestId('status-pill')).toHaveTextContent('Triage');
  });

  it('a stale approve (409 no_pending_question) says so and shows the server state', async () => {
    const s = taskServer(blocked(), {
      '/approve': () => {
        s.set(detail({ id: 'k_blk', lane: 'ready' }));
        return { status: 409, body: { error: { code: 'no_pending_question', message: 'No pending question' } } };
      },
    });
    handler = s.handler;
    mockParams = { id: 'k_blk' };
    await render(<KanbanTaskScreen />);
    await screen.findByTestId('needs-you');
    await fireEvent.press(screen.getByTestId('approve'));
    expect(await screen.findByTestId('task-notice')).toHaveTextContent(/Already answered/);
    await waitFor(() => expect(screen.getByTestId('status-pill')).toHaveTextContent('Ready'));
  });

  it('a failed approve rolls back to Blocked', async () => {
    const s = taskServer(blocked(), { '/approve': () => ({ status: 502, body: { error: { code: 'upstream_unreachable', message: 'Hermes is down' } } }) });
    handler = s.handler;
    mockParams = { id: 'k_blk' };
    await render(<KanbanTaskScreen />);
    await screen.findByTestId('needs-you');
    await fireEvent.press(screen.getByTestId('approve'));
    expect(await screen.findByTestId('task-notice')).toHaveTextContent('Hermes is down');
    expect(screen.getByTestId('needs-you')).toBeTruthy();
    expect(screen.getByTestId('status-pill')).toHaveTextContent('Blocked');
  });

  it('an in-flight approve already moves the card out of Blocked on the board (counts, dot, lane)', async () => {
    const lanes = { running: [] as ReturnType<typeof task>[], blocked: [task({ id: 'k_blk', lane: 'blocked', title: 'Blocked fixture', needs_you: true })] };
    handler = boardServer(lanes);
    // What the detail screen's Approve does, with the bridge not having answered yet.
    let release!: () => void;
    const t = parseTask(lanes.blocked[0])!;
    const inflight = overlayStore.mutate(t, { patch: decisionPatch('approve') }, () => new Promise<void>((r) => (release = r)));
    await render(<KanbanBoardScreen />);
    await screen.findByText('No tasks in Running');
    // Server still says 1 blocked; the optimistic overlay already moved it to Ready.
    expect(screen.getByTestId('lane-tab-blocked').props.accessibilityLabel).toBe('Blocked, 0');
    expect(screen.getByTestId('lane-tab-ready').props.accessibilityLabel).toBe('Ready, 1');
    expect(screen.queryByTestId('blocked-alert-dot')).toBeNull();
    await fireEvent.press(screen.getByTestId('lane-tab-blocked'));
    expect(await screen.findByText('No tasks in Blocked')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('lane-tab-ready'));
    expect(await screen.findByTestId('task-card-k_blk')).toBeTruthy();
    await act(async () => {
      release();
      await inflight;
    });
  });

  it('after approve the board shows the server truth: the card is in Ready, Blocked is empty', async () => {
    const lanes: Record<string, ReturnType<typeof task>[]> = { blocked: [task({ id: 'k_blk', lane: 'blocked', title: 'Blocked fixture', needs_you: true })] };
    const s = taskServer(blocked(), {
      '/approve': (_c, cur) => {
        lanes.ready = [{ ...lanes.blocked[0], lane: 'ready', needs_you: false }];
        lanes.blocked = [];
        return { body: { ...cur, lane: 'ready', question: null, needs_you: false, blocked_at: null } };
      },
    });
    const board = boardServer(lanes);
    handler = (c) => s.handler(c) ?? board(c);
    mockParams = { id: 'k_blk' };
    const view = await render(<KanbanTaskScreen />);
    await screen.findByTestId('needs-you');
    await fireEvent.press(screen.getByTestId('approve'));
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET' && c.path === '/kanban/tasks/k_blk').length).toBe(2));
    await view.unmount();
    await render(<KanbanBoardScreen />);
    await screen.findByText('No tasks in Running');
    expect(screen.getByTestId('lane-tab-blocked').props.accessibilityLabel).toBe('Blocked, 0');
    expect(screen.getByTestId('lane-tab-ready').props.accessibilityLabel).toBe('Ready, 1');
    await fireEvent.press(screen.getByTestId('lane-tab-blocked'));
    expect(await screen.findByText('No tasks in Blocked')).toBeTruthy();
  });

  it('a comment posts, shows at once as pending, then as the server returned it', async () => {
    const s = taskServer(detail({ id: 'k_c' }));
    handler = (c) => {
      if (c.method === 'POST' && c.path === '/kanban/tasks/k_c/comments') {
        const row = { id: 41, author: 'alice', author_kind: 'user', kind: 'comment', body: c.body.body, created_at: T0 };
        s.set({ ...s.current, comments: [row] });
        return { status: 201, body: row };
      }
      return s.handler(c);
    };
    mockParams = { id: 'k_c' };
    await render(<KanbanTaskScreen />);
    await screen.findByText('No comments yet.');
    expect(screen.getByTestId('comment-send').props.accessibilityState).toMatchObject({ disabled: true });
    expect(screen.getByTestId('comment-input').props.placeholder).toBe('Add a comment');
    expect(screen.getByLabelText('Add a comment')).toBe(screen.getByTestId('comment-input'));
    await fireEvent.changeText(screen.getByTestId('comment-input'), 'Fixture comment');
    await fireEvent.press(screen.getByTestId('comment-send'));
    expect(screen.getByText('Fixture comment')).toBeTruthy();
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({ path: '/kanban/tasks/k_c/comments', body: { body: 'Fixture comment' } });
    await waitFor(() => expect(screen.getByTestId('comment-41')).toBeTruthy());
    expect(within(screen.getByTestId('comment-41')).getByText(/^alice · /)).toBeTruthy();
    expect(screen.getAllByText('Fixture comment')).toHaveLength(1);
    expect(screen.getByTestId('comment-input').props.value).toBe('');
  });

  it('runs: "Log" only when a session is attached, opening the existing run-log viewer', async () => {
    handler = taskServer(
      detail({
        id: 'k_r',
        runs: [
          { id: 7, label: 'Fixture run with log', created_at: T0 - 120, started_at: T0 - 130, log: { session_id: 'sess_fixture' } },
          { id: 6, label: 'Fixture run without log', created_at: T0 - 9000, started_at: null, log: null },
        ],
        links: [
          { type: 'depends_on', task: { id: 'k_dep', title: 'Dependency fixture', lane: 'done' } },
          { type: 'blocks', task: { id: 'k_blks', title: 'Blocked-by-me fixture', lane: 'todo' } },
        ],
      }),
    ).handler;
    mockParams = { id: 'k_r' };
    await render(<KanbanTaskScreen />);
    await screen.findByText('Fixture run with log');
    expect(screen.getByTestId('run-log-7')).toBeTruthy();
    expect(screen.queryByTestId('run-log-6')).toBeNull();
    await fireEvent.press(screen.getByTestId('run-log-7'));
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/jobs/[id]/runs/[sid]', params: { id: 'k_r', sid: 'sess_fixture', title: 'Fixture run with log' } });
    expect(within(screen.getByTestId('link-k_dep')).getByText('Depends on')).toBeTruthy();
    expect(within(screen.getByTestId('link-k_dep')).getByText('Done')).toBeTruthy();
    expect(within(screen.getByTestId('link-k_blks')).getByText('Blocks')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('link-k_blks'));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/kanban/[id]', params: { id: 'k_blks' } });
  });

  it('Move to: other lanes as chips; Blocked asks an optional question', async () => {
    const s = taskServer(detail({ id: 'k_m' }), {
      '/move': (c, cur) => ({ body: { ...cur, lane: c.body.lane, needs_you: !!c.body.question, question: c.body.question ? { text: c.body.question, asked_at: T0 } : null } }),
    });
    handler = s.handler;
    mockParams = { id: 'k_m' };
    await render(<KanbanTaskScreen />);
    await screen.findByText('Fixture task one');
    expect(screen.queryByTestId('move-running')).toBeNull(); // current lane (and dispatcher-only)
    await fireEvent.press(screen.getByTestId('move-done'));
    expect(screen.getByTestId('status-pill')).toHaveTextContent('Done');
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({ path: '/kanban/tasks/k_m/move', body: { lane: 'done' } });
    // Done is now the current lane; Running is never offered (only the dispatcher moves a card there, v2.7 P3).
    await waitFor(() => expect(screen.queryByTestId('move-done')).toBeNull());
    expect(screen.getByTestId('move-triage')).toBeTruthy();
    expect(screen.queryByTestId('move-running')).toBeNull();
    await fireEvent.press(screen.getByTestId('move-blocked'));
    await fireEvent.changeText(screen.getByTestId('block-question'), 'Fixture ask?');
    await fireEvent.press(screen.getByTestId('block-confirm'));
    expect(screen.getByTestId('status-pill')).toHaveTextContent('Blocked');
    expect(calls.filter((c) => c.method === 'POST')[1]).toMatchObject({ body: { lane: 'blocked', question: 'Fixture ask?' } });
    await screen.findByTestId('needs-you');
  });

  it('a late answer from an older poll never replaces a newer one (out-of-order polls)', async () => {
    // GET #2 (the reload after approve) is held until after GET #3 (the reload after the move) has answered.
    let cur: any = blocked();
    let gets = 0;
    let releaseOld!: () => void;
    handler = (c) => {
      if (c.method === 'GET' && c.path === '/kanban/tasks/k_blk') {
        gets++;
        const snapshot = { body: cur };
        if (gets === 2) return new Promise((r) => (releaseOld = () => r(snapshot)));
        return snapshot;
      }
      if (c.method === 'POST' && c.path === '/kanban/tasks/k_blk/approve') {
        cur = { ...cur, lane: 'ready', question: null, needs_you: false, blocked_at: null };
        return { body: cur };
      }
      if (c.method === 'POST' && c.path === '/kanban/tasks/k_blk/move') {
        cur = { ...cur, lane: c.body.lane };
        return { body: cur };
      }
      return undefined;
    };
    mockParams = { id: 'k_blk' };
    await render(<KanbanTaskScreen />);
    await screen.findByTestId('needs-you');
    await fireEvent.press(screen.getByTestId('approve'));
    await waitFor(() => expect(gets).toBe(2)); // the post-approve reload is in flight (held, carries Ready)
    await fireEvent.press(screen.getByTestId('move-done'));
    await waitFor(() => expect(gets).toBe(3));
    await waitFor(() => expect(screen.getByTestId('status-pill')).toHaveTextContent('Done'));
    await act(async () => releaseOld()); // the stale Ready answer lands last
    expect(screen.getByTestId('status-pill')).toHaveTextContent('Done');
  });

  it('back chevron goes back', async () => {
    handler = taskServer(detail({ id: 'k_b' })).handler;
    mockParams = { id: 'k_b' };
    await render(<KanbanTaskScreen />);
    await screen.findByText('Fixture task one');
    await fireEvent.press(screen.getByTestId('kanban-back'));
    expect(mockBack).toHaveBeenCalled();
  });
});

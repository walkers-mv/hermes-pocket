/**
 * Chat list v2 screen (artboard 1) against a fake bridge: background strip,
 * swipe archive with Undo, rollback on failure, filter chips, header entry points.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { ApiError } from '@/lib/api';
import SessionsScreen from '../../app/index';

const mockPush = jest.fn();
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    router: { push: (...a: unknown[]) => mockPush(...a) },
    // Render the header's menu button inline so it can be pressed.
    Stack: { Screen: ({ options }: { options: { headerLeft?: () => unknown } }) => options.headerLeft?.() ?? null },
    useFocusEffect: (cb: () => void | (() => void)) => useEffect(cb, [cb]),
  };
});
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
jest.mock('@/lib/cache', () => ({ cache: { sessions: () => [], setSessions: () => {}, forgetSession: () => {} } }));

const sessions = [
  { id: 's1', title: 'Garden plan', source: 'api_server', last_active: 300, pinned: false, archived: false },
  { id: 's2', title: null, display_title: 'what time is the bin collection', source: 'api_server', last_active: 200 },
  { id: 'cron_j1_1', title: 'Brief · 07:00', source: 'cron', last_active: 250 },
];

type Call = { path: string; method: string };
let calls: Call[] = [];
let failFlags = false;
const mockRequest = jest.fn(async (path: string, init: { method?: string } = {}) => {
  calls.push({ path, method: init.method ?? 'GET' });
  if (path.startsWith('/sessions?')) return { object: 'list', data: sessions, has_more: false };
  if (path === '/runs?active=1') return { data: [{ session_id: 's2', run_id: 'run_7', started_at: 1, detached: true, last_seq: 41 }] };
  if (path.startsWith('/notifications?')) return { data: [{ read_at: null }, { read_at: null }, { read_at: 3 }], has_more: false };
  if (/\/(pin|archive)$/.test(path)) {
    if (failFlags) throw new ApiError('Bridge error 500', 500, 'http');
    return null;
  }
  throw new ApiError('Not Found', 404, 'not_found');
});
const mockApp = {
  client: { request: mockRequest, createSession: jest.fn(), deleteSession: jest.fn(), renameSession: jest.fn() },
  conn: 'ok',
  reportError: jest.fn(),
  outbox: { dropSession: jest.fn() },
};
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

beforeEach(() => {
  calls = [];
  failFlags = false;
  mockPush.mockClear();
  mockApp.reportError.mockClear();
});

const flagCalls = () => calls.filter((c) => /\/(pin|archive)$/.test(c.path));

it('lists chats with display_title as the fallback title, cron hidden under All', async () => {
  await render(<SessionsScreen />);
  expect(await screen.findByText('Garden plan')).toBeTruthy();
  expect(screen.getByTestId('row-s2')).toHaveTextContent(/what time is the bin collection/);
  expect(screen.queryByText('Brief · 07:00')).toBeNull();
  expect(calls.some((c) => c.path === '/sessions?limit=100&offset=0&filter=all')).toBe(true);
});

it('background strip: shows the running chat; tap opens it with the run as a hint', async () => {
  await render(<SessionsScreen />);
  const row = await screen.findByTestId('run-run_7');
  expect(screen.getByLabelText('what time is the bin collection, running')).toBeTruthy();
  await fireEvent.press(row);
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/session/[id]',
    params: { id: 's2', title: 'what time is the bin collection', runId: 'run_7', after: '0' },
  });
});

it('swipe archive: the row leaves All at once, Undo brings it back (PUT then DELETE)', async () => {
  await render(<SessionsScreen />);
  await screen.findByText('Garden plan');
  await act(async () => {
    await fireEvent(screen.getByTestId('row-s1'), 'accessibilityAction', { nativeEvent: { actionName: 'right' } });
  });
  expect(screen.queryByText('Garden plan')).toBeNull();
  expect(screen.getByTestId('snackbar')).toHaveTextContent(/Archived/);
  await act(async () => {
    await fireEvent.press(screen.getByText('Undo'));
  });
  expect(await screen.findByText('Garden plan')).toBeTruthy();
  expect(flagCalls()).toEqual([
    { path: '/sessions/s1/archive', method: 'PUT' },
    { path: '/sessions/s1/archive', method: 'DELETE' },
  ]);
});

it('archive refused by the bridge: the row comes back and the snackbar says so', async () => {
  failFlags = true;
  await render(<SessionsScreen />);
  await screen.findByText('Garden plan');
  await act(async () => {
    await fireEvent(screen.getByTestId('row-s1'), 'accessibilityAction', { nativeEvent: { actionName: 'right' } });
  });
  await waitFor(() => expect(screen.getByText('Garden plan')).toBeTruthy());
  expect(screen.getByTestId('snackbar')).toHaveTextContent(/Couldn’t archive/);
  expect(mockApp.reportError).toHaveBeenCalled();
});

it('swipe pin moves the chat to the top', async () => {
  await render(<SessionsScreen />);
  await screen.findByText('Garden plan');
  await act(async () => {
    await fireEvent(screen.getByTestId('row-s2'), 'accessibilityAction', { nativeEvent: { actionName: 'left' } });
  });
  const titles = screen.getAllByText(/Garden plan|bin collection/).map((n) => n.props.children);
  expect(titles[titles.length - 2]).toBe('what time is the bin collection'); // list order (strip renders its own copy first)
  expect(flagCalls()).toEqual([{ path: '/sessions/s2/pin', method: 'PUT' }]);
});

it('chips fetch that filter; From cron shows the cron run', async () => {
  await render(<SessionsScreen />);
  await screen.findByText('Garden plan');
  await act(async () => {
    await fireEvent.press(screen.getByTestId('chip-cron'));
  });
  expect(await screen.findByText('Brief · 07:00')).toBeTruthy();
  expect(screen.queryByText('Garden plan')).toBeNull();
  expect(calls.some((c) => c.path === '/sessions?limit=100&offset=0&filter=cron')).toBe(true);
});

it('header menu: the drawer carries the unread count on Notifications and opens /inbox; Scheduled opens /jobs', async () => {
  await render(<SessionsScreen />);
  await screen.findByText('Garden plan');
  await waitFor(() => expect(calls.some((c) => c.path === '/notifications?limit=50')).toBe(true));
  await fireEvent.press(screen.getByTestId('header-menu'));
  expect(await screen.findByTestId('inbox-badge')).toHaveTextContent('2');
  await fireEvent.press(screen.getByTestId('drawer-notifications'));
  await fireEvent.press(screen.getByTestId('header-menu'));
  await fireEvent.press(await screen.findByTestId('drawer-scheduled'));
  expect(mockPush.mock.calls).toEqual([['/inbox'], ['/jobs']]);
});

it('long-press keeps rename/delete and adds pin/archive (a sheet: Android Alert caps at 3 buttons)', async () => {
  await render(<SessionsScreen />);
  await screen.findByText('Garden plan');
  await fireEvent(screen.getByText('Garden plan'), 'longPress');
  for (const name of ['Rename', 'Pin', 'Archive', 'Delete']) expect(screen.getByRole('button', { name })).toBeTruthy();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Pin' }));
  });
  expect(flagCalls()).toEqual([{ path: '/sessions/s1/pin', method: 'PUT' }]);
  expect(screen.getByTestId('snackbar')).toHaveTextContent(/Pinned/);
});

it('chips row keeps its height while a run is active (style assertion, not a layout measurement)', async () => {
  // Regression: with an active run the RunStrip mounts under the chips and, because the
  // horizontal ScrollView kept RN's default flexShrink: 1 with no height, it squashed the
  // chips and clipped their labels. Jest cannot measure layout, so lock the styles instead.
  const { StyleSheet } = jest.requireActual('react-native');
  const { container } = await render(<SessionsScreen />);
  await screen.findByTestId('run-run_7'); // the strip that used to do the crushing is mounted
  // The host scroll view that carries the chips (the only horizontal one on this screen).
  const rows = container.queryAll((n) => n.props.horizontal === true && n.props.style != null);
  expect(rows).toHaveLength(1);
  const rowStyle = StyleSheet.flatten(rows[0].props.style);
  expect(rowStyle.flexShrink).toBe(0);
  expect(typeof rowStyle.height).toBe('number');
  for (const key of ['all', 'pinned', 'cron', 'archived']) {
    const chip = StyleSheet.flatten(screen.getByTestId(`chip-${key}`).props.style);
    expect(typeof chip.height).toBe('number');
    expect(rowStyle.height).toBeGreaterThanOrEqual(chip.height);
  }
  const label = StyleSheet.flatten(screen.getByText('Pinned').props.style);
  expect(typeof label.lineHeight).toBe('number');
});

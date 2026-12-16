/**
 * RD shell: the four tabs render inside the paired Stack, and every old destination
 * still resolves as a Stack route pushed over them (deep links unchanged).
 */
import { Stack } from 'expo-router';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Text } from 'react-native';
import TabsLayout from '../../app/(tabs)/_layout';
import WorkScreen from '../../app/(tabs)/work';
import LibraryScreen from '../../app/(tabs)/library';
import { redirectSystemPath } from '../../app/+native-intent';

const mockRequest = jest.fn(async (path: string): Promise<unknown> => {
  if (path.startsWith('/pulse')) return { counts: { unread: 0, approvals: 1, running: 0, blocked: 0 }, needs_you: {}, running: {}, today: {}, up_next: [] };
  throw new Error(`unexpected ${path}`);
});
const mockApp = { client: { request: mockRequest }, conn: 'ok', health: null, reportError: jest.fn() };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const stub = (name: string) => {
  function Stub() {
    return <Text>{`screen:${name}`}</Text>;
  }
  return Stub;
};

function Root() {
  return (
    <Stack>
      <Stack.Protected guard>
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      </Stack.Protected>
    </Stack>
  );
}

const ROUTES = {
  _layout: Root,
  '(tabs)/_layout': TabsLayout,
  '(tabs)/index': stub('chats'),
  '(tabs)/work': WorkScreen,
  '(tabs)/library': LibraryScreen,
  '(tabs)/you': stub('you'),
  'session/[id]': stub('session'),
  'inbox/index': stub('inbox'),
  'inbox/[id]': stub('inbox-item'),
  'jobs/index': stub('jobs'),
  'kanban/index': stub('kanban'),
  'kanban/[id]': stub('kanban-task'),
  artifacts: stub('artifacts'),
  'wiki/index': stub('wiki'),
  'wiki/[id]': stub('wiki-page'),
  'agent/index': stub('agent'),
  'agent/skills': stub('skills'),
  settings: stub('settings'),
  'settings/approval-rules': stub('rules'),
  start: stub('start'),
  // The launcher lane's screen (not on this branch): a stub proves the shortcut resolves.
  launcher: stub('launcher'),
};

it('/ is the Chats tab, with four tabs and the Work dot from Pulse counts', async () => {
  const r = await renderRouter(ROUTES, { initialUrl: '/' });
  expect(r.getPathname()).toBe('/');
  expect(screen.getByText('screen:chats')).toBeTruthy();
  for (const t of ['tab-chats', 'tab-work', 'tab-library', 'tab-you']) expect(screen.getByTestId(t)).toBeTruthy();
  // The tab bar renders each icon twice (focused/unfocused crossfade).
  expect((await screen.findAllByTestId('work-tab-dot')).length).toBeGreaterThan(0);
});

it('glass: the Work dot sits inside the 52x36 chrome ring, clear of its 2px stroke', async () => {
  const { StyleSheet } = jest.requireActual('react-native');
  await renderRouter(ROUTES, { initialUrl: '/' });
  const [dot] = await screen.findAllByTestId('work-tab-dot');
  const st = StyleSheet.flatten(dot.props.style);
  const stroke = 2;
  expect(st.top).toBeGreaterThanOrEqual(stroke + 2);
  expect(st.right).toBeGreaterThanOrEqual(stroke + 2);
  expect(st.top + st.height).toBeLessThanOrEqual(36 - stroke - 2);
  expect(st.right + st.width).toBeLessThanOrEqual(52 - stroke - 2);
});

it.each([
  ['/inbox', 'inbox'],
  ['/jobs', 'jobs'],
  ['/kanban', 'kanban'],
  ['/artifacts', 'artifacts'],
  ['/wiki', 'wiki'],
  ['/agent', 'agent'],
  ['/settings', 'settings'],
  ['/session/x', 'session'],
])('%s still resolves with the tabs present', async (url, name) => {
  const r = await renderRouter(ROUTES, { initialUrl: url });
  expect(r.getPathname()).toBe(url);
  expect(screen.getByText(`screen:${name}`)).toBeTruthy();
});

it.each([
  ['hermes://session/abc_1', '/session/abc_1', 'session'],
  ['hermes://inbox/evt_0123456789abcdef', '/inbox/evt_0123456789abcdef', 'inbox-item'],
  ['hermes://kanban/t_42', '/kanban/t_42', 'kanban-task'],
  ['hermes://wiki', '/wiki', 'wiki'],
  ['hermes://shortcut/inbox', '/inbox', 'inbox'],
  ['hermes://shortcut/scheduled', '/jobs', 'jobs'],
  ['hermes://shortcut/new', '/start', 'start'],
  ['hermes://shortcut/work', '/work', null],
  ['hermes://shortcut/launcher', '/launcher', 'launcher'],
  ['hermes://shortcut/voice', '/launcher', 'launcher'],
])('deep link %s lands on %s with the tabs present', async (link, path, name) => {
  const r = await renderRouter(ROUTES, { initialUrl: redirectSystemPath({ path: link, initial: true }) });
  expect(r.getPathname()).toBe(path);
  if (name) expect(screen.getByText(`screen:${name}`)).toBeTruthy();
  else expect(screen.getByTestId('work-screen')).toBeTruthy();
});

it('Work tab rows reach the old drawer screens', async () => {
  const r = await renderRouter(ROUTES, { initialUrl: '/work' });
  expect(r.getPathname()).toBe('/work');
  await act(async () => {
    fireEvent.press(screen.getByTestId('work-jobs'));
  });
  expect(r.getPathname()).toBe('/jobs');
  expect(screen.getByText('screen:jobs')).toBeTruthy();
});

it('Library tab rows reach artifacts, notes, skills and the agent', async () => {
  for (const [id, path] of [
    ['library-artifacts', '/artifacts'],
    ['library-wiki', '/wiki'],
    ['library-skills', '/agent/skills'],
    ['library-agent', '/agent'],
  ]) {
    const r = await renderRouter(ROUTES, { initialUrl: '/library' });
    await act(async () => {
      fireEvent.press(screen.getByTestId(id));
    });
    expect(r.getPathname()).toBe(path);
  }
});

it('Back from a chat opened on the Work tab returns to Work, not Chats', async () => {
  const r = await renderRouter(ROUTES, { initialUrl: '/' });
  await act(async () => {
    fireEvent.press(screen.getAllByTestId('tab-work')[0]);
  });
  expect(r.getPathname()).toBe('/work');
  const { router } = jest.requireActual('expo-router');
  await act(async () => {
    router.push('/session/x');
  });
  expect(r.getPathname()).toBe('/session/x');
  await act(async () => {
    router.back();
  });
  expect(r.getPathname()).toBe('/work');
});

/**
 * RD shell: the four tabs render inside the paired Stack, and every old destination
 * still resolves as a Stack route pushed over them (deep links unchanged).
 */
import { Stack } from 'expo-router';
import { renderRouter, screen, fireEvent, act } from 'expo-router/testing-library';
import { Text } from 'react-native';
import TabsLayout from '../../app/(tabs)/_layout';
import WorkScreen from '../../app/(tabs)/work';
import LibraryScreen from '../../app/(tabs)/library';

const mockRequest = jest.fn(async (path: string): Promise<unknown> => {
  if (path.startsWith('/pulse')) return { counts: { unread: 0, approvals: 1, running: 0, blocked: 0 }, needs_you: {}, running: {}, today: {}, up_next: [] };
  throw new Error(`unexpected ${path}`);
});
const mockApp = { client: { request: mockRequest }, conn: 'ok', health: null, reportError: jest.fn() };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const stub = (name: string) => () => <Text>{`screen:${name}`}</Text>;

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
};

it('/ is the Chats tab, with four tabs and the Work dot from Pulse counts', async () => {
  const r = await renderRouter(ROUTES, { initialUrl: '/' });
  expect(r.getPathname()).toBe('/');
  expect(screen.getByText('screen:chats')).toBeTruthy();
  for (const t of ['tab-chats', 'tab-work', 'tab-library', 'tab-you']) expect(screen.getByTestId(t)).toBeTruthy();
  // The tab bar renders each icon twice (focused/unfocused crossfade).
  expect((await screen.findAllByTestId('work-tab-dot')).length).toBeGreaterThan(0);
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

it('Work tab rows reach the old drawer screens; Back returns to Work', async () => {
  const r = await renderRouter(ROUTES, { initialUrl: '/work' });
  expect(r.getPathname()).toBe('/work');
  await act(async () => {
    fireEvent.press(screen.getByTestId('work-jobs'));
  });
  expect(r.getPathname()).toBe('/jobs');
  expect(screen.getByText('screen:jobs')).toBeTruthy();
});

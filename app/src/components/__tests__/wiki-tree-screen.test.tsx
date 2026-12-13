/**
 * W1-A4: the wiki tree screen: nested tree, expand/collapse, root switcher
 * (Revision 2), New page (top level and inside), long-press Rename / Move /
 * Delete, read-only research root, empty + unavailable states, offline cache.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import { parseRoots, parseTree } from '@/lib/wiki';
import { wikiCache } from '@/lib/wikiCache';
import WikiTreeScreen from '../../app/wiki/index';

const SECRET = 'SECRET_TEXT_title';
const mockPush = jest.fn();
jest.mock('expo-router', () => {
  const { View } = jest.requireActual('react-native');
  return {
    router: { push: (...a: unknown[]) => mockPush(...a) },
    useLocalSearchParams: () => ({}),
    Stack: { Screen: ({ options }: { options?: { headerRight?: () => unknown } }) => <View testID="header">{options?.headerRight?.() as never}</View> },
  };
});
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
const mockStore = new Map<string, unknown>();
jest.mock('@/lib/cache', () => ({
  cache: {
    wiki: (k: string) => (mockStore.has(k) ? JSON.parse(JSON.stringify(mockStore.get(k))) : null),
    setWiki: (k: string, v: unknown) => mockStore.set(k, JSON.parse(JSON.stringify(v))),
    forgetWiki: (k: string) => mockStore.delete(k),
  },
}));
let mockApp: { client: unknown; conn: string; reportError: jest.Mock };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const node = (id: string, title: string, children: unknown[] = [], extra: Record<string, unknown> = {}) => ({ id, title, path: `${id}.md`, children, ...extra });
const ROOTS = [
  { id: 'notes', title: 'Notes', scope: 'personal', writable: true },
  { id: 'recipes', title: 'Recipes', scope: 'household', writable: true, git: { dirty: 2 } },
  { id: 'research', title: 'Research', scope: 'personal', writable: false },
];
const TREES: Record<string, unknown> = {
  notes: { root: 'notes', writable: true, items: [node('pg_house', 'House', [node('pg_boiler', `Boiler ${SECRET}`)]), node('pg_groc', 'Groceries')], count: 3, sync_conflicts: [] },
  recipes: { root: 'recipes', writable: true, items: [node('ph_pie', 'Fish pie')], count: 1, sync_conflicts: [{ path: 'pie.sync-conflict-x.md' }] },
  research: { root: 'research', writable: false, items: [node('ph_llm', 'LLM notes')], count: 1, sync_conflicts: [] },
};
const PAGE = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: 't', root: 'notes', body: 'body', etag: 'e1', writable: true, ...extra });

type Req = [string, { method?: string; body?: any; headers?: Record<string, string> } | undefined];
function fakeBridge(opts: { health?: unknown; trees?: Record<string, unknown>; onWrite?: (path: string, init: any) => unknown } = {}) {
  const calls: Req[] = [];
  const request = jest.fn(async (path: string, init?: any) => {
    calls.push([path, init]);
    if (path === '/health') return opts.health ?? { wiki: { available: true } };
    if (path === '/wiki/roots') return { items: ROOTS };
    const t = /^\/wiki\/tree\?root=(\w+)/.exec(path);
    if (t) return (opts.trees ?? TREES)[t[1]];
    if (opts.onWrite) return opts.onWrite(path, init);
    if (!init?.method && path.startsWith('/wiki/pages/')) return PAGE(path.split('/')[3]);
    if (init?.method === 'POST' && path === '/wiki/pages') return PAGE('pg_new', { title: init.body.title });
    if (init?.method === 'PUT') return PAGE(path.split('/')[3], { etag: 'e2' });
    if (path.endsWith('/move')) return PAGE('pg_x');
    if (init?.method === 'DELETE') return null;
    throw new Error(`unexpected ${path}`);
  });
  return { client: { baseUrl: 'https://box', request }, calls, request };
}

let spies: jest.SpyInstance[] = [];
beforeEach(() => {
  mockStore.clear();
  mockPush.mockClear();
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => jest.spyOn(console, k));
});
afterEach(() => {
  expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain(SECRET);
  jest.restoreAllMocks();
});

const longPress = (title: string | RegExp) => fireEvent(screen.getByLabelText(title), 'longPress');

it('renders the nested tree; expand/collapse; tapping opens the page', async () => {
  const b = fakeBridge();
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiTreeScreen />);
  expect(await screen.findByText('House')).toBeTruthy();
  expect(screen.getByText('Groceries')).toBeTruthy();
  expect(screen.queryByText(`Boiler ${SECRET}`)).toBeNull();
  await fireEvent.press(screen.getByLabelText('Expand House'));
  expect(screen.getByText(`Boiler ${SECRET}`)).toBeTruthy();
  await fireEvent.press(screen.getByLabelText('Collapse House'));
  expect(screen.queryByText(`Boiler ${SECRET}`)).toBeNull();
  await fireEvent.press(screen.getByLabelText('Groceries'));
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/wiki/[id]', params: { id: 'pg_groc' } });
  expect(b.request).toHaveBeenCalledWith('/wiki/tree?root=notes');
  // The fetch refreshed the offline copy.
  expect((mockStore.get('tree:v1:notes') as { value: { items: unknown[] } }).value.items).toHaveLength(2);
  expect(mockStore.get('roots:v1')).toBeTruthy();
});

it('root switcher: each root loads its own tree; shared, read-only and git-dirty labels; conflicts listed', async () => {
  const b = fakeBridge();
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiTreeScreen />);
  await screen.findByText('House');
  expect(screen.getByLabelText('Recipes, shared with the household')).toBeTruthy();
  await fireEvent.press(screen.getByTestId('wiki-root-recipes'));
  expect(await screen.findByText('Fish pie')).toBeTruthy();
  expect(screen.getByText(/2 uncommitted changes/)).toBeTruthy();
  await fireEvent.press(screen.getByTestId('wiki-conflicts'));
  expect(screen.getByText('pie.sync-conflict-x.md')).toBeTruthy();
  expect(mockStore.get('last-root:v1')).toBe('recipes');
});

it('research is read-only: no + New, no long-press menu, a note to ask Hermes', async () => {
  const b = fakeBridge();
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiTreeScreen />);
  await screen.findByText('House');
  expect(screen.getByTestId('wiki-new')).toBeTruthy();
  await fireEvent.press(screen.getByTestId('wiki-root-research'));
  expect(await screen.findByText('LLM notes')).toBeTruthy();
  expect(screen.getByLabelText('Research, read-only')).toBeTruthy();
  expect(screen.getByTestId('wiki-readonly')).toBeTruthy();
  expect(screen.queryByTestId('wiki-new')).toBeNull();
  await longPress('LLM notes');
  expect(screen.queryByText('Rename')).toBeNull();
});

it('New page at the top level: POST with the root, then opens it in edit mode', async () => {
  const b = fakeBridge();
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiTreeScreen />);
  await screen.findByText('House');
  await fireEvent.press(screen.getByTestId('wiki-new'));
  await fireEvent.changeText(screen.getByLabelText('Page title'), SECRET);
  await fireEvent.press(screen.getByText('Create'));
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith({ pathname: '/wiki/[id]', params: { id: 'pg_new', edit: '1' } }));
  const post = b.calls.find(([p, i]) => p === '/wiki/pages' && i?.method === 'POST')!;
  expect(post[1]!.body).toEqual({ title: SECRET, parent_id: null, root: 'notes', body: '' });
});

it('New page inside: long-press → New page inside → POST with parent_id', async () => {
  const b = fakeBridge();
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiTreeScreen />);
  await screen.findByText('House');
  await longPress('House');
  await fireEvent.press(screen.getByText('New page inside'));
  expect(screen.getByText('New page in “House”')).toBeTruthy();
  await fireEvent.changeText(screen.getByLabelText('Page title'), 'Gutters');
  await fireEvent.press(screen.getByText('Create'));
  await waitFor(() => expect(b.calls.some(([p, i]) => p === '/wiki/pages' && i?.body?.parent_id === 'pg_house')).toBe(true));
});

it('Rename: GET for the etag, then PUT body + title with If-Match', async () => {
  const b = fakeBridge();
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiTreeScreen />);
  await screen.findByText('Groceries');
  await longPress('Groceries');
  await fireEvent.press(screen.getByText('Rename'));
  expect(screen.getByLabelText('Page title').props.value).toBe('Groceries');
  await fireEvent.changeText(screen.getByLabelText('Page title'), 'Shopping');
  await fireEvent.press(screen.getByText('Rename'));
  await waitFor(() => expect(b.calls.some(([, i]) => i?.method === 'PUT')).toBe(true));
  const put = b.calls.find(([, i]) => i?.method === 'PUT')!;
  expect(put[0]).toBe('/wiki/pages/pg_groc');
  expect(put[1]!.headers).toEqual({ 'If-Match': 'e1' });
  expect(put[1]!.body).toEqual({ body: 'body', title: 'Shopping' });
});

it('Move: the picker leaves out the page and its children; picking a target POSTs move', async () => {
  const b = fakeBridge();
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiTreeScreen />);
  await screen.findByText('House');
  await longPress('House');
  await fireEvent.press(screen.getByText('Move'));
  expect(screen.getByTestId('wiki-move-top')).toBeTruthy();
  expect(screen.queryByTestId('wiki-move-pg_house')).toBeNull();
  expect(screen.queryByTestId('wiki-move-pg_boiler')).toBeNull();
  await fireEvent.press(screen.getByTestId('wiki-move-pg_groc'));
  await waitFor(() => expect(b.calls.some(([p]) => p === '/wiki/pages/pg_house/move')).toBe(true));
  expect(b.calls.find(([p]) => p.endsWith('/move'))![1]!.body).toEqual({ parent_id: 'pg_groc' });
});

it('Move to the top level sends the root', async () => {
  const b = fakeBridge();
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiTreeScreen />);
  await screen.findByText('House');
  await fireEvent.press(screen.getByLabelText('Expand House'));
  await longPress(`Boiler ${SECRET}`);
  await fireEvent.press(screen.getByText('Move'));
  await fireEvent.press(screen.getByTestId('wiki-move-top'));
  await waitFor(() => expect(b.calls.find(([p]) => p.endsWith('/move'))?.[1]?.body).toEqual({ parent_id: null, root: 'notes' }));
});

it('Delete asks first ("Moves to trash on the box") and then DELETEs', async () => {
  const b = fakeBridge();
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  const alert = jest.spyOn(Alert, 'alert');
  await render(<WikiTreeScreen />);
  await screen.findByText('Groceries');
  await longPress('Groceries');
  await fireEvent.press(screen.getByText('Delete'));
  expect(alert).toHaveBeenCalledWith('Delete “Groceries”?', expect.stringMatching(/^Moves to trash on the box/), expect.any(Array));
  expect(b.calls.some(([, i]) => i?.method === 'DELETE')).toBe(false);
  const buttons = alert.mock.calls[0][2] as { text: string; onPress?: () => Promise<void> }[];
  await act(async () => {
    await buttons.find((x) => x.text === 'Delete')!.onPress!();
  });
  expect(b.calls.some(([p, i]) => p === '/wiki/pages/pg_groc' && i?.method === 'DELETE')).toBe(true);
});

it('a read_only_root reply to a write says read-only (no auth error reported)', async () => {
  const { ApiError } = jest.requireActual('@/lib/api');
  const b = fakeBridge({
    onWrite: (path, init) => {
      if (!init?.method) return PAGE('pg_groc');
      throw new ApiError('read only', 403, 'unauthorized', { code: 'read_only_root' });
    },
  });
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  await render(<WikiTreeScreen />);
  await screen.findByText('Groceries');
  await longPress('Groceries');
  await fireEvent.press(screen.getByText('Rename'));
  await fireEvent.changeText(screen.getByLabelText('Page title'), 'X');
  await fireEvent.press(screen.getByText('Rename'));
  await waitFor(() => expect(alert).toHaveBeenCalledWith('Read-only', expect.any(String)));
  expect(mockApp.reportError).not.toHaveBeenCalled();
});

it('empty root', async () => {
  const b = fakeBridge({ trees: { ...TREES, notes: { root: 'notes', writable: true, items: [], count: 0 } } });
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiTreeScreen />);
  expect(await screen.findByText(/No pages yet/)).toBeTruthy();
});

it('unavailable when /health says wiki.available is false', async () => {
  const b = fakeBridge({ health: { wiki: { available: false, reason: 'No roots configured.' } } });
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiTreeScreen />);
  expect(await screen.findByTestId('wiki-unavailable')).toBeTruthy();
  expect(screen.getByText(/No roots configured/)).toBeTruthy();
  expect(b.request).not.toHaveBeenCalledWith('/wiki/tree?root=notes');
});

it('offline: the cached tree, read-only, with "offline, last synced"', async () => {
  wikiCache.setRoots(parseRoots({ items: ROOTS }));
  wikiCache.setTree(parseTree(TREES.notes, 'notes'));
  const off = fakeBridge();
  mockApp = { conn: 'offline', reportError: jest.fn(), client: off.client };
  await render(<WikiTreeScreen />);
  expect(screen.getByText('House')).toBeTruthy();
  expect(screen.getByTestId('wiki-offline')).toHaveTextContent(/^Offline, last synced .+Read-only until you’re connected\.$/);
  expect(screen.queryByTestId('wiki-new')).toBeNull();
  await longPress('House');
  expect(screen.queryByText('Rename')).toBeNull();
  expect(off.request).not.toHaveBeenCalled();
});

it('offline with nothing cached says it loads once connected', async () => {
  mockApp = { conn: 'offline', reportError: jest.fn(), client: fakeBridge().client };
  await render(<WikiTreeScreen />);
  expect(screen.getByText(/loads once you’re connected/)).toBeTruthy();
});

/**
 * W1-A5 / A7 page screen in view mode: breadcrumb, title, body, "On the box",
 * Edit; [[wikilinks]] open in-app (unresolved plain); a tap on a checkbox
 * saves through the etag path; read-only roots show "Ask Hermes to edit";
 * offline shows the cached copy; a page gone from the box says so.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { ApiError } from '@/lib/api';
import { parsePage, parseRoots, parseTree } from '@/lib/wiki';
import { wikiCache } from '@/lib/wikiCache';
import WikiPageScreen from '../../app/wiki/[id]';

const SECRET = 'SECRET_TEXT_body';
const mockPush = jest.fn();
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => {
  const { View } = jest.requireActual('react-native');
  return {
    router: { push: (...a: unknown[]) => mockPush(...a) },
    useLocalSearchParams: () => mockParams,
    Stack: {
      Screen: ({ options }: { options?: { title?: string; headerRight?: () => unknown } }) => (
        <View testID="header" accessibilityLabel={options?.title}>
          {options?.headerRight?.() as never}
        </View>
      ),
    },
  };
});
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
// marked's ESM build doesn't load in jest (the other suites mock it too). This
// stand-in renders plain text and sends [label](href) through renderer.link(),
// so the wiki renderer's link handling is what's under test.
jest.mock('react-native-marked', () => {
  const { Text } = jest.requireActual('react-native');
  class Renderer {
    private n = 0;
    getKey() {
      this.n += 1;
      return `k${this.n}`;
    }
  }
  const useMarkdown = (value: string, opts: { renderer: { link: (c: string, h: string) => unknown; getKey: () => string } }) => {
    const out: unknown[] = [];
    let at = 0;
    const re = /\[([^\]]+)\]\(([^)]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(value))) {
      if (m.index > at) out.push(<Text key={opts.renderer.getKey()}>{value.slice(at, m.index)}</Text>);
      out.push(opts.renderer.link(m[1], m[2]));
      at = m.index + m[0].length;
    }
    if (at < value.length) out.push(<Text key={opts.renderer.getKey()}>{value.slice(at)}</Text>);
    return out;
  };
  return { __esModule: true, Renderer, useMarkdown };
});
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));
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

const BODY = `Intro ${SECRET}\n\nSee [[garden]] and [[Nowhere]].\n\n- [ ] Service due @2026-12-10\n- [x] Bleed radiators\n`;
const PAGE = { id: 'pg_boiler', title: 'Boiler', parent_id: 'pg_house', root: 'notes', body: BODY, etag: 'e1', path: 'house/boiler.md', writable: true, updated_at: 1764316800 };
const TREE = {
  root: 'notes',
  writable: true,
  items: [{ id: 'pg_house', title: 'House', path: 'house.md', children: [{ id: 'pg_boiler', title: 'Boiler', path: 'house/boiler.md' }, { id: 'pg_garden', title: 'Garden', path: 'house/garden.md' }] }],
};

function fakeBridge(page: Record<string, unknown> = PAGE, opts: { getFails?: unknown } = {}) {
  const calls: [string, any][] = [];
  const request = jest.fn(async (path: string, init?: any) => {
    calls.push([path, init]);
    if (path.startsWith('/wiki/tree')) return TREE;
    if (path.startsWith('/wiki/pages/') && !init?.method) {
      if (opts.getFails) throw opts.getFails;
      return page;
    }
    if (init?.method === 'PUT') return { ...page, body: init.body.body, etag: 'e2' };
    throw new Error(`unexpected ${path}`);
  });
  const createSession = jest.fn(async () => ({ id: 's_new', title: null }));
  return { client: { baseUrl: 'https://box', request, createSession }, calls, request, createSession };
}

let spies: jest.SpyInstance[] = [];
beforeEach(() => {
  mockStore.clear();
  mockPush.mockClear();
  mockParams = { id: 'pg_boiler' };
  wikiCache.setRoots(parseRoots({ items: [{ id: 'notes', title: 'Notes', writable: true }, { id: 'research', title: 'Research', writable: false }] }));
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => jest.spyOn(console, k));
});
afterEach(() => {
  expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain(SECRET);
  jest.restoreAllMocks();
});

it('view mode: breadcrumb, title, body, details, Edit', async () => {
  wikiCache.setTree(parseTree(TREE, 'notes'));
  const b = fakeBridge();
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiPageScreen />);
  expect(await screen.findByText(new RegExp(`Intro ${SECRET}`))).toBeTruthy();
  expect(screen.getByLabelText('Boiler')).toBeTruthy(); // header title
  expect(screen.getByText(/House ›/)).toBeTruthy();
  expect(screen.getByTestId('wiki-details')).toHaveTextContent(/^On the box: notes\/house\/boiler\.md/);
  expect(screen.getByTestId('wiki-edit')).toBeTruthy();
  await fireEvent.press(screen.getByText(/House ›/));
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/wiki/[id]', params: { id: 'pg_house' } });
  expect(b.request).toHaveBeenCalledWith('/wiki/pages/pg_boiler');
});

it('[[wikilinks]]: resolved opens the page in-app, unresolved is plain text', async () => {
  const b = fakeBridge();
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiPageScreen />);
  // The tree wasn't cached: the screen fetched it to resolve links.
  await waitFor(() => expect(b.request).toHaveBeenCalledWith('/wiki/tree?root=notes'));
  const link = await screen.findByText('garden');
  await fireEvent.press(link);
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/wiki/[id]', params: { id: 'pg_garden' } });
  expect(screen.getAllByRole('link').map((l) => l.props.children).flat()).not.toContain('Nowhere');
  expect(screen.getByText(/Nowhere/)).toBeTruthy();
});

it('todo lines render as checkboxes; a tap saves the toggled line with If-Match', async () => {
  const b = fakeBridge();
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiPageScreen />);
  const box = await screen.findByRole('checkbox', { name: 'Service due' });
  expect(box.props.accessibilityState).toMatchObject({ checked: false });
  expect(screen.getByText('2026-12-10')).toBeTruthy();
  expect(screen.getByRole('checkbox', { name: 'Bleed radiators' }).props.accessibilityState).toMatchObject({ checked: true });
  await fireEvent.press(box);
  await waitFor(() => expect(b.calls.some(([, i]) => i?.method === 'PUT')).toBe(true));
  const [path, init] = b.calls.find(([, i]) => i?.method === 'PUT')!;
  expect(path).toBe('/wiki/pages/pg_boiler');
  expect(init.headers).toEqual({ 'If-Match': 'e1' });
  expect(init.body.body).toBe(BODY.replace('- [ ] Service due', '- [x] Service due'));
  await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Service due' }).props.accessibilityState).toMatchObject({ checked: true }));
});

it('read-only root: no Edit, checkboxes disabled, "Ask Hermes to edit" opens a chat with a draft', async () => {
  const b = fakeBridge({ ...PAGE, id: 'ph_llm', root: 'research', path: 'concepts/llm.md', title: 'LLM', writable: false });
  mockParams = { id: 'ph_llm' };
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiPageScreen />);
  await screen.findByTestId('wiki-ask-hermes');
  expect(screen.queryByTestId('wiki-edit')).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Service due' }).props.accessibilityState).toMatchObject({ disabled: true });
  await fireEvent.press(screen.getByTestId('wiki-ask-hermes'));
  await waitFor(() => expect(mockPush).toHaveBeenCalled());
  const [{ pathname, params }] = mockPush.mock.calls[0];
  expect(pathname).toBe('/session/[id]');
  expect(params.id).toBe('s_new');
  expect(params.draft).toMatch(/^Please edit the page “LLM” in my Research wiki \(research\/concepts\/llm\.md on the box\)\. Follow that wiki’s SCHEMA\.md/);
});

it('offline: the cached copy, read-only, with "offline, last synced"', async () => {
  wikiCache.setPage(parsePage(PAGE)!);
  const b = fakeBridge();
  mockApp = { conn: 'offline', reportError: jest.fn(), client: b.client };
  await render(<WikiPageScreen />);
  expect(screen.getByText(new RegExp(`Intro ${SECRET}`))).toBeTruthy();
  expect(screen.getByTestId('wiki-offline')).toHaveTextContent(/^Offline, last synced .+Read-only/);
  expect(screen.queryByTestId('wiki-edit')).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'Service due' }).props.accessibilityState).toMatchObject({ disabled: true });
  expect(b.request).not.toHaveBeenCalled();
});

it('offline with no saved copy says it opens once connected', async () => {
  mockApp = { conn: 'offline', reportError: jest.fn(), client: fakeBridge().client };
  await render(<WikiPageScreen />);
  expect(screen.getByText(/opens once you’re connected/)).toBeTruthy();
});

it('a page gone from the box (404) says so and drops the saved copy', async () => {
  wikiCache.setPage(parsePage(PAGE)!);
  const b = fakeBridge(PAGE, { getFails: new ApiError('Not found', 404, 'not_found') });
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiPageScreen />);
  expect(await screen.findByTestId('wiki-missing')).toBeTruthy();
  expect(wikiCache.page('pg_boiler')).toBeNull();
});

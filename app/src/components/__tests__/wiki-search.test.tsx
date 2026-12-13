/**
 * Wave 2 search on the wiki tree screen: parse + request shape (q 2..200, limit ≤ 200,
 * all roots), debounced field, results across roots, tap opens the page, offline title
 * fallback from the cached trees, clearing restores the tree. No query/result text in
 * console.* (spy).
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { parseSearch, searchWiki } from '@/lib/wiki';
import WikiTreeScreen from '../../app/wiki/index';
import { SEARCH_DEBOUNCE_MS } from '../WikiSearch';

const SECRET = 'SECRET_search_text';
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

const ROOTS = [
  { id: 'notes', title: 'Notes', scope: 'personal', writable: true },
  { id: 'research', title: 'Research', scope: 'personal', writable: false },
];
const node = (id: string, title: string, children: unknown[] = []) => ({ id, title, path: `${id}.md`, children });
const TREES: Record<string, unknown> = {
  notes: { root: 'notes', writable: true, items: [node('pg_house', 'House', [node('pg_boiler', `Boiler ${SECRET}`)])], count: 2, sync_conflicts: [] },
  research: { root: 'research', writable: false, items: [node('ph_llm', 'LLM boilerplate')], count: 1, sync_conflicts: [] },
};
const HITS = {
  items: [
    { id: 'pg_boiler', root: 'notes', title: `Boiler ${SECRET}`, path: 'house/boiler.md', snippet: `service the ${SECRET} boiler` },
    { id: 'ph_llm', root: 'research', title: 'LLM boilerplate', path: 'llm.md', snippet: 'x'.repeat(300) },
  ],
  count: 2,
  truncated: false,
};

function bridge() {
  return {
    request: jest.fn(async (path: string) => {
      if (path === '/health') return { wiki: { available: true } };
      if (path === '/wiki/roots') return { items: ROOTS };
      const t = /^\/wiki\/tree\?root=(\w+)/.exec(path);
      if (t) return TREES[t[1]];
      if (path.startsWith('/wiki/search?')) return HITS;
      if (path.startsWith('/wiki/tasks?')) return { items: [] };
      throw new Error(`unexpected ${path}`);
    }),
  };
}

let spies: jest.SpyInstance[] = [];
beforeEach(() => {
  mockStore.clear();
  mockPush.mockClear();
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => jest.spyOn(console, k));
});
afterEach(() => {
  expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain(SECRET);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('client', () => {
  it('parseSearch: items, lenient, snippet ≤ 160', () => {
    const hits = parseSearch(HITS);
    expect(hits).toHaveLength(2);
    expect(hits[1].snippet).toHaveLength(160);
    expect(parseSearch({ items: [{ id: 'x' }, { root: 'notes' }, null] })).toEqual([]);
    expect(parseSearch({ results: [{ id: 'a', root: 'notes', path: 'a/b.md' }] })).toEqual([{ id: 'a', root: 'notes', title: 'b', path: 'a/b.md', snippet: '' }]);
  });

  it('searchWiki: every root by default, q trimmed + capped at 200, limit ≤ 200, 503 → unavailable', async () => {
    const request = jest.fn(async () => HITS);
    await searchWiki({ request }, '  boiler & co  ');
    expect(request).toHaveBeenLastCalledWith('/wiki/search?q=boiler%20%26%20co&limit=50');
    await searchWiki({ request }, 'y'.repeat(250), { root: 'notes', limit: 999 });
    expect(request).toHaveBeenLastCalledWith(`/wiki/search?q=${'y'.repeat(200)}&limit=200&root=notes`);
    const { ApiError } = jest.requireActual('@/lib/api');
    const down = jest.fn(async () => {
      throw new ApiError('Service Unavailable', 503, 'http');
    });
    expect(await searchWiki({ request: down }, 'boiler')).toEqual({ unavailable: true });
  });
});

it('typing searches the box (debounced, ≥ 2 chars), results across roots, tap opens the page', async () => {
  jest.useFakeTimers();
  const b = bridge();
  mockApp = { client: b, conn: 'ok', reportError: jest.fn() };
  await render(<WikiTreeScreen />);
  await act(async () => {
    await jest.runOnlyPendingTimersAsync();
  });
  expect(screen.getByText('House')).toBeTruthy();
  await fireEvent.changeText(screen.getByTestId('wiki-search'), 'b');
  await act(async () => {
    await jest.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 50);
  });
  expect(b.request.mock.calls.some(([p]) => p.startsWith('/wiki/search'))).toBe(false);
  await fireEvent.changeText(screen.getByTestId('wiki-search'), 'bo');
  await fireEvent.changeText(screen.getByTestId('wiki-search'), 'boiler');
  await act(async () => {
    await jest.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 50);
  });
  const searches = b.request.mock.calls.filter(([p]) => p.startsWith('/wiki/search'));
  expect(searches.map(([p]) => p)).toEqual(['/wiki/search?q=boiler&limit=50']);
  expect(screen.getByTestId('wiki-hit-pg_boiler')).toBeTruthy();
  expect(screen.getByText('LLM boilerplate')).toBeTruthy();
  expect(screen.getByText('Research')).toBeTruthy(); // the hit's root label
  expect(screen.getByText(`service the ${SECRET} boiler`)).toBeTruthy();
  expect(screen.queryByText('House')).toBeNull(); // results replace the tree
  await fireEvent.press(screen.getByTestId('wiki-hit-ph_llm'));
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/wiki/[id]', params: { id: 'ph_llm' } });
  await fireEvent.press(screen.getByTestId('wiki-search-clear'));
  expect(screen.getByText('House')).toBeTruthy();
});

it('offline: matches page titles in the cached trees of every root', async () => {
  jest.useFakeTimers();
  mockStore.set('roots:v1', { value: [
    { id: 'notes', title: 'Notes', scope: 'personal', writable: true, dirty: null },
    { id: 'research', title: 'Research', scope: 'personal', writable: false, dirty: null },
  ], syncedAt: 1 });
  const { parseTree } = jest.requireActual('@/lib/wiki');
  mockStore.set('tree:v1:notes', { value: parseTree(TREES.notes, 'notes'), syncedAt: 1 });
  mockStore.set('tree:v1:research', { value: parseTree(TREES.research, 'research'), syncedAt: 1 });
  const b = bridge();
  mockApp = { client: b, conn: 'offline', reportError: jest.fn() };
  await render(<WikiTreeScreen />);
  await fireEvent.changeText(screen.getByTestId('wiki-search'), 'BOILER');
  await act(async () => {
    await jest.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 50);
  });
  expect(b.request).not.toHaveBeenCalled();
  expect(screen.getByTestId('wiki-search-offline')).toBeTruthy();
  expect(screen.getByTestId('wiki-hit-pg_boiler')).toBeTruthy();
  expect(screen.getByTestId('wiki-hit-ph_llm')).toBeTruthy();
  await fireEvent.changeText(screen.getByTestId('wiki-search'), 'zzz');
  await act(async () => {
    await jest.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 50);
  });
  expect(screen.getByTestId('wiki-search-none')).toBeTruthy();
});

it('the header has the Agenda entry', async () => {
  mockApp = { client: bridge(), conn: 'ok', reportError: jest.fn() };
  await render(<WikiTreeScreen />);
  await screen.findByText('House');
  await fireEvent.press(screen.getByTestId('wiki-agenda'));
  expect(mockPush).toHaveBeenCalledWith('/wiki/agenda');
});

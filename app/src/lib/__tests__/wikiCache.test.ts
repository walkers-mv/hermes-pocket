/** Offline read cache: pages kept LRU-capped, trees per root, sync time recorded. */
import { MAX_CACHED_PAGES, wikiCache } from '../wikiCache';
import type { WikiPage } from '../wiki';

const mockStore = new Map<string, unknown>();
jest.mock('../cache', () => ({
  cache: {
    wiki: (k: string) => (mockStore.has(k) ? mockStore.get(k) : null),
    setWiki: (k: string, v: unknown) => mockStore.set(k, JSON.parse(JSON.stringify(v))),
    forgetWiki: (k: string) => mockStore.delete(k),
  },
}));

const page = (id: string): WikiPage => ({
  id, title: id, parentId: null, root: 'notes', body: 'b', etag: 'e', createdAt: null, updatedAt: null, path: `${id}.md`, writable: true,
});

beforeEach(() => mockStore.clear());

it('a page round-trips with its sync time', () => {
  jest.spyOn(Date, 'now').mockReturnValue(1_764_316_800_000);
  wikiCache.setPage(page('pg_a'));
  expect(wikiCache.page('pg_a')).toEqual({ value: page('pg_a'), syncedAt: 1_764_316_800 });
  expect(wikiCache.page('pg_b')).toBeNull();
  jest.restoreAllMocks();
});

it('keeps at most MAX_CACHED_PAGES, dropping the least recently opened', () => {
  for (let i = 0; i <= MAX_CACHED_PAGES; i++) wikiCache.setPage(page(`pg_${i}`));
  expect(wikiCache.page('pg_0')).toBeNull();
  expect(wikiCache.page('pg_1')).not.toBeNull();
  wikiCache.setPage(page('pg_1')); // re-opened: now the newest
  wikiCache.setPage(page('pg_new'));
  expect(wikiCache.page('pg_1')).not.toBeNull();
  expect(wikiCache.page('pg_2')).toBeNull();
});

it('trees are per root; forgetPage removes one page', () => {
  wikiCache.setTree({ root: 'notes', writable: true, items: [], count: 0, conflicts: [] });
  expect(wikiCache.tree('notes')?.value.root).toBe('notes');
  expect(wikiCache.tree('recipes')).toBeNull();
  wikiCache.setPage(page('pg_a'));
  wikiCache.forgetPage('pg_a');
  expect(wikiCache.page('pg_a')).toBeNull();
});

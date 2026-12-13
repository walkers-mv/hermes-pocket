/** W3b-A library: parse, signed URLs stay on this bridge, paging dedupe, optimistic pin, open plan. */
import { appendPage, applyPin, fetchLibraryPage, kindText, legacyItems, openPlan, parseLibraryPage, setPinned, type LibraryItem } from '../library';

const BASE = 'https://box.ts.net';
const raw = (over: Record<string, unknown> = {}) => ({
  id: 'energy.html',
  kind: 'artifact',
  title: 'Energy',
  mime: 'text/html',
  size: 4300,
  created_at: 1_700_000_000,
  session_id: 's1',
  thumb_url: '/a/tok/thumb.png',
  url: '/a/tok/',
  pinned: false,
  ...over,
});

it('parses items and resolves signed URLs against the bridge only', () => {
  const p = parseLibraryPage(
    {
      items: [raw(), raw({ id: 'u1', kind: 'upload', thumb_url: 'https://evil.example/x.png', url: '/u/t/a.pdf', mime: 'application/pdf' }), { id: 'bad' }],
      next_cursor: 'c2',
    },
    BASE,
  );
  expect(p.nextCursor).toBe('c2');
  expect(p.items).toHaveLength(2);
  expect(p.items[0]).toMatchObject({ id: 'energy.html', kind: 'artifact', thumbUrl: `${BASE}/a/tok/thumb.png`, url: `${BASE}/a/tok/` });
  expect(p.items[1].thumbUrl).toBeNull(); // off-bridge URL refused
  expect(parseLibraryPage({ items: [], next_cursor: null }, BASE).nextCursor).toBeNull();
});

it('fetches a tab with limit and cursor', async () => {
  const request = jest.fn(async () => ({ items: [raw()], next_cursor: null }));
  await fetchLibraryPage({ request, baseUrl: BASE } as never, 'images', 'a b');
  expect(request).toHaveBeenCalledWith('/library?tab=images&limit=50&cursor=a%20b');
});

it('PUT pins, DELETE unpins', async () => {
  const request = jest.fn(async () => null);
  await setPinned({ request } as never, { kind: 'upload', id: 'u1' }, true);
  await setPinned({ request } as never, { kind: 'artifact', id: 'e.html' }, false);
  expect(request.mock.calls).toEqual([
    ['/library/upload/u1/pin', { method: 'PUT' }],
    ['/library/artifact/e.html/pin', { method: 'DELETE' }],
  ]);
});

const item = (id: string, over: Partial<LibraryItem> = {}): LibraryItem => ({
  id,
  kind: 'artifact',
  title: id,
  mime: 'text/html',
  size: null,
  createdAt: null,
  sessionId: null,
  thumbUrl: null,
  url: null,
  pinned: false,
  ...over,
});

it('appendPage dedupes by kind+id', () => {
  expect(appendPage([item('a'), item('b')], [item('b'), item('b', { kind: 'upload' }), item('c')]).map((i) => `${i.kind}:${i.id}`)).toEqual([
    'artifact:a',
    'artifact:b',
    'upload:b',
    'artifact:c',
  ]);
});

it('applyPin flips the item everywhere and maintains Pinned', () => {
  const tabs = { pages: [item('a'), item('b')], images: [item('a')], pinned: [item('z', { pinned: true })] };
  const on = applyPin(tabs, item('a'), true);
  expect(on.pages!.map((i) => i.pinned)).toEqual([true, false]);
  expect(on.images![0].pinned).toBe(true);
  expect(on.pinned!.map((i) => i.id)).toEqual(['a', 'z']);
  const off = applyPin(on, item('a'), false);
  expect(off.pinned!.map((i) => i.id)).toEqual(['z']);
  expect(off.pages![0].pinned).toBe(false);
  expect(off.files).toBeUndefined();
});

it('open plan: artifact viewer, or the upload link', () => {
  expect(openPlan(item('a'))).toEqual({ kind: 'artifact', id: 'a' });
  expect(openPlan(item('u', { kind: 'upload', url: `${BASE}/u/x/f.pdf` }))).toEqual({ kind: 'external', url: `${BASE}/u/x/f.pdf` });
  expect(openPlan(item('u', { kind: 'upload' }))).toEqual({ kind: 'upload', id: 'u' });
});

it('kind text and legacy rows', () => {
  expect(kindText(item('a'))).toBe('Page');
  expect(kindText(item('a', { mime: 'image/png' }))).toBe('Image');
  expect(kindText(item('a', { kind: 'upload', mime: 'application/pdf' }))).toBe('PDF');
  expect(kindText(item('a', { kind: 'upload', mime: 'text/plain' }))).toBe('Text');
  const rows = legacyItems([{ id: 'e.html', name: 'e.html', kind: 'file', size: 1, modifiedAt: 5, sessionId: 's', sessionTitle: 't', mentionedAt: 4 }]);
  expect(rows[0]).toMatchObject({ id: 'e.html', title: 'e', kind: 'artifact', createdAt: 5, pinned: false });
});

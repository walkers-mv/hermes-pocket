/**
 * W1-A1: wiki client + parsers, against the Wave 1 contract (plan, Revision 2:
 * roots in place) with a fake fetch under the real BridgeClient.
 */
import { BridgeClient } from '../api';
import {
  createPage,
  deletePage,
  getPage,
  getRoots,
  getTree,
  movePage,
  parsePage,
  parseRoots,
  parseTree,
  routeForWikiPath,
  savePage,
  wikiStatus,
} from '../wiki';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

const SECRET = 'SECRET_TEXT_do_not_log';
type Call = { url: string; init: any };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function bridge(handler: (url: string, init: any) => Response) {
  const calls: Call[] = [];
  const fn = jest.fn(async (url: string, init: any) => {
    calls.push({ url, init });
    return handler(url.replace('https://box', ''), init);
  });
  return { client: new BridgeClient('https://box', 'tok', fn as any), calls };
}

const PAGE = {
  id: 'pg_Xb3k9QmT2vLp8sWz',
  title: `Boiler ${SECRET}`,
  parent_id: 'pg_house00000000000',
  root: 'notes',
  body: `# Boiler\n${SECRET}\n`,
  etag: 'e1',
  created_at: 1764316800,
  updated_at: 1764316900,
  path: 'house/boiler.md',
  writable: true,
};

describe('parsers', () => {
  it('roots: lenient, drops bad rows, research read-only', () => {
    const roots = parseRoots({
      items: [
        { id: 'notes', title: 'Notes', scope: 'personal', writable: true, git: null },
        { id: 'recipes', scope: 'household', writable: true, git: { dirty: 3 } },
        { id: 'research', title: 'Research', scope: 'personal', writable: false },
        { id: '../bad', writable: true },
        { title: 'no id' },
        'junk',
      ],
    });
    expect(roots).toEqual([
      { id: 'notes', title: 'Notes', scope: 'personal', writable: true, dirty: null },
      { id: 'recipes', title: 'Recipes', scope: 'household', writable: true, dirty: 3 },
      { id: 'research', title: 'Research', scope: 'personal', writable: false, dirty: null },
    ]);
    expect(parseRoots(null)).toEqual([]);
    expect(parseRoots({ items: 'x' })).toEqual([]);
  });

  it('roots: writable defaults to false when missing (fail safe)', () => {
    expect(parseRoots({ items: [{ id: 'x' }] })[0].writable).toBe(false);
  });

  it('tree: nested, drops nodes without an id, keeps sync conflicts as paths', () => {
    const t = parseTree(
      {
        root: 'notes',
        writable: true,
        items: [
          { id: 'pg_a', title: 'House', order: 1, updated_at: 5, path: 'house.md', children: [{ id: 'pg_b', title: 'Boiler', path: 'house/boiler.md' }, { title: 'x' }] },
          { id: 'ph_c', title: 'Garden', folder: true, path: 'garden', children: 'bad' },
        ],
        count: 3,
        sync_conflicts: [{ path: 'a.sync-conflict-1.md' }, 'b.sync-conflict-2.md', 7],
      },
      'notes',
    );
    expect(t.root).toBe('notes');
    expect(t.writable).toBe(true);
    expect(t.items.map((n) => n.id)).toEqual(['pg_a', 'ph_c']);
    expect(t.items[0]).toMatchObject({ title: 'House', order: 1, updatedAt: 5, path: 'house.md', folder: false });
    expect(t.items[0].children.map((n) => n.id)).toEqual(['pg_b']);
    expect(t.items[1]).toMatchObject({ folder: true, children: [], order: null });
    expect(t.conflicts).toEqual(['a.sync-conflict-1.md', 'b.sync-conflict-2.md']);
  });

  it('tree: a missing title falls back to the file stem, then the id', () => {
    const t = parseTree({ items: [{ id: 'pg_a', path: 'x/fish-pie.md' }, { id: 'pg_b' }] }, 'recipes');
    expect(t.items.map((n) => n.title)).toEqual(['fish-pie', 'pg_b']);
    expect(t.root).toBe('recipes');
    expect(t.writable).toBe(false);
  });

  it('page: requires id, body and etag', () => {
    const p = parsePage(PAGE);
    expect(p).toMatchObject({ id: PAGE.id, root: 'notes', parentId: PAGE.parent_id, etag: 'e1', path: 'house/boiler.md', writable: true });
    expect(parsePage({ ...PAGE, body: 3 })).toBeNull();
    expect(parsePage({ ...PAGE, etag: undefined })).toBeNull();
    expect(parsePage({ ...PAGE, id: '' })).toBeNull();
    expect(parsePage({ ...PAGE, writable: undefined })?.writable).toBe(false);
  });
});

describe('client', () => {
  let spies: jest.SpyInstance[] = [];
  beforeEach(() => {
    spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => jest.spyOn(console, k).mockImplementation(() => {}));
  });
  afterEach(() => {
    const said = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(said).not.toContain(SECRET);
    spies.forEach((s) => s.mockRestore());
  });

  it('getRoots / getTree / getPage hit the contract paths', async () => {
    const b = bridge((url) => {
      if (url === '/wiki/roots') return json({ items: [{ id: 'notes', writable: true }] });
      if (url === '/wiki/tree?root=notes') return json({ root: 'notes', writable: true, items: [{ id: 'pg_a', title: SECRET }] });
      if (url === `/wiki/pages/${PAGE.id}`) return json(PAGE);
      return json({}, 500);
    });
    expect(await getRoots(b.client)).toEqual([{ id: 'notes', title: 'Notes', scope: 'personal', writable: true, dirty: null }]);
    const tree = await getTree(b.client, 'notes');
    expect('items' in tree && tree.items[0].title).toBe(SECRET);
    const page = await getPage(b.client, PAGE.id);
    expect('body' in page && page.body).toBe(PAGE.body);
  });

  it('503 wiki_unavailable → {unavailable: true}', async () => {
    const b = bridge(() => json({ error: { code: 'wiki_unavailable', message: 'off' } }, 503));
    expect(await getRoots(b.client)).toEqual({ unavailable: true });
    expect(await getTree(b.client, 'notes')).toEqual({ unavailable: true });
    expect(await getPage(b.client, 'pg_a')).toEqual({ unavailable: true });
    expect(await savePage(b.client, 'pg_a', 'x', 'e1')).toEqual({ unavailable: true });
  });

  it('a malformed page reply is a bad_response, never a half page', async () => {
    const b = bridge(() => json({ id: 'pg_a', body: 'x' }));
    await expect(getPage(b.client, 'pg_a')).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('createPage posts title/parent/root/body', async () => {
    const b = bridge(() => json(PAGE, 201));
    const out = await createPage(b.client, { title: SECRET, parentId: 'pg_p', root: 'notes' });
    expect('id' in out && out.id).toBe(PAGE.id);
    expect(b.calls[0].url).toBe('https://box/wiki/pages');
    expect(b.calls[0].init.method).toBe('POST');
    expect(JSON.parse(b.calls[0].init.body)).toEqual({ title: SECRET, parent_id: 'pg_p', root: 'notes', body: '' });
  });

  it('savePage sends If-Match and returns the new page', async () => {
    const b = bridge(() => json({ ...PAGE, etag: 'e2' }));
    const out = await savePage(b.client, PAGE.id, 'new body', 'e1', 'New title');
    expect(out).toMatchObject({ page: { etag: 'e2' } });
    const call = b.calls[0];
    expect(call.url).toBe(`https://box/wiki/pages/${PAGE.id}`);
    expect(call.init.method).toBe('PUT');
    expect(call.init.headers['If-Match']).toBe('e1');
    expect(JSON.parse(call.init.body)).toEqual({ body: 'new body', title: 'New title' });
  });

  it('savePage without a title sends only the body', async () => {
    const b = bridge(() => json(PAGE));
    await savePage(b.client, PAGE.id, 'b', 'e1');
    expect(JSON.parse(b.calls[0].init.body)).toEqual({ body: 'b' });
  });

  it('409 stale → {stale: true, etag, current} with the box copy refetched', async () => {
    const b = bridge((url, init) => {
      if (init.method === 'PUT') return json({ error: { code: 'stale', message: 'stale' }, etag: 'e9' }, 409);
      return json({ ...PAGE, etag: 'e9', body: 'theirs' });
    });
    const out = await savePage(b.client, PAGE.id, 'mine', 'e1');
    expect(out).toMatchObject({ stale: true, etag: 'e9', current: { body: 'theirs', etag: 'e9' } });
  });

  it('409 stale with the refetch failing still says stale', async () => {
    const b = bridge((url, init) => (init.method === 'PUT' ? json({ error: { code: 'stale' } }, 409) : json({}, 500)));
    expect(await savePage(b.client, PAGE.id, 'mine', 'e1')).toEqual({ stale: true, etag: null, current: null });
  });

  it('403 read_only_root → {readOnly: true}, not an auth error', async () => {
    const b = bridge(() => json({ error: { code: 'read_only_root', message: 'read only' } }, 403));
    expect(await savePage(b.client, 'pg_a', 'x', 'e1')).toEqual({ readOnly: true });
    expect(await createPage(b.client, { title: 't', root: 'research' })).toEqual({ readOnly: true });
    expect(await movePage(b.client, 'pg_a', { parentId: null })).toEqual({ readOnly: true });
    expect(await deletePage(b.client, 'pg_a')).toEqual({ readOnly: true });
  });

  it('a plain 401/403 still throws the auth error', async () => {
    for (const status of [401, 403]) {
      const b = bridge(() => json({ detail: 'revoked' }, status));
      await expect(savePage(b.client, 'pg_a', 'x', 'e1')).rejects.toMatchObject({ isAuth: true });
    }
  });

  it('movePage posts parent_id/index/root; move_cycle surfaces as a code', async () => {
    const b = bridge((url) => (url.endsWith('/move') ? json(PAGE) : json({}, 500)));
    await movePage(b.client, 'pg_a', { parentId: 'pg_b', index: 2 });
    expect(b.calls[0].url).toBe('https://box/wiki/pages/pg_a/move');
    expect(JSON.parse(b.calls[0].init.body)).toEqual({ parent_id: 'pg_b', index: 2 });
    await movePage(b.client, 'pg_a', { parentId: null, root: 'notes' });
    expect(JSON.parse(b.calls[1].init.body)).toEqual({ parent_id: null, root: 'notes' });

    const c = bridge(() => json({ error: { code: 'move_cycle' } }, 400));
    await expect(movePage(c.client, 'pg_a', { parentId: 'pg_child' })).rejects.toMatchObject({ serverCode: 'move_cycle' });
  });

  it('deletePage → DELETE, 204', async () => {
    const b = bridge(() => new Response(null, { status: 204 }));
    expect(await deletePage(b.client, 'pg_a')).toEqual({ ok: true });
    expect(b.calls[0].init.method).toBe('DELETE');
  });

  it('ids are URL-encoded', async () => {
    const b = bridge(() => json(PAGE));
    await getPage(b.client, 'pg_a/b');
    expect(b.calls[0].url).toBe('https://box/wiki/pages/pg_a%2Fb');
  });

  it('wikiStatus reads /health wiki.available; an older bridge without it counts as available', async () => {
    let health: unknown = { wiki: { available: false, reason: 'disabled' } };
    const b = bridge(() => json(health));
    expect(await wikiStatus(b.client)).toEqual({ available: false, reason: 'disabled' });
    health = {};
    expect(await wikiStatus(b.client)).toEqual({ available: true, reason: null });
  });
});

describe('deep link', () => {
  it('hermes://wiki/{id} → /wiki/{id}; bad ids go home; other paths pass through as null', () => {
    expect(routeForWikiPath('hermes://wiki/pg_Xb3k9QmT2vLp8sWz')).toBe('/wiki/pg_Xb3k9QmT2vLp8sWz');
    expect(routeForWikiPath('/wiki/ph_0123456789abcdef')).toBe('/wiki/ph_0123456789abcdef');
    expect(routeForWikiPath('wiki/ph_0123456789abcdef?x=1')).toBe('/wiki/ph_0123456789abcdef');
    expect(routeForWikiPath('hermes://wiki')).toBe('/wiki');
    expect(routeForWikiPath('hermes://wiki/')).toBe('/wiki');
    expect(routeForWikiPath('hermes://wiki/..%2Fsettings')).toBe('/');
    expect(routeForWikiPath('hermes://wiki/%E0%A4%A')).toBe('/');
    expect(routeForWikiPath('hermes://session/abc')).toBeNull();
    expect(routeForWikiPath('/wikipedia')).toBeNull();
  });
});

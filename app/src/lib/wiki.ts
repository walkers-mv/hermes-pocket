/**
 * Notes & wiki, Wave 1 (W1-A1): bridge client + lenient parsers.
 *
 * Wire contract (bridge side: bridge/README.md), roots in place:
 *   GET    /wiki/roots              → {items: [{id, title?, scope, writable, git?: {dirty}}]}
 *   GET    /wiki/tree?root=X        → {root, writable, items: [{id, title, order, updated_at, path, folder?, children}], count, sync_conflicts: [{path}]}
 *   GET    /wiki/pages/{id}         → {id, title, parent_id, root, body, etag, created_at, updated_at, path, writable}
 *   POST   /wiki/pages              {title, parent_id?, root, body?} → 201 page
 *   PUT    /wiki/pages/{id}         {body, title?} + If-Match → page | 409 {error:{code:stale}, etag} | 428
 *   POST   /wiki/pages/{id}/move    {parent_id, index?, root?} → page | 400 move_cycle
 *   DELETE /wiki/pages/{id}         → 204 (to the root's trash on the box)
 *   403 {error:{code:read_only_root}} on any write to a read-only root (research = ~/wiki)
 *   503 {error:{code:wiki_unavailable}}; /health → wiki: {available, reason}
 *
 * read_only_root is a 403 but never an auth failure: it is mapped here so no
 * caller can mistake it for "this device is not paired".
 * Titles, bodies and paths are content: nothing here logs them.
 */
import { ApiError, type BridgeClient } from './api';
import { localDate, parseTaskItems, type TaskItem } from './wikiReconcile';

export type WikiScope = 'personal' | 'household';
export type WikiRoot = { id: string; title: string; scope: WikiScope; writable: boolean; dirty: number | null };
export type WikiNode = {
  id: string;
  title: string;
  order: number | null;
  /** epoch s */
  updatedAt: number | null;
  /** Root-relative path on the box (used to resolve [[wikilinks]] by stem). */
  path: string | null;
  /** A directory with no page file of its own. */
  folder: boolean;
  children: WikiNode[];
};
export type WikiTree = { root: string; writable: boolean; items: WikiNode[]; count: number; conflicts: string[] };
export type WikiPage = {
  id: string;
  title: string;
  parentId: string | null;
  root: string;
  body: string;
  etag: string;
  createdAt: number | null;
  updatedAt: number | null;
  path: string | null;
  writable: boolean;
};

export type Unavailable = { unavailable: true };
export type ReadOnly = { readOnly: true };
export type Stale = { stale: true; etag: string | null; current: WikiPage | null };
export type SaveResult = { page: WikiPage } | Stale | ReadOnly | Unavailable;

type Client = Pick<BridgeClient, 'request'>;
type Json = Record<string, unknown>;

const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const epoch = (v: unknown): number | null => {
  const n = num(v);
  return n === null ? null : n > 1e12 ? Math.floor(n / 1000) : n;
};

export const ROOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Page ids are bridge-minted (`pg_…`) or derived (`ph_…`). */
export const PAGE_ID_RE = /^p[gh]_[A-Za-z0-9_-]{1,64}$/;

const MAX_DEPTH = 12;

export const isUnavailable = (v: unknown): v is Unavailable => obj(v).unavailable === true;
export const isReadOnly = (v: unknown): v is ReadOnly => obj(v).readOnly === true;
export const isStale = (v: unknown): v is Stale => obj(v).stale === true;

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** File stem of a root-relative path: `house/boiler.md` → `boiler`. */
export function stemOf(path: string | null): string | null {
  if (!path) return null;
  const base = path.split('/').filter(Boolean).pop() ?? '';
  const stem = base.replace(/\.md$/i, '');
  return stem || null;
}

export function parseRoots(raw: unknown): WikiRoot[] {
  const list = obj(raw).items;
  if (!Array.isArray(list)) return [];
  const out: WikiRoot[] = [];
  for (const r of list) {
    const o = obj(r);
    const id = str(o.id);
    if (!id || !ROOT_ID_RE.test(id)) continue;
    const dirty = num(obj(o.git).dirty);
    out.push({
      id,
      title: str(o.title) ?? capital(id),
      scope: o.scope === 'household' ? 'household' : 'personal',
      // Fail safe: a root is writable only when the bridge says so.
      writable: o.writable === true,
      dirty: dirty !== null && dirty >= 0 ? Math.floor(dirty) : null,
    });
  }
  return out;
}

function parseNode(raw: unknown, depth: number): WikiNode | null {
  const o = obj(raw);
  const id = str(o.id);
  if (!id) return null;
  const path = str(o.path);
  const kids = depth < MAX_DEPTH && Array.isArray(o.children) ? o.children : [];
  return {
    id,
    title: str(o.title) ?? stemOf(path) ?? id,
    order: num(o.order),
    updatedAt: epoch(o.updated_at),
    path,
    folder: o.folder === true,
    children: kids.map((c) => parseNode(c, depth + 1)).filter((n): n is WikiNode => n !== null),
  };
}

export function parseTree(raw: unknown, root: string): WikiTree {
  const o = obj(raw);
  const items = (Array.isArray(o.items) ? o.items : []).map((n) => parseNode(n, 0)).filter((n): n is WikiNode => n !== null);
  const conflicts = (Array.isArray(o.sync_conflicts) ? o.sync_conflicts : [])
    .map((c) => (typeof c === 'string' ? c : str(obj(c).path)))
    .filter((p): p is string => !!p);
  return {
    root: str(o.root) ?? root,
    writable: o.writable === true,
    items,
    count: num(o.count) ?? countNodes(items),
    conflicts,
  };
}

function countNodes(items: WikiNode[]): number {
  return items.reduce((n, i) => n + 1 + countNodes(i.children), 0);
}

export function parsePage(raw: unknown): WikiPage | null {
  const o = obj(raw);
  const id = str(o.id);
  const etag = str(o.etag);
  if (!id || !etag || typeof o.body !== 'string') return null;
  const path = str(o.path);
  return {
    id,
    title: str(o.title) ?? stemOf(path) ?? id,
    parentId: str(o.parent_id),
    root: str(o.root) ?? 'notes',
    body: o.body,
    etag,
    createdAt: epoch(o.created_at),
    updatedAt: epoch(o.updated_at),
    path,
    writable: o.writable === true,
  };
}

/**
 * The chat draft behind "Ask Hermes to edit" on a read-only page. The user
 * finishes the sentence and sends it; Hermes edits with its own file tools.
 */
export function askHermesDraft(page: Pick<WikiPage, 'title' | 'root' | 'path'>, rootTitle: string): string {
  const where = page.path ? ` (${page.root}/${page.path} on the box)` : '';
  return `Please edit the page “${page.title}” in my ${rootTitle} wiki${where}. Follow that wiki’s SCHEMA.md if it has one (front matter, index.md entry, log.md line). The change: `;
}

/** A short user-facing reason. ApiError messages are bridge status text, never page content. */
export function errorText(e: unknown): string {
  return e instanceof Error && e.message ? e.message : 'Something went wrong';
}

// ------------------------------------------------------------------ client

const page = (id: string) => `/wiki/pages/${encodeURIComponent(id)}`;

/** Map the two wiki-specific failures; everything else propagates. */
function failure(e: unknown): Unavailable | ReadOnly | null {
  if (!(e instanceof ApiError)) return null;
  if (e.status === 503) return { unavailable: true };
  if (e.status === 403 && (e.serverCode === 'read_only_root' || e.serverCode === 'read_only_page')) return { readOnly: true };
  return null;
}

async function call<T>(fn: () => Promise<T>): Promise<T | Unavailable | ReadOnly> {
  try {
    return await fn();
  } catch (e) {
    const f = failure(e);
    if (f) return f;
    throw e;
  }
}

function needPage(raw: unknown): WikiPage {
  const p = parsePage(raw);
  if (!p) throw new ApiError('Bridge returned a malformed page', null, 'bad_response');
  return p;
}

async function readCall<T>(fn: () => Promise<T>): Promise<T | Unavailable> {
  const out = await call(fn);
  // A read never hits read_only_root; if it somehow does, treat it as unavailable.
  return isReadOnly(out) ? { unavailable: true } : out;
}

export function getRoots(client: Client): Promise<WikiRoot[] | Unavailable> {
  return readCall(async () => parseRoots(await client.request('/wiki/roots')));
}

export function getTree(client: Client, root: string): Promise<WikiTree | Unavailable> {
  return readCall(async () => parseTree(await client.request(`/wiki/tree?root=${encodeURIComponent(root)}`), root));
}

export function getPage(client: Client, id: string): Promise<WikiPage | Unavailable> {
  return readCall(async () => needPage(await client.request(page(id))));
}

export function createPage(
  client: Client,
  input: { title: string; parentId?: string | null; root: string; body?: string },
): Promise<WikiPage | Unavailable | ReadOnly> {
  return call(async () =>
    needPage(
      await client.request('/wiki/pages', {
        method: 'POST',
        body: { title: input.title, parent_id: input.parentId ?? null, root: input.root, body: input.body ?? '' },
      }),
    ),
  );
}

export async function savePage(client: Client, id: string, body: string, etag: string, title?: string): Promise<SaveResult> {
  try {
    const raw = await client.request(page(id), {
      method: 'PUT',
      body: title !== undefined ? { body, title } : { body },
      headers: { 'If-Match': etag },
    });
    return { page: needPage(raw) };
  } catch (e) {
    const f = failure(e);
    if (f) return f;
    if (e instanceof ApiError && e.status === 409) {
      // The 409 body carries the box's etag, but the conflict sheet needs their text too: refetch.
      try {
        const current = needPage(await client.request(page(id)));
        return { stale: true, etag: current.etag, current };
      } catch {
        return { stale: true, etag: null, current: null };
      }
    }
    throw e;
  }
}

export function movePage(
  client: Client,
  id: string,
  to: { parentId: string | null; index?: number; root?: string },
): Promise<WikiPage | Unavailable | ReadOnly> {
  const body: Json = { parent_id: to.parentId };
  if (to.index !== undefined) body.index = to.index;
  if (to.root !== undefined) body.root = to.root;
  return call(async () => needPage(await client.request(`${page(id)}/move`, { method: 'POST', body })));
}

export function deletePage(client: Client, id: string): Promise<{ ok: true } | Unavailable | ReadOnly> {
  return call(async () => {
    await client.request(page(id), { method: 'DELETE' });
    return { ok: true as const };
  });
}

/** `/health` → `wiki: {available, reason}`. A bridge that predates the wiki reports nothing: the routes then decide. */
export async function wikiStatus(client: Client): Promise<{ available: boolean; reason: string | null }> {
  const w = obj(obj(await client.request('/health', { timeoutMs: 5_000 })).wiki);
  return { available: w.available !== false, reason: str(w.reason) };
}

/**
 * Deep link: hermes://wiki/{id} → /wiki/{id}; hermes://wiki → /wiki.
 * A bad id goes home; a path that isn't a wiki link → null (the caller tries the others).
 */
export function routeForWikiPath(path: string): string | null {
  const m = /^(?:hermes:\/\/|\/)?wiki(?:\/([^/?#]*))?\/?(?:[?#].*)?$/.exec(path);
  if (!m) return null;
  if (!m[1]) return '/wiki';
  let id: string;
  try {
    id = decodeURIComponent(m[1]);
  } catch {
    return '/';
  }
  return PAGE_ID_RE.test(id) ? `/wiki/${id}` : '/';
}

// ------------------------------------------------------------------ Wave 2

export type Moved = { moved: true };
export const isMoved = (v: unknown): v is Moved => obj(v).moved === true;

/**
 * POST /wiki/tasks/{key}/done {done, page_id} → 200 | 409 task_moved {page_id} | 403
 * read_only_root|read_only_page | 404 task_not_found. The bridge finds the line by key under
 * the page lock. page_id is ALWAYS sent (without it a moved task is a 404 after a bridge
 * restart). 409 and 404 both mean "open the page and tick it there".
 */
export function setTaskDone(client: Client, task: { key: string; pageId: string }, done: boolean): Promise<{ ok: true } | Moved | ReadOnly | Unavailable> {
  return call(async () => {
    try {
      await client.request(`/wiki/tasks/${encodeURIComponent(task.key)}/done`, { method: 'POST', body: { done, page_id: task.pageId } });
      return { ok: true as const };
    } catch (e) {
      if (e instanceof ApiError && (e.status === 409 || e.status === 404)) return { moved: true as const };
      throw e;
    }
  });
}

export type SearchHit = { id: string; root: string; title: string; path: string | null; snippet: string };
/** The bridge's bounds for q (outside them: 400). */
export const SEARCH_MIN = 2;
export const SEARCH_MAX = 200;
export const SEARCH_LIMIT = 50;

/** `{items: [{id, root, title, path, snippet}], count, truncated}` (`results` or a bare list accepted too). */
export function parseSearch(raw: unknown): SearchHit[] {
  const o = obj(raw);
  const list = Array.isArray(raw) ? raw : Array.isArray(o.items) ? o.items : Array.isArray(o.results) ? o.results : [];
  const out: SearchHit[] = [];
  for (const r of list) {
    const h = obj(r);
    const id = str(h.id);
    const root = str(h.root);
    if (!id || !root) continue;
    const path = str(h.path);
    out.push({ id, root, title: str(h.title) ?? stemOf(path) ?? id, path, snippet: typeof h.snippet === 'string' ? h.snippet.slice(0, 160) : '' });
  }
  return out;
}

/** GET /wiki/search?q&root?&limit — every root, research included, unless `root` is given. */
export function searchWiki(client: Client, q: string, opts: { root?: string; limit?: number } = {}): Promise<SearchHit[] | Unavailable> {
  const qs = [`q=${encodeURIComponent(q.trim().slice(0, SEARCH_MAX))}`, `limit=${Math.min(opts.limit ?? SEARCH_LIMIT, 200)}`];
  if (opts.root) qs.push(`root=${encodeURIComponent(opts.root)}`);
  return readCall(async () => parseSearch(await client.request(`/wiki/search?${qs.join('&')}`)));
}

// ------------------------------------------------------- RD Library agenda strip

/**
 * Open tasks due today (local date), for the Library agenda strip:
 * GET /wiki/tasks?from=<today>&to=<today>&open=1. Unavailable when the wiki is off.
 */
export function fetchTasksDueToday(client: Client, nowMs = Date.now()): Promise<TaskItem[] | Unavailable> {
  const today = localDate(nowMs);
  return readCall(async () => parseTaskItems(await client.request(`/wiki/tasks?from=${today}&to=${today}&open=1`)));
}

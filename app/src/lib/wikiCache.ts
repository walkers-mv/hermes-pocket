/**
 * Notes & wiki offline reading (Revision 2, item 5): the roots, each root's
 * tree and every opened page are kept on the phone, so the wiki reads (read-only,
 * "offline, last synced …") while the bridge is down. The bridge stays the
 * source of truth: every successful fetch overwrites the copy, nothing here is
 * ever written back. Pages are capped (least recently opened dropped first).
 */
import { cache } from './cache';
import type { WikiPage, WikiRoot, WikiTree } from './wiki';

export type Synced<T> = { value: T; syncedAt: number };
export const MAX_CACHED_PAGES = 200;

const now = () => Math.floor(Date.now() / 1000);
const wrap = <T>(value: T): Synced<T> => ({ value, syncedAt: now() });

export const wikiCache = {
  roots: () => cache.wiki<Synced<WikiRoot[]>>('roots:v1'),
  setRoots: (r: WikiRoot[]) => cache.setWiki('roots:v1', wrap(r)),
  tree: (root: string) => cache.wiki<Synced<WikiTree>>(`tree:v1:${root}`),
  setTree: (t: WikiTree) => cache.setWiki(`tree:v1:${t.root}`, wrap(t)),
  /** The root the tree screen showed last. */
  lastRoot: () => cache.wiki<string>('last-root:v1'),
  setLastRoot: (root: string) => cache.setWiki('last-root:v1', root),
  page: (id: string) => cache.wiki<Synced<WikiPage>>(`page:v1:${id}`),
  setPage: (p: WikiPage) => {
    cache.setWiki(`page:v1:${p.id}`, wrap(p));
    const order = [p.id, ...(cache.wiki<string[]>('pages:v1') ?? []).filter((id) => id !== p.id)];
    for (const old of order.slice(MAX_CACHED_PAGES)) cache.forgetWiki(`page:v1:${old}`);
    cache.setWiki('pages:v1', order.slice(0, MAX_CACHED_PAGES));
  },
  forgetPage: (id: string) => {
    cache.forgetWiki(`page:v1:${id}`);
    cache.setWiki('pages:v1', (cache.wiki<string[]>('pages:v1') ?? []).filter((x) => x !== id));
  },
};

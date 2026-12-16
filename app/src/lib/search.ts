/**
 * RD Library tab (C2): one search across artifacts, notes, skills and the agent docs,
 * and the "recently touched" grid.
 *
 *   B7 GET /search?q=<2..200>&types=artifact,note,skill,agent&limit=<≤50>
 *      → {items:[{type, id, title, snippet, updated_at, session_id?, root?, path?, url?,
 *                 url_expires_at?, thumb_url?, preview_text?}], truncated}
 *   B8 GET /library/recent?limit=<≤40>
 *      → {items:[{type: artifact|note|skill, id, title, preview, updated_at, session_id?,
 *                 root?, path?, url?, url_expires_at?, thumb_url?, preview_text?}]}
 *
 * Fallbacks on a bridge without them (404/405/501):
 *   search → GET /wiki/search for notes + a client-side filter of /library page 1,
 *            /agent/skills (or /skills) and /agent/memory;
 *   recent → artifacts from /library page 1 only (`partial: true`, the screen says why).
 * Signed URLs resolve against this bridge only (attachments.resolveSignedUrl).
 * Titles, snippets and queries are content: nothing here logs them.
 */
import type { BridgeClient } from './api';
import { fetchAgentMemory, fetchAgentSkills, routeMissing, DOC_TITLES, type AgentMemory, type DocKey } from './agent';
import { isUnsupportedRoute } from './approvals';
import { resolveSignedUrl } from './attachments';
import { fetchLibraryPage, kindText, type LibraryItem } from './library';
import type { Skill } from './protocol';
import { isUnavailable, searchWiki, SEARCH_MAX, SEARCH_MIN } from './wiki';

export type LibType = 'artifact' | 'note' | 'skill' | 'agent';
export const LIB_TYPES: readonly LibType[] = ['artifact', 'note', 'skill', 'agent'];
export const TYPE_LABEL: Record<LibType, string> = { artifact: 'Artifact', note: 'Note', skill: 'Skill', agent: 'Agent' };

export type LibEntry = {
  type: LibType;
  id: string;
  title: string;
  /** Search: the matching snippet. Recent: the note text / skill description / artifact text preview. */
  snippet: string;
  /** Epoch s. */
  updatedAt: number | null;
  sessionId: string | null;
  root: string | null;
  path: string | null;
  /** Absolute signed URL on this bridge, or null. */
  url: string | null;
  thumbUrl: string | null;
  /** B9 text preview for artifacts. */
  previewText: string | null;
  /** Artifact kind text ("Page", "Image", …) when known. */
  kind: string | null;
};

export const SEARCH_DEBOUNCE_MS = 300;
export const SEARCH_RESULT_LIMIT = 50;
export const RECENT_LIMIT = 12;

type Client = Pick<BridgeClient, 'request' | 'baseUrl'>;
type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
function epochSec(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.floor(v / 1000) : v;
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : Math.floor(t / 1000);
  }
  return null;
}
const isType = (v: unknown): v is LibType => typeof v === 'string' && (LIB_TYPES as readonly string[]).includes(v);
const signed = (baseUrl: string, v: unknown) => (typeof v === 'string' && v ? resolveSignedUrl(baseUrl, { url: v }) : null);

/** One B7/B8 item; null when it has no type/id. `snippetKey` = 'snippet' (B7) or 'preview' (B8). */
export function parseEntry(raw: unknown, baseUrl: string, snippetKey: 'snippet' | 'preview' = 'snippet'): LibEntry | null {
  const o = obj(raw);
  const id = str(o.id);
  if (!isType(o.type) || !id) return null;
  // An artifact's text preview: B9 preview_text, or B8's own `preview` when that's all it sent.
  const preview = str(o.preview_text) ?? (o.type === 'artifact' ? str(o.preview) : null);
  const snippet = str(o[snippetKey]) ?? str(o.snippet) ?? str(o.preview) ?? (o.type === 'artifact' ? preview : null) ?? '';
  return {
    type: o.type,
    id,
    title: str(o.title) ?? id,
    snippet: snippet.slice(0, 240),
    updatedAt: epochSec(o.updated_at),
    sessionId: str(o.session_id),
    root: str(o.root),
    path: str(o.path),
    url: signed(baseUrl, o.url),
    thumbUrl: signed(baseUrl, o.thumb_url),
    previewText: preview ? preview.slice(0, 200) : null,
    kind: str(o.mime) ? kindText({ kind: 'artifact', mime: (o.mime as string).toLowerCase() }) : null,
  };
}

export function parseEntries(raw: unknown, baseUrl: string, snippetKey: 'snippet' | 'preview'): { items: LibEntry[]; truncated: boolean } {
  const o = obj(raw);
  const list = Array.isArray(o.items) ? o.items : Array.isArray(o.data) ? o.data : [];
  const seen = new Set<string>();
  const items: LibEntry[] = [];
  for (const r of list) {
    const e = parseEntry(r, baseUrl, snippetKey);
    if (e && !seen.has(`${e.type}:${e.id}`)) {
      seen.add(`${e.type}:${e.id}`);
      items.push(e);
    }
  }
  return { items, truncated: o.truncated === true };
}

/** A /library row as an entry (fallbacks). */
export function entryFromLibrary(i: LibraryItem): LibEntry {
  return {
    type: 'artifact',
    id: i.id,
    title: i.title,
    snippet: i.previewText ?? '',
    updatedAt: i.createdAt,
    sessionId: i.sessionId,
    root: null,
    path: null,
    url: i.url,
    thumbUrl: i.thumbUrl,
    previewText: i.previewText ?? null,
    kind: kindText(i),
  };
}

/** Normalised query: trimmed, capped; null when too short to search. */
export function searchQuery(q: string): string | null {
  const t = q.trim().slice(0, SEARCH_MAX);
  return t.length >= SEARCH_MIN ? t : null;
}

// ------------------------------------------------------------------ fallback

export type FallbackSources = {
  library: LibraryItem[];
  skills: Skill[];
  memory: AgentMemory | null;
};

/** Page 1 of /library, the skills list and the agent docs; each part tolerant of failure. */
export async function loadFallbackSources(client: Client & Pick<BridgeClient, 'skills'>): Promise<FallbackSources> {
  const [library, skills, memory] = await Promise.all([
    fetchLibraryPage(client, 'pages').then(
      (p) => p.items,
      () => [] as LibraryItem[],
    ),
    fetchAgentSkills(client)
      .catch((e: unknown) => (routeMissing(e) ? client.skills() : Promise.reject(e)))
      .catch(() => [] as Skill[]),
    fetchAgentMemory(client).catch(() => null),
  ]);
  return { library, skills, memory };
}

/** ~120 chars around the first match (or the start). */
export function snippetAround(text: string, q: string, width = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const at = flat.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0 || flat.length <= width) return flat.slice(0, width);
  const start = Math.max(0, at - Math.floor((width - q.length) / 2));
  return `${start > 0 ? '…' : ''}${flat.slice(start, start + width)}${start + width < flat.length ? '…' : ''}`;
}

/** Client-side match of artifacts, skills and agent docs (notes come from /wiki/search). */
export function filterFallback(q: string, src: FallbackSources, types: readonly LibType[]): LibEntry[] {
  const needle = q.toLowerCase();
  const out: LibEntry[] = [];
  if (types.includes('artifact')) {
    for (const i of src.library) {
      if (i.title.toLowerCase().includes(needle) || (i.previewText ?? '').toLowerCase().includes(needle)) {
        const e = entryFromLibrary(i);
        out.push({ ...e, snippet: i.previewText ? snippetAround(i.previewText, q) : '' });
      }
    }
  }
  if (types.includes('skill')) {
    for (const s of src.skills) {
      if (s.name.toLowerCase().includes(needle) || (s.description ?? '').toLowerCase().includes(needle)) {
        out.push({ ...blank('skill', s.name, s.name), snippet: s.description ?? '' });
      }
    }
  }
  if (types.includes('agent') && src.memory) {
    for (const k of ['memory', 'user', 'persona'] as DocKey[]) {
      const doc = src.memory[k];
      if (doc && (doc.text.toLowerCase().includes(needle) || DOC_TITLES[k].toLowerCase().includes(needle))) {
        out.push({ ...blank('agent', k, DOC_TITLES[k]), snippet: snippetAround(doc.text, q), updatedAt: doc.mtime });
      }
    }
  }
  return out;
}

function blank(type: LibType, id: string, title: string): LibEntry {
  return { type, id, title, snippet: '', updatedAt: null, sessionId: null, root: null, path: null, url: null, thumbUrl: null, previewText: null, kind: null };
}

// ------------------------------------------------------------------ clients

/** Bridges that answered B7/B8 with "no such route": not asked again this app run. */
const noSearch = new WeakSet<object>();
const noRecent = new WeakSet<object>();

export type SearchResult = { items: LibEntry[]; truncated: boolean; fallback: boolean };

/**
 * B7, or the fallback on an older bridge. `sources` is called at most once per
 * screen (the caller memoises it) for the fallback's client-side part.
 */
export async function searchLibrary(
  client: Client,
  q: string,
  types: readonly LibType[],
  sources: () => Promise<FallbackSources>,
): Promise<SearchResult> {
  const query = searchQuery(q);
  if (!query || types.length === 0) return { items: [], truncated: false, fallback: false };
  if (!noSearch.has(client)) {
    try {
      const raw = await client.request(
        `/search?q=${encodeURIComponent(query)}&types=${types.join(',')}&limit=${SEARCH_RESULT_LIMIT}`,
        { timeoutMs: 10_000 },
      );
      const { items, truncated } = parseEntries(raw, client.baseUrl, 'snippet');
      return { items: items.filter((i) => types.includes(i.type)), truncated, fallback: false };
    } catch (e) {
      if (!isUnsupportedRoute(e)) throw e;
      noSearch.add(client);
    }
  }
  const [notes, src] = await Promise.all([
    types.includes('note')
      ? searchWiki(client, query, { limit: SEARCH_RESULT_LIMIT }).catch(() => [] as const)
      : Promise.resolve([] as const),
    types.some((t) => t !== 'note') ? sources() : Promise.resolve<FallbackSources>({ library: [], skills: [], memory: null }),
  ]);
  const noteItems: LibEntry[] = isUnavailable(notes)
    ? []
    : notes.map((h) => ({ ...blank('note', h.id, h.title), snippet: h.snippet, root: h.root, path: h.path }));
  return { items: [...noteItems, ...filterFallback(query, src, types)], truncated: false, fallback: true };
}

export type RecentResult = { items: LibEntry[]; partial: boolean };

/** B8 newest first; on an older bridge, artifacts from /library only (`partial`). */
export async function fetchRecent(client: Client, limit = RECENT_LIMIT): Promise<RecentResult> {
  if (!noRecent.has(client)) {
    try {
      const { items } = parseEntries(await client.request(`/library/recent?limit=${Math.min(40, limit)}`), client.baseUrl, 'preview');
      return {
        items: items
          .filter((i) => i.type !== 'agent')
          .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
          .slice(0, limit),
        partial: false,
      };
    } catch (e) {
      if (!isUnsupportedRoute(e)) throw e;
      noRecent.add(client);
    }
  }
  const page = await fetchLibraryPage(client, 'pages', null, limit);
  return { items: page.items.map(entryFromLibrary), partial: true };
}

/** For tests: forget which bridges lacked B7/B8. */
export function resetRouteMemo(client: object): void {
  noSearch.delete(client);
  noRecent.delete(client);
}

// ------------------------------------------------------------------ routing

/** Where an entry opens: artifact viewer, wiki page, skills list, agent doc. */
export function hrefFor(e: Pick<LibEntry, 'type' | 'id'>):
  | { pathname: '/artifact/[id]'; params: { id: string } }
  | { pathname: '/wiki/[id]'; params: { id: string } }
  | { pathname: '/agent/doc'; params: { which: string } }
  | '/agent/skills' {
  switch (e.type) {
    case 'artifact':
      return { pathname: '/artifact/[id]', params: { id: e.id } };
    case 'note':
      return { pathname: '/wiki/[id]', params: { id: e.id } };
    case 'agent':
      return { pathname: '/agent/doc', params: { which: e.id } };
    case 'skill':
    default:
      return '/agent/skills';
  }
}

/**
 * W3b-A Library tabs: Pages / Files / Images / Pinned.
 *
 * Bridge contract (W3b-B; bridge side: bridge/README.md):
 *   GET    /library?tab=pages|files|images|pinned&limit&cursor
 *          → {items: [{id, kind: artifact|upload, title, mime, size, created_at,
 *                      session_id, thumb_url?, url, pinned}], next_cursor: string|null}
 *          pages = artifacts, files = uploads, images = image uploads + image artifacts
 *   PUT    /library/{kind}/{id}/pin  → 204 (idempotent); 404 unknown item
 *   DELETE /library/{kind}/{id}/pin  → 204 (idempotent); 404 unknown item
 * thumb_url / url are signed, bridge-relative (as for uploads today).
 *
 * An older bridge (no /library) keeps the 1.7.0 client-side scan for Pages;
 * see lib/artifacts.ts and the screen. Never logs titles or names.
 */
import type { BridgeClient } from './api';
import { displayName, kindLabel, type LibraryArtifact } from './artifacts';
import { resolveSignedUrl } from './attachments';

export const LIBRARY_TABS = ['pages', 'files', 'images', 'pinned'] as const;
export type LibraryTab = (typeof LIBRARY_TABS)[number];
export const TAB_LABELS: Record<LibraryTab, string> = { pages: 'Pages', files: 'Files', images: 'Images', pinned: 'Pinned' };
export const isLibraryTab = (v: unknown): v is LibraryTab => (LIBRARY_TABS as readonly unknown[]).includes(v);

export const LIBRARY_PAGE_SIZE = 50;

export type LibraryItem = {
  id: string;
  kind: 'artifact' | 'upload';
  title: string;
  mime: string | null;
  size: number | null;
  /** epoch s */
  createdAt: number | null;
  sessionId: string | null;
  /** Absolute signed URL, or null. */
  thumbUrl: string | null;
  url: string | null;
  pinned: boolean;
  /** RD-B9: ≤200 chars of the artifact's text (tags/scripts stripped by the bridge); null/absent on an older bridge. */
  previewText?: string | null;
};

export type LibraryPage = { items: LibraryItem[]; nextCursor: string | null };

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

function epochSec(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.floor(v / 1000) : v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : Math.floor(t / 1000);
  }
  return null;
}

const signed = (baseUrl: string, v: unknown) => (typeof v === 'string' ? resolveSignedUrl(baseUrl, { url: v }) : null);

export function parseLibraryItem(raw: unknown, baseUrl: string): LibraryItem | null {
  const o = obj(raw);
  const id = str(o.id);
  const kind = o.kind === 'artifact' || o.kind === 'upload' ? o.kind : null;
  if (!id || !kind) return null;
  return {
    id,
    kind,
    title: str(o.title) ?? id,
    mime: str(o.mime)?.toLowerCase() ?? null,
    size: typeof o.size === 'number' && o.size >= 0 ? o.size : null,
    createdAt: epochSec(o.created_at),
    sessionId: str(o.session_id),
    thumbUrl: signed(baseUrl, o.thumb_url),
    url: signed(baseUrl, o.url),
    pinned: o.pinned === true,
    previewText: typeof o.preview_text === 'string' && o.preview_text.trim() ? o.preview_text.trim().slice(0, 200) : null,
  };
}

export function parseLibraryPage(raw: unknown, baseUrl: string): LibraryPage {
  const o = obj(raw);
  const list = Array.isArray(o.items) ? o.items : Array.isArray(o.data) ? o.data : [];
  const items = list.map((x) => parseLibraryItem(x, baseUrl)).filter((x): x is LibraryItem => x !== null);
  return { items, nextCursor: str(o.next_cursor) };
}

type Client = Pick<BridgeClient, 'request' | 'baseUrl'>;

export async function fetchLibraryPage(
  client: Client,
  tab: LibraryTab,
  cursor: string | null = null,
  limit = LIBRARY_PAGE_SIZE,
): Promise<LibraryPage> {
  const q = `tab=${tab}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
  return parseLibraryPage(await client.request(`/library?${q}`), client.baseUrl);
}

export async function setPinned(client: Pick<BridgeClient, 'request'>, item: Pick<LibraryItem, 'kind' | 'id'>, pinned: boolean): Promise<void> {
  await client.request(`/library/${item.kind}/${encodeURIComponent(item.id)}/pin`, { method: pinned ? 'PUT' : 'DELETE' });
}

/** Append a page, deduping by kind+id (a cursor page can overlap after a new item lands). */
export function appendPage(prev: LibraryItem[], next: LibraryItem[]): LibraryItem[] {
  const seen = new Set(prev.map((i) => `${i.kind}:${i.id}`));
  return [...prev, ...next.filter((i) => !seen.has(`${i.kind}:${i.id}`))];
}

/**
 * Optimistic pin toggle across the loaded tabs: flips `pinned` everywhere the
 * item appears, and adds it to / removes it from the Pinned list.
 */
export function applyPin(
  tabs: Partial<Record<LibraryTab, LibraryItem[]>>,
  item: LibraryItem,
  pinned: boolean,
): Partial<Record<LibraryTab, LibraryItem[]>> {
  const same = (i: LibraryItem) => i.kind === item.kind && i.id === item.id;
  const out: Partial<Record<LibraryTab, LibraryItem[]>> = {};
  for (const t of LIBRARY_TABS) {
    const list = tabs[t];
    if (!list) continue;
    if (t === 'pinned') {
      const rest = list.filter((i) => !same(i));
      out[t] = pinned ? [{ ...item, pinned: true }, ...rest] : rest;
    } else {
      out[t] = list.map((i) => (same(i) ? { ...i, pinned } : i));
    }
  }
  return out;
}

export const isImage = (i: Pick<LibraryItem, 'mime'>) => !!i.mime && i.mime.startsWith('image/');

/** How a row opens: an artifact in the locked-down viewer, an upload in the system viewer. */
export type OpenPlan = { kind: 'artifact'; id: string } | { kind: 'external'; url: string } | { kind: 'upload'; id: string };
export function openPlan(i: LibraryItem): OpenPlan {
  if (i.kind === 'artifact') return { kind: 'artifact', id: i.id };
  return i.url ? { kind: 'external', url: i.url } : { kind: 'upload', id: i.id };
}

/** 1.7.0 scan rows shown as library items (Pages on an older bridge). */
export function legacyItems(list: LibraryArtifact[]): LibraryItem[] {
  return list.map((a) => ({
    id: a.id,
    kind: 'artifact',
    title: displayName(a),
    mime: kindLabel(a) === 'HTML' ? 'text/html' : null,
    size: a.size,
    createdAt: a.modifiedAt ?? a.mentionedAt,
    sessionId: a.sessionId,
    thumbUrl: null,
    url: null,
    pinned: false,
    previewText: null,
  }));
}


/** "Page", "Image", "PDF", "File". */
export function kindText(i: Pick<LibraryItem, 'kind' | 'mime'>): string {
  if (isImage(i)) return 'Image';
  if (i.kind === 'artifact' && (!i.mime || i.mime === 'text/html')) return 'Page';
  const sub = i.mime?.split('/')[1]?.split(/[+;.-]/)[0];
  if (!sub) return 'File';
  return sub === 'plain' ? 'Text' : sub === 'markdown' ? 'Markdown' : sub.toUpperCase();
}

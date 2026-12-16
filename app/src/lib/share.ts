/**
 * W3b-A entry points: the Android share target (C4) and launcher icon shortcuts.
 *
 * Share: expo-share-intent hands the app text / a link / files. We turn that into
 * a SharePayload, park it in memory under a one-time key, and open the /share
 * picker ("New chat" / "Continue <last chat>"). Text goes into the composer as
 * a draft (the user sends it); files are handed to the composer, which uploads
 * them through the normal W2 path (checkFile → POST /sessions/{id}/uploads).
 * Nothing is sent and nothing is written to disk here.
 *
 * Shortcuts: static shortcuts (plugins/withAndroidShortcuts.js) open
 * hermes://shortcut/<name>; routeForEntryPath maps those to screens. All of them
 * land inside the paired guard in _layout.tsx, so an unpaired phone sees Pair.
 *
 * Never logs shared text, file names or paths.
 */
import type { PickedFile } from './attachments';
import type { Session } from './protocol';

/** The parts of expo-share-intent's ShareIntent we read (kept local so tests needn't load the module). */
export type RawShareIntent = {
  text?: string | null;
  webUrl?: string | null;
  files?: readonly { path?: string | null; mimeType?: string | null; fileName?: string | null; size?: number | null }[] | null;
  meta?: { title?: string | null } | null;
};

export type ShareKind = 'text' | 'link' | 'image' | 'file';
export type SharePayload = { kind: ShareKind; text: string | null; files: PickedFile[] };

/** Cap on what goes in the composer; a share of a whole document as text shouldn't freeze the input. */
export const MAX_SHARED_TEXT = 20_000;

export function payloadFromIntent(raw: RawShareIntent | null | undefined): SharePayload | null {
  if (!raw) return null;
  const files: PickedFile[] = [];
  (raw.files ?? []).forEach((f, i) => {
    if (!f?.path) return;
    const mime = f.mimeType ?? null;
    const ext = mime?.split('/')[1]?.split(/[+;]/)[0] ?? 'bin';
    files.push({
      uri: f.path,
      name: f.fileName || `shared-${i + 1}.${ext}`,
      mime,
      size: typeof f.size === 'number' ? f.size : null,
      source: 'file',
    });
  });
  let text = typeof raw.text === 'string' ? raw.text.trim() : '';
  const url = typeof raw.webUrl === 'string' ? raw.webUrl : null;
  if (!text && url) text = url;
  const title = raw.meta?.title?.trim();
  if (text && url && title && !text.includes(title)) text = `${title}\n${text}`;
  if (text.length > MAX_SHARED_TEXT) text = text.slice(0, MAX_SHARED_TEXT);
  if (files.length) {
    const allImages = files.every((f) => (f.mime ?? '').startsWith('image/'));
    return { kind: allImages ? 'image' : 'file', text: text || null, files };
  }
  if (!text) return null;
  return { kind: url ? 'link' : 'text', text, files: [] };
}

// ------------------------------------------------------- one-time hand-off

const pending = new Map<string, SharePayload>();
let counter = 0;

export function stashShare(p: SharePayload): string {
  // Only the newest share matters; drop older unclaimed ones.
  pending.clear();
  const key = `sh${Date.now().toString(36)}${(counter++).toString(36)}`;
  pending.set(key, p);
  return key;
}
export const peekShare = (key: string | undefined | null): SharePayload | null => (key ? (pending.get(key) ?? null) : null);
/** The chat screen takes the share once (text → draft, files → composer); later calls get null. */
export function takeShare(key: string | undefined | null): SharePayload | null {
  const p = peekShare(key);
  if (p) pending.delete(key!);
  return p;
}
export const dropShare = (key: string | undefined | null) => {
  if (key) pending.delete(key);
};

// -------------------------------------------------------------- the picker

type MaybeChat = Session & { temporary?: boolean; archived?: boolean };

/** The chat "Continue" offers: the most recently active cached chat that isn't temporary or archived. */
export function lastChat(sessions: MaybeChat[]): MaybeChat | null {
  let best: MaybeChat | null = null;
  for (const s of sessions) {
    if (s.temporary || s.archived) continue;
    if (!best || (s.lastActive ?? 0) > (best.lastActive ?? 0)) best = s;
  }
  return best;
}

export type ShareChoice = 'new' | 'continue';

/**
 * Route params for the chat a share opens in. Only the one-time key travels in
 * the route; the text and file URIs stay in memory (takeShare).
 */
export function chatParamsForShare(session: Pick<Session, 'id' | 'title'>, key: string): { id: string; title: string; share: string } {
  return { id: session.id, title: session.title ?? '', share: key };
}

export function shareSummary(p: SharePayload): string {
  const n = p.files.length;
  switch (p.kind) {
    case 'link':
      return 'A link';
    case 'text':
      return 'Some text';
    case 'image':
      return n === 1 ? 'An image' : `${n} images`;
    case 'file':
      return n === 1 ? 'A file' : `${n} files`;
  }
}

// --------------------------------------------------------------- shortcuts

export const SHORTCUTS = [
  { id: 'new_chat', label: 'New chat', path: 'shortcut/new' },
  { id: 'temporary_chat', label: 'Temporary chat', path: 'shortcut/temporary' },
  { id: 'inbox', label: 'Inbox', path: 'shortcut/inbox' },
  { id: 'scheduled', label: 'Scheduled', path: 'shortcut/scheduled' },
] as const;

const SHORTCUT_ROUTES: Record<string, string> = {
  new: '/start?kind=new',
  temporary: '/start?kind=temporary',
  inbox: '/inbox',
  scheduled: '/jobs',
  // RD shell: the Work tab.
  work: '/work',
  // Launcher lane (app/launcher.tsx): the launcher, and the launcher straight into voice.
  launcher: '/launcher',
  voice: '/launcher?voice=1',
};

/**
 * hermes://shortcut/<name> (or /shortcut/<name>) → a route; an unknown name goes
 * home. Returns null for any other path so the caller's other rules apply.
 */
export function routeForEntryPath(path: string): string | null {
  const m = /^(?:hermes:\/\/|\/)?shortcut(?:\/([^/?#]*))?\/?(?:[?#].*)?$/.exec(path);
  if (!m) return null;
  return SHORTCUT_ROUTES[m[1] ?? ''] ?? '/';
}

type RouterLike = {
  canGoBack(): boolean;
  replace(href: unknown): void;
  push(href: unknown): void;
};

/**
 * Open a chat from an entry screen (/share, /start), replacing it. A shortcut or
 * share that cold-started the app has nothing underneath, so the chat list goes
 * in first: Back then lands on the list instead of leaving the app.
 */
export function openChatFromEntry(router: RouterLike, params: Record<string, string>): void {
  const href = { pathname: '/session/[id]', params };
  if (router.canGoBack()) {
    router.replace(href);
  } else {
    router.replace('/');
    router.push(href);
  }
}

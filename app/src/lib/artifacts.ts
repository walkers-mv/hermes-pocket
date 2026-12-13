/**
 * A2 — artifact library, built client-side from routes that already exist.
 *
 * The bridge has no `GET /artifacts` list yet, so the library is assembled from
 * the `artifacts` envelope the bridge adds to assistant messages: list the most
 * recent sessions, fetch each one's history, collect every artifact reference,
 * dedupe by id, newest first. A session that fails to load is reported, never
 * fatal: the rest of the library still shows (and its last good scan is reused).
 *
 * Scans are per session and keyed by `lastActive`, so a refresh only refetches
 * chats that changed since the last scan (unless forced by pull-to-refresh).
 */
import type { ArtifactRef, Message, Session } from './protocol';

export type LibraryArtifact = ArtifactRef & {
  /** The newest chat that links it. */
  sessionId: string;
  sessionTitle: string | null;
  /** When that message was written (epoch s), the fallback sort key. */
  mentionedAt: number | null;
};

export type SessionScan = {
  sessionId: string;
  lastActive: number | null;
  artifacts: LibraryArtifact[];
};

export type Library = {
  /** Deduped, newest first. */
  artifacts: LibraryArtifact[];
  scans: Record<string, SessionScan>;
  /** Sessions whose history couldn't be fetched this time. */
  failed: { id: string; title: string | null }[];
  /** How many sessions were looked at. */
  scanned: number;
  /** Wall-clock ms of this load. */
  updatedAt: number;
};

/** Every artifact referenced by one session's messages (may contain repeats; the merge dedupes). */
export function artifactsFromMessages(session: Pick<Session, 'id' | 'title'>, messages: Message[]): LibraryArtifact[] {
  const out: LibraryArtifact[] = [];
  for (const m of messages) {
    for (const a of m.artifacts ?? []) {
      out.push({ ...a, sessionId: session.id, sessionTitle: session.title, mentionedAt: m.timestamp });
    }
  }
  return out;
}

const sortKey = (a: LibraryArtifact) => a.modifiedAt ?? a.mentionedAt ?? 0;

/**
 * Dedupe by artifact id and sort newest first. For a repeated id the entry with
 * the newest file time wins (then the latest mention), so the row points at the
 * chat that last touched it.
 */
export function mergeArtifacts(lists: LibraryArtifact[][]): LibraryArtifact[] {
  const byId = new Map<string, LibraryArtifact>();
  for (const list of lists) {
    for (const a of list) {
      const prev = byId.get(a.id);
      if (
        !prev ||
        sortKey(a) > sortKey(prev) ||
        (sortKey(a) === sortKey(prev) && (a.mentionedAt ?? 0) > (prev.mentionedAt ?? 0))
      ) {
        byId.set(a.id, a);
      }
    }
  }
  return [...byId.values()].sort((a, b) => sortKey(b) - sortKey(a) || a.name.localeCompare(b.name));
}

export type SessionResult =
  | { session: Session; messages: Message[] }
  | { session: Session; error: unknown }
  /** Unchanged since the last scan: not refetched. */
  | { session: Session; reuse: SessionScan };

/** Pure: turn per-session fetch results (plus any earlier scans) into a Library. */
export function collectArtifacts(
  results: SessionResult[],
  previous: Record<string, SessionScan> = {},
  now = Date.now(),
): Library {
  const scans: Record<string, SessionScan> = {};
  const failed: Library['failed'] = [];
  for (const r of results) {
    const id = r.session.id;
    if ('reuse' in r) {
      scans[id] = r.reuse;
    } else if ('messages' in r) {
      scans[id] = { sessionId: id, lastActive: r.session.lastActive, artifacts: artifactsFromMessages(r.session, r.messages) };
    } else {
      failed.push({ id, title: r.session.title });
      // Keep the last good scan so one flaky chat doesn't make artifacts vanish,
      // but mark it stale (lastActive null) so the next load retries it.
      if (previous[id]) scans[id] = { ...previous[id], lastActive: null };
    }
  }
  return {
    artifacts: mergeArtifacts(Object.values(scans).map((s) => s.artifacts)),
    scans,
    failed,
    scanned: results.length,
    updatedAt: now,
  };
}

type LibraryClient = {
  listSessions(limit?: number, offset?: number): Promise<{ sessions: Session[] }>;
  messages(id: string): Promise<Message[]>;
};

/** Run `fn` over `items` with at most `limit` in flight; results in input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export const LIBRARY_SESSION_LIMIT = 20;

/**
 * Fetch the library. Throws only if the session list itself can't be fetched
 * (the caller keeps showing its cached library); per-session errors land in
 * `failed`. With `force` false, sessions whose `lastActive` matches the previous
 * scan are not refetched.
 */
export async function loadLibrary(
  client: LibraryClient,
  opts: { previous?: Library | null; force?: boolean; sessionLimit?: number; concurrency?: number; now?: () => number } = {},
): Promise<Library> {
  const { previous = null, force = false, sessionLimit = LIBRARY_SESSION_LIMIT, concurrency = 4, now = Date.now } = opts;
  const { sessions } = await client.listSessions(sessionLimit);
  const recent = sessions.slice(0, sessionLimit);
  const prevScans = previous?.scans ?? {};
  const results = await mapLimit(recent, concurrency, async (session): Promise<SessionResult> => {
    const prev = prevScans[session.id];
    if (!force && prev && prev.lastActive !== null && prev.lastActive === session.lastActive) {
      return { session, reuse: prev };
    }
    try {
      return { session, messages: await client.messages(session.id) };
    } catch (error) {
      return { session, error };
    }
  });
  return collectArtifacts(results, prevScans, now());
}

/** "HTML", "Folder", "PDF", "File". */
export function kindLabel(a: Pick<ArtifactRef, 'kind' | 'name'>): string {
  if (a.kind === 'dir') return 'Folder';
  const ext = /\.([a-z0-9]{1,5})$/i.exec(a.name)?.[1];
  if (!ext) return 'File';
  return /^html?$/i.test(ext) ? 'HTML' : ext.toUpperCase();
}

/** "812 B", "4.2 KB", "12 KB", "3.1 MB". */
export function formatBytes(n: number | null): string {
  if (n === null || n < 0) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v < 10 ? (Math.floor(v * 10) / 10).toFixed(1) : Math.round(v)} ${units[u]}`;
}

/** Display name: the artifact id without a trailing .html. */
export const displayName = (a: Pick<ArtifactRef, 'name'>) => a.name.replace(/\.html?$/i, '');

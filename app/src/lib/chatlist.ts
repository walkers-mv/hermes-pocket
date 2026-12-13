/**
 * Chat list v2 (Wave 1, artboard 1): filters, pin/archive, background runs,
 * the Inbox unread badge. Wire shapes for the W1-B bridge routes live here:
 *
 *   GET    /sessions?limit&offset&filter=all|pinned|cron|archived
 *          → sessions with `pinned`, `archived`, `display_title`
 *   PUT    /sessions/{id}/pin      DELETE /sessions/{id}/pin
 *   PUT    /sessions/{id}/archive  DELETE /sessions/{id}/archive
 *   GET    /runs?active=1 → [{session_id, run_id, started_at, detached, last_seq}]
 *   GET    /notifications?limit=N → {data: [{read_at, ...}], has_more}
 *
 * The server filters too, but `visibleChats` applies the same rules locally,
 * so an older bridge that ignores `?filter=` (and sends no flags) still shows
 * a correct list, and an optimistic pin/archive moves the row at once.
 * Never logs or stores anything beyond what the list already shows.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, type BridgeClient } from './api';
import { parseSession, type Session } from './protocol';

export type ChatFilter = 'all' | 'pinned' | 'cron' | 'archived';

export const CHAT_FILTERS: { key: ChatFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'pinned', label: 'Pinned' },
  { key: 'cron', label: 'From cron' },
  { key: 'archived', label: 'Archived' },
];

export type ChatSession = Session & {
  pinned: boolean;
  archived: boolean;
  /** Bridge-computed: the title, or the first user message cut to 60 chars. */
  displayTitle: string | null;
  /** W3 temporary chat (lib/temporary.ts): deleted on close or at `expiresAt` (epoch seconds). */
  temporary: boolean;
  expiresAt: number | null;
};

export type ActiveRun = {
  sessionId: string;
  runId: string;
  startedAt: number | null;
  /** No phone is reading it right now (the bridge keeps pumping into its buffer). */
  detached: boolean;
  lastSeq: number | null;
};

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const listOf = (raw: unknown): unknown[] => {
  if (Array.isArray(raw)) return raw;
  const o = obj(raw);
  return Array.isArray(o.data) ? o.data : Array.isArray(o.sessions) ? o.sessions : Array.isArray(o.runs) ? o.runs : [];
};

export function parseChatSession(raw: unknown): ChatSession | null {
  const base = parseSession(raw);
  if (!base) return null;
  const s = obj(obj(raw).session ?? raw);
  const temporary = s.temporary === true;
  return {
    ...base,
    pinned: s.pinned === true,
    archived: s.archived === true,
    displayTitle: str(s.display_title),
    temporary,
    expiresAt: temporary ? num(s.expires_at) : null,
  };
}

export function parseChatList(raw: unknown): { sessions: ChatSession[]; hasMore: boolean } {
  return {
    sessions: listOf(raw).map(parseChatSession).filter((s): s is ChatSession => s !== null),
    hasMore: obj(raw).has_more === true,
  };
}

/** Lift a cached `Session` (1.4.0 cache, no flags) to a ChatSession. */
export function asChatSession(s: Session | ChatSession): ChatSession {
  const c = s as Partial<ChatSession>;
  return {
    ...s,
    pinned: c.pinned === true,
    archived: c.archived === true,
    displayTitle: c.displayTitle ?? null,
    temporary: c.temporary === true,
    expiresAt: c.temporary === true ? (c.expiresAt ?? null) : null,
  };
}

export function parseActiveRuns(raw: unknown): ActiveRun[] {
  const out: ActiveRun[] = [];
  for (const r of listOf(raw)) {
    const o = obj(r);
    const sessionId = str(o.session_id);
    const runId = str(o.run_id);
    if (!sessionId || !runId) continue;
    out.push({ sessionId, runId, startedAt: num(o.started_at), detached: o.detached === true, lastSeq: num(o.last_seq) });
  }
  return out;
}

/** Unread = not read (dismissed ones are already left out by the bridge). */
export function parseUnread(raw: unknown): { count: number; more: boolean } {
  const items = listOf(raw);
  const count = items.filter((n) => obj(n).read_at === null || obj(n).read_at === undefined).length;
  // Only "more" if the page was full of unread and there are further pages.
  return { count, more: obj(raw).has_more === true && count === items.length };
}

export const UNREAD_PAGE = 50;

export function badgeText(u: { count: number; more: boolean } | null): string | null {
  if (!u || u.count === 0) return null;
  if (u.more || u.count > 99) return u.more ? `${u.count}+` : '99+';
  return String(u.count);
}

// ------------------------------------------------------------- list logic

/** Background machinery, not conversations the user had. */
const HIDDEN_SOURCES = new Set(['cron', 'subagent']);
export const isCron = (s: Session) => s.source === 'cron' || s.id.startsWith('cron_');

export function chatTitle(s: Pick<ChatSession, 'title' | 'displayTitle'>): string {
  return s.title || s.displayTitle || 'Untitled';
}

export function matchesFilter(s: ChatSession, filter: ChatFilter): boolean {
  switch (filter) {
    case 'all':
      return !s.archived && !isCron(s) && !(s.source !== null && HIDDEN_SOURCES.has(s.source));
    case 'pinned':
      return s.pinned && !s.archived && s.source !== 'subagent';
    case 'cron':
      return isCron(s) && !s.archived;
    case 'archived':
      return s.archived && s.source !== 'subagent';
  }
}

export function matchesQuery(s: ChatSession, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [s.title, s.displayTitle, s.preview].some((f) => (f ?? '').toLowerCase().includes(q));
}

/** Filter, search, then pinned first; each group newest first. */
export function visibleChats(sessions: ChatSession[], filter: ChatFilter, query = ''): ChatSession[] {
  return sessions
    .filter((s) => matchesFilter(s, filter) && matchesQuery(s, query))
    .map((s, i) => ({ s, i }))
    .sort((a, b) => {
      if (a.s.pinned !== b.s.pinned) return a.s.pinned ? -1 : 1;
      const d = (b.s.lastActive ?? 0) - (a.s.lastActive ?? 0);
      return d !== 0 ? d : a.i - b.i;
    })
    .map(({ s }) => s);
}

export function emptyText(filter: ChatFilter, searching: boolean): string {
  if (searching) return 'No chats match.';
  switch (filter) {
    case 'all':
      return 'No chats yet. Start one below.';
    case 'pinned':
      return 'Nothing pinned. Swipe a chat right to pin it.';
    case 'cron':
      return 'No scheduled-job runs yet.';
    case 'archived':
      return 'Nothing archived. Swipe a chat left to archive it.';
  }
}

// ------------------------------------------------------------------ client

export class ChatListApi {
  constructor(private readonly client: Pick<BridgeClient, 'request'>) {}

  async list(filter: ChatFilter, limit = 100): Promise<{ sessions: ChatSession[]; hasMore: boolean }> {
    return parseChatList(await this.client.request(`/sessions?limit=${limit}&offset=0&filter=${filter}`));
  }

  async setFlag(id: string, flag: 'pinned' | 'archived', on: boolean): Promise<void> {
    const route = flag === 'pinned' ? 'pin' : 'archive';
    await this.client.request(`/sessions/${encodeURIComponent(id)}/${route}`, { method: on ? 'PUT' : 'DELETE' });
  }

  async activeRuns(): Promise<ActiveRun[]> {
    return parseActiveRuns(await this.client.request('/runs?active=1', { timeoutMs: 8_000 }));
  }

  async unread(): Promise<{ count: number; more: boolean }> {
    return parseUnread(await this.client.request(`/notifications?limit=${UNREAD_PAGE}`, { timeoutMs: 8_000 }));
  }
}

/** The in-flight run of one chat, or null (none, or a bridge without GET /runs). */
export async function activeRunFor(client: Pick<BridgeClient, 'request'>, sessionId: string): Promise<ActiveRun | null> {
  const runs = await new ChatListApi(client).activeRuns();
  return runs.find((r) => r.sessionId === sessionId) ?? null;
}

/** A bridge that predates the route: plain 404 / 405 / 501, not a proxied error. */
export const isUnsupported = (e: unknown): boolean =>
  e instanceof ApiError && (e.status === 405 || e.status === 501 || (e.status === 404 && (e.serverCode === null || e.message === 'Not Found')));

// ------------------------------------------------------ optimistic flags

type Update = (fn: (prev: ChatSession[]) => ChatSession[]) => void;

/**
 * Pin/archive: flip the row at once, call the bridge, and put the flag back if
 * the call fails. Only the newest change to a (row, flag) may roll back, so a
 * slow failure can't undo a later toggle (e.g. a quick Undo).
 */
export class FlagMutator {
  private gen = new Map<string, number>();
  constructor(
    private readonly update: Update,
    private readonly call: (id: string, flag: 'pinned' | 'archived', on: boolean) => Promise<void>,
  ) {}

  async set(id: string, flag: 'pinned' | 'archived', on: boolean): Promise<{ ok: true } | { ok: false; error: unknown }> {
    const key = `${flag}:${id}`;
    const mine = (this.gen.get(key) ?? 0) + 1;
    this.gen.set(key, mine);
    let before: boolean | null = null;
    this.update((prev) =>
      prev.map((s) => {
        if (s.id !== id) return s;
        before = s[flag];
        return { ...s, [flag]: on };
      }),
    );
    try {
      await this.call(id, flag, on);
      return { ok: true };
    } catch (error) {
      if (this.gen.get(key) === mine) {
        const restore = before ?? !on;
        this.update((prev) => prev.map((s) => (s.id === id ? { ...s, [flag]: restore } : s)));
      }
      return { ok: false, error };
    }
  }
}

// ------------------------------------------------------------------- hooks

export const RUNS_POLL_MS = 10_000;

/**
 * The "running in background" strip. Polls GET /runs?active=1 while `enabled`
 * (screen focused and online); `refresh()` for pull-to-refresh. Keeps the last
 * good list on a transient error; a bridge without the route stops polling.
 */
export function useActiveRuns(api: ChatListApi | null, enabled: boolean, intervalMs = RUNS_POLL_MS) {
  const [runs, setRuns] = useState<ActiveRun[]>([]);
  const [unsupported, setUnsupported] = useState(false);
  const inflight = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const refresh = useCallback((): Promise<void> => {
    if (!api || inflight.current) return Promise.resolve();
    inflight.current = true;
    return api
      .activeRuns()
      .then(
        (r) => {
          if (live.current) setRuns(r);
        },
        (e) => {
          // Transient errors keep the last list; an old bridge stops the polling.
          if (isUnsupported(e) && live.current) setUnsupported(true);
        },
      )
      .finally(() => {
        inflight.current = false;
      });
  }, [api]);

  useEffect(() => {
    if (!enabled || !api || unsupported) return;
    const t = setInterval(() => void refresh(), intervalMs);
    const first = setTimeout(() => void refresh(), 0);
    return () => {
      clearInterval(t);
      clearTimeout(first);
    };
  }, [enabled, api, unsupported, intervalMs, refresh]);

  return { runs: unsupported ? [] : runs, refresh };
}

export const UNREAD_POLL_MS = 60_000;

/** The bell's badge: one small GET per focus and per minute while focused. */
export function useUnreadCount(api: ChatListApi | null, enabled: boolean, intervalMs = UNREAD_POLL_MS) {
  const [unread, setUnread] = useState<{ count: number; more: boolean } | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const refresh = useCallback(
    (): Promise<void> =>
      api
        ? api.unread().then(
            (u) => {
              if (live.current) setUnread(u);
            },
            () => {
              // the badge is a hint; errors surface on the Inbox screen itself
            },
          )
        : Promise.resolve(),
    [api],
  );
  useEffect(() => {
    if (!enabled || !api) return;
    const t = setInterval(() => void refresh(), intervalMs);
    const first = setTimeout(() => void refresh(), 0);
    return () => {
      clearInterval(t);
      clearTimeout(first);
    };
  }, [enabled, api, intervalMs, refresh]);
  return { unread, refresh };
}

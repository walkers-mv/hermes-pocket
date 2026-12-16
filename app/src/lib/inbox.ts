/**
 * Inbox (Wave 1): the bridge's GET /notifications family, the filter chips, the
 * approval card's state machine and where each card leads.
 *
 * Wire shapes (bridge notify.public):
 *   {event_id, kind, title, body, data, created_at, read_at, dismissed_at, state?}
 * data per kind (W1-B):
 *   approval   {session_id, run_id, approval_id, expires_at, state?, command?}
 *   brief/alert{job_id, session_id}; dispatcher gate alert {task_id}
 *   job_failed {job_id, session_id?}
 *   run_finished {session_id}
 * The approval's `state` (pending|resolved|expired) is read from the top level or
 * from data, whichever the bridge sends.
 *
 * Own small client (not BridgeClient) so this lane doesn't edit api.ts; errors are
 * the same ApiError, so useApp().reportError treats a 401 the same way.
 * Never logs titles, bodies, commands or the token.
 */
import { fetch as expoFetch } from 'expo/fetch';
import { ApiError } from './api';
import { bodyBeforeDeadline } from './bodyDeadline';
import { isCommandComplete, parseTrigger, type ApprovalCardModel, type ApprovalTrigger } from './approvals';
import { APPROVAL_ID } from './cards';
import { PUSH_KINDS, type PushKind } from './push';

export type InboxKind = PushKind;
export type ApprovalServerState = 'pending' | 'resolved' | 'expired';

export type InboxItem = {
  eventId: string;
  kind: InboxKind;
  title: string;
  body: string;
  createdAt: number | null;
  readAt: number | null;
  sessionId: string | null;
  runId: string | null;
  jobId: string | null;
  /** Dispatcher gate alert: the Kanban task (opens /kanban/<id>). */
  taskId: string | null;
  approvalId: string | null;
  /** Epoch seconds. */
  expiresAt: number | null;
  /** Approval only; null when the bridge didn't say. */
  approvalState: ApprovalServerState | null;
  /** Approval only: the command summary to show (falls back to body). */
  command: string | null;
};

const EVENT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** Same rule push.ts uses for ids carried in data. */
const DATA_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function id(v: unknown): string | null {
  return typeof v === 'string' && DATA_VALUE_RE.test(v) ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** expires_at as epoch seconds (number) or an ISO string. */
function epoch(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v) {
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? null : ms / 1000;
  }
  return null;
}

function approvalState(v: unknown): ApprovalServerState | null {
  return v === 'pending' || v === 'resolved' || v === 'expired' ? v : null;
}

/** One stored notification → item; null if malformed or dismissed. */
export function parseInboxItem(raw: unknown): InboxItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.event_id !== 'string' || !EVENT_ID_RE.test(o.event_id)) return null;
  if (typeof o.kind !== 'string' || !(PUSH_KINDS as readonly string[]).includes(o.kind)) return null;
  if (typeof o.title !== 'string' || !o.title.trim()) return null;
  if (o.dismissed_at != null) return null;
  const data = o.data && typeof o.data === 'object' && !Array.isArray(o.data) ? (o.data as Record<string, unknown>) : {};
  const kind = o.kind as InboxKind;
  const cmd = typeof data.command === 'string' ? data.command : typeof data.summary === 'string' ? data.summary : null;
  return {
    eventId: o.event_id,
    kind,
    title: o.title,
    body: typeof o.body === 'string' ? o.body : '',
    createdAt: num(o.created_at),
    readAt: num(o.read_at),
    sessionId: id(data.session_id),
    runId: id(data.run_id),
    jobId: id(data.job_id),
    taskId: id(data.task_id),
    approvalId: id(data.approval_id),
    expiresAt: epoch(data.expires_at),
    approvalState: kind === 'approval' ? (approvalState(o.state) ?? approvalState(data.state)) : null,
    command: kind === 'approval' && cmd?.trim() ? cmd : null,
  };
}

export type InboxList = {
  items: InboxItem[];
  hasMore: boolean;
  /** RD-B5: the bridge's count of unread, not dismissed notifications (cap 999); null on an older bridge. */
  unread: number | null;
};

export function parseInboxList(raw: unknown): InboxList {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (!Array.isArray(o.data)) throw new ApiError('Bridge returned an unexpected Inbox list', null, 'bad_response');
  const items = o.data.map(parseInboxItem).filter((x): x is InboxItem => x !== null);
  const unread = typeof o.unread === 'number' && Number.isFinite(o.unread) && o.unread >= 0 ? Math.floor(o.unread) : null;
  return { items, hasMore: o.has_more === true, unread };
}

/** Inbox unread: the bridge's B5 count when it sends one, else counted from the loaded page. */
export function inboxUnread(list: Pick<InboxList, 'items' | 'unread'>): number {
  return list.unread ?? list.items.filter((i) => i.readAt === null).length;
}

/** A pending approval notification (not resolved/expired by the bridge's or the clock's say). */
export function isPendingApproval(item: InboxItem, nowSec = Date.now() / 1000): boolean {
  if (item.kind !== 'approval' || item.approvalState === 'resolved' || item.approvalState === 'expired') return false;
  return item.expiresAt === null || item.expiresAt > nowSec;
}

// ---------------------------------------------------------------- filters

export type InboxFilter = 'needs' | 'alerts' | 'briefs' | 'all';

export const FILTERS: readonly { key: InboxFilter; label: string; kinds: readonly InboxKind[] | null }[] = [
  { key: 'needs', label: 'Needs you', kinds: ['approval', 'job_failed'] },
  { key: 'alerts', label: 'Alerts', kinds: ['alert'] },
  { key: 'briefs', label: 'Briefs', kinds: ['brief'] },
  { key: 'all', label: 'All', kinds: null },
];

export function matchesFilter(item: InboxItem, filter: InboxFilter): boolean {
  const kinds = FILTERS.find((f) => f.key === filter)?.kinds ?? null;
  return kinds === null || kinds.includes(item.kind);
}

export function applyFilter(items: readonly InboxItem[], filter: InboxFilter): InboxItem[] {
  return items.filter((i) => matchesFilter(i, filter));
}

/** Unread items per chip (for the chip badges). */
export function unreadCounts(items: readonly InboxItem[]): Record<InboxFilter, number> {
  const out: Record<InboxFilter, number> = { needs: 0, alerts: 0, briefs: 0, all: 0 };
  for (const i of items) {
    if (i.readAt !== null) continue;
    for (const f of FILTERS) if (matchesFilter(i, f.key)) out[f.key] += 1;
  }
  return out;
}

/** Newest first, as the bridge sends; merge a refetched item back in place. */
export function replaceItem(items: readonly InboxItem[], next: InboxItem): InboxItem[] {
  return items.map((i) => (i.eventId === next.eventId ? next : i));
}

// ---------------------------------------------------------------- approval

/** The phone never offers 'session' or 'always': one command, once, or no. */
export type ApprovalChoice = 'once' | 'deny';
export const APPROVAL_CHOICES: readonly ApprovalChoice[] = ['once', 'deny'];

/** What this phone did (or is doing) with the approval. */
export type ApprovalLocal =
  | { phase: 'idle' }
  | { phase: 'sending'; choice: ApprovalChoice }
  | { phase: 'answered'; choice: ApprovalChoice }
  /** The bridge/Hermes said there's nothing pending any more (409/404). */
  | { phase: 'gone' }
  | { phase: 'error'; message: string };

export type ApprovalView =
  | { status: 'pending'; secondsLeft: number | null; error: string | null }
  | { status: 'sending'; choice: ApprovalChoice; secondsLeft: number | null }
  | { status: 'resolved'; choice: ApprovalChoice | null }
  | { status: 'expired' }
  /** Not pending any more, outcome unknown (answered elsewhere, timed out, or the run ended). */
  | { status: 'closed' };

/**
 * pending → (approve/deny) sending → resolved; expires_at passing, or the bridge
 * saying expired, → expired (buttons off). A local answer wins over a stale server
 * row; a server 'resolved' wins over a local clock.
 */
export function approvalView(item: Pick<InboxItem, 'approvalState' | 'expiresAt'>, local: ApprovalLocal, nowSec: number): ApprovalView {
  if (local.phase === 'answered') return { status: 'resolved', choice: local.choice };
  if (item.approvalState === 'resolved') return { status: 'resolved', choice: null };
  if (item.approvalState === 'expired') return { status: 'expired' };
  const secondsLeft = item.expiresAt === null ? null : Math.max(0, Math.ceil(item.expiresAt - nowSec));
  if (local.phase === 'sending') return { status: 'sending', choice: local.choice, secondsLeft };
  if (secondsLeft === 0) return { status: 'expired' };
  if (local.phase === 'gone') return { status: 'closed' };
  return { status: 'pending', secondsLeft, error: local.phase === 'error' ? local.message : null };
}

export function canAnswer(view: ApprovalView): boolean {
  return view.status === 'pending';
}

/** The outcome of POST …/approval as the next local phase. */
export function approvalOutcome(choice: ApprovalChoice, e: unknown): ApprovalLocal {
  if (e === null) return { phase: 'answered', choice };
  if (e instanceof ApiError) {
    if (e.status === 409 || e.status === 404 || e.status === 410) return { phase: 'gone' };
    if (e.code === 'network') return { phase: 'error', message: 'Couldn’t reach your box. Try again.' };
    return { phase: 'error', message: e.message || 'Couldn’t send the answer. Try again.' };
  }
  return { phase: 'error', message: 'Couldn’t send the answer. Try again.' };
}

/**
 * R4: one approval a run is waiting on, from the bridge's own state
 * (GET /sessions/{id}/runs/{run_id}/approval). The push and the stored notification
 * are content-free; this is where the Inbox gets the command it must show before
 * Approve is enabled.
 */
export type PendingApproval = {
  approvalId: string;
  command: string;
  description: string;
  /** Epoch seconds. */
  expiresAt: number | null;
  /** RD-B3: the rule that asked; null on an older bridge. */
  trigger?: ApprovalTrigger | null;
  /** F2: the command is whole (bridge `command_complete`; fail-closed on an older bridge). */
  commandComplete: boolean;
};

export function parsePendingApprovals(raw: unknown): PendingApproval[] {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  if (!Array.isArray(o.data)) throw new ApiError('Bridge returned an unexpected approval list', null, 'bad_response');
  const out: PendingApproval[] = [];
  for (const r of o.data) {
    if (!r || typeof r !== 'object') continue;
    const x = r as Record<string, unknown>;
    if (typeof x.approval_id !== 'string' || !APPROVAL_ID.test(x.approval_id)) continue;
    out.push({
      approvalId: x.approval_id,
      command: typeof x.command === 'string' ? x.command : '',
      commandComplete: isCommandComplete(x.command_complete, typeof x.command === 'string' ? x.command : ''),
      description: typeof x.description === 'string' ? x.description : '',
      expiresAt: num(x.expires_at),
      trigger: parseTrigger(x.trigger),
    });
  }
  return out;
}

/**
 * The pending approval this notification is about, or null. Bound by id: another
 * approval of the same run never stands in for it, and one with nothing to show
 * (no command and no description) doesn't count.
 */
export function pendingFor(item: Pick<InboxItem, 'approvalId'>, pending: readonly PendingApproval[]): PendingApproval | null {
  if (!item.approvalId) return null;
  const p = pending.find((x) => x.approvalId === item.approvalId);
  return p && (p.command.trim() || p.description.trim()) ? p : null;
}

/**
 * RD: the shared ApprovalCard's model for an approval notification. `pending` is what
 * GET …/runs/{run_id}/approval returned for THIS approval_id (pendingFor), or null when
 * it couldn't be fetched: then command and description stay empty, so the card keeps
 * Approve off (R4) and only Deny, bound to the same id, is possible. The notification's
 * own `command` is never used (it isn't from the run's state). Null when the item
 * can't be answered by id at all (R1).
 */
export function approvalModelFor(
  item: InboxItem,
  pending: PendingApproval | null,
  sessionTitle: string | null = null,
): ApprovalCardModel | null {
  if (item.kind !== 'approval' || !item.sessionId || !item.runId || !item.approvalId || !APPROVAL_ID.test(item.approvalId)) return null;
  const shown = pending && pending.approvalId === item.approvalId ? pending : null;
  // The bridge's final word wins over the clock: resolved → answered elsewhere; expired → past expiry.
  // The earlier of the two expiries: a notification already past its time is never revived.
  const known = [shown?.expiresAt ?? null, item.expiresAt].filter((x): x is number => x !== null);
  const expiresAt = item.approvalState === 'expired' ? 0 : known.length ? Math.min(...known) : null;
  return {
    sessionId: item.sessionId,
    runId: item.runId,
    approvalId: item.approvalId,
    sessionTitle,
    command: shown?.command ?? '',
    description: shown?.description ?? '',
    commandComplete: shown?.commandComplete ?? false,
    expiresAt,
    trigger: shown?.trigger ?? null,
    answered: item.approvalState === 'resolved' ? { choice: null } : null,
  };
}

export function formatCountdown(secondsLeft: number): string {
  const m = Math.floor(secondsLeft / 60);
  const s = secondsLeft % 60;
  return m > 0 ? `${m}:${String(s).padStart(2, '0')}` : `${s}s`;
}

// ---------------------------------------------------------------- routing

/**
 * Where tapping a card goes. A job failure goes to the job's run log (/jobs/{id},
 * built by w1-jobs); a brief/alert to the cron session it came from; a finished
 * run to its chat; an approval (and anything without a target) to its own
 * Inbox page, which is also where hermes://inbox/{id} lands.
 */
export function targetFor(item: InboxItem): string {
  const session = item.sessionId ? `/session/${encodeURIComponent(item.sessionId)}` : null;
  switch (item.kind) {
    case 'job_failed':
      return item.jobId ? `/jobs/${encodeURIComponent(item.jobId)}` : (session ?? inboxPath(item.eventId));
    case 'alert':
      if (item.taskId) return `/kanban/${encodeURIComponent(item.taskId)}`;
      return session ?? (item.jobId ? `/jobs/${encodeURIComponent(item.jobId)}` : inboxPath(item.eventId));
    case 'brief':
    case 'run_finished':
      return session ?? (item.jobId ? `/jobs/${encodeURIComponent(item.jobId)}` : inboxPath(item.eventId));
    case 'approval':
    default:
      return inboxPath(item.eventId);
  }
}

export function inboxPath(eventId: string): string {
  return `/inbox/${eventId}`;
}

export const KIND_LABEL: Record<InboxKind, string> = {
  approval: 'Approval',
  job_failed: 'Job failed',
  alert: 'Alert',
  brief: 'Brief',
  run_finished: 'Finished',
};

// ---------------------------------------------------------------- client

type FetchLike = typeof expoFetch;
const TIMEOUT_MS = 15_000;

export class InboxClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = expoFetch,
  ) {}

  private async request(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<unknown> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res: Response;
    let text: string;
    // P2-3: the deadline runs until the body is read, not just the headers.
    try {
      const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${this.token}` };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      res = (await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      })) as unknown as Response;
    } catch {
      clearTimeout(timer);
      throw new ApiError(ctrl.signal.aborted ? 'Request timed out' : 'Network request failed', null, 'network');
    }
    try {
      text = await bodyBeforeDeadline(res, ctrl.signal, () => new ApiError('Request timed out', null, 'network'))
        .text()
        .catch((e: unknown) => {
          if (ctrl.signal.aborted) throw e;
          return '';
        });
    } finally {
      clearTimeout(timer);
    }
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        if (res.ok) throw new ApiError('Bridge returned invalid JSON', res.status, 'bad_response');
      }
    }
    if (!res.ok) {
      const err = (json as { error?: { code?: unknown; message?: unknown }; detail?: unknown } | null) ?? null;
      const code = typeof err?.error?.code === 'string' ? err.error.code : undefined;
      const msg = typeof err?.error?.message === 'string' ? err.error.message : typeof err?.detail === 'string' ? err.detail : '';
      if (res.status === 401 || res.status === 403) throw new ApiError(msg || 'This device is not paired', res.status, 'unauthorized', { code });
      if (res.status === 404) throw new ApiError(msg || 'Not found', res.status, 'not_found', { code });
      throw new ApiError(msg || `Bridge error ${res.status}`, res.status, 'http', { code });
    }
    return json;
  }

  async list(limit = 100): Promise<InboxList> {
    return parseInboxList(await this.request(`/notifications?limit=${limit}`));
  }

  async get(eventId: string): Promise<InboxItem | null> {
    return parseInboxItem(await this.request(`/notifications/${encodeURIComponent(eventId)}`));
  }

  async markRead(eventId: string): Promise<void> {
    await this.request(`/notifications/${encodeURIComponent(eventId)}/read`, 'POST', {});
  }

  async dismiss(eventId: string): Promise<void> {
    await this.request(`/notifications/${encodeURIComponent(eventId)}/dismiss`, 'POST', {});
  }

  /** R4: GET /sessions/{id}/runs/{run_id}/approval: what the run is waiting on. */
  async pendingApprovals(sessionId: string, runId: string): Promise<PendingApproval[]> {
    return parsePendingApprovals(
      await this.request(`/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/approval`),
    );
  }

  /**
   * POST /sessions/{id}/runs/{run_id}/approval. Only 'once' or 'deny' ever leave the
   * phone (R2), always bound to one approval_id (R1).
   */
  async answerApproval(sessionId: string, runId: string, approvalId: string, choice: ApprovalChoice): Promise<void> {
    if (!APPROVAL_CHOICES.includes(choice)) throw new Error('unsupported approval choice');
    if (!APPROVAL_ID.test(approvalId)) throw new Error('approval id required');
    await this.request(
      `/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/approval`,
      'POST',
      { choice, approval_id: approvalId },
    );
  }
}

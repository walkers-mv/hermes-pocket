/**
 * Kanban board client (docs/design/kanban-spec.md), aligned to the bridge
 * contract docs/design/kanban-api.md (lane kanban-bridge, cabe39b):
 *
 *   GET  /kanban/boards                                  → {boards:[{id,name}]}
 *   GET  /kanban/boards/default                          → {board, default_lane, lanes[6]{id,label,count}, blocked{count,needs_you,alert}}
 *   GET  /kanban/boards/default/lanes/{lane}/tasks?limit&before → {lane, items:[Task], next}
 *   POST /kanban/tasks {title, lane?, …}                 → 201 Task detail
 *   GET  /kanban/tasks/{id}                              → Task detail
 *   POST /kanban/tasks/{id}/move {lane, question?}       → Task detail (question only with lane=blocked)
 *   POST /kanban/tasks/{id}/approve | /deny              → Task detail (blocked→ready | blocked→triage; 409 no_pending_question)
 *   POST /kanban/tasks/{id}/comments {body}              → 201 Comment (append-only)
 *
 * Dispatcher (docs/design/kanban-dispatcher.md §6, bridge routes/kanban_dispatch.py):
 *   GET  /kanban/dispatch                                → DispatchStatus (404 off the default profile)
 *   PUT  /kanban/dispatch {enabled}                      → DispatchStatus
 *   POST /kanban/tasks/{id}/stop                         → {lease} (409 no_live_lease)
 *   POST /kanban/dispatch/credentials/{id}/revoke        → 204 (404 credential_not_found)
 *   GET  /kanban/tasks/{id}/runs/{run_id}/events         → {items:[{id, kind, text, created_at}]}
 *   Task detail `dispatch`: null | {lease|null, gate|null} (t4 decision A, 29 Nov).
 *
 * Timestamps are epoch seconds. The API never returns an age; the app derives
 * card age from `moved_at` and heartbeat age from the lease's `last_alive_at`.
 * Heartbeat notes, agent comments, runs, leases and gates come only from the
 * bridge; nothing here invents them (copy and rules: lib/kanbanDispatch.ts).
 * Never logs task text, comments, tokens or keys.
 */
import { fetch as expoFetch } from 'expo/fetch';
import { useMemo, useSyncExternalStore } from 'react';
import { APP_CAPS, ApiError, type ErrorInfo } from './api';
import { useApp } from './AppContext';

// ------------------------------------------------------------------ lanes

export type LaneId = 'triage' | 'todo' | 'ready' | 'running' | 'blocked' | 'done';

/**
 * Board order + hint copy (the hints live in the app, per the API doc). v1 copy is
 * neutral: no worker or dispatcher exists yet, so nothing here implies one
 * (softened by the owner, 28 Nov).
 */
export const LANES: readonly { id: LaneId; label: string; hint: string }[] = [
  { id: 'triage', label: 'Triage', hint: 'New tasks. Not yet sorted or assigned.' },
  { id: 'todo', label: 'Todo', hint: 'Planned, waiting on something first.' },
  { id: 'ready', label: 'Ready', hint: 'Ready to be picked up.' },
  { id: 'running', label: 'Running', hint: 'Being worked on.' },
  { id: 'blocked', label: 'Blocked', hint: 'Stopped until someone answers. These need you.' },
  { id: 'done', label: 'Done', hint: 'Completed tasks, newest first.' },
];
export const LANE_IDS: readonly LaneId[] = LANES.map((l) => l.id);
export const DEFAULT_LANE: LaneId = 'running';
export const DEFAULT_BOARD = 'default';
export const POLL_MS = 5_000;
export const PAGE_SIZE = 50;

export const laneLabel = (id: LaneId): string => LANES.find((l) => l.id === id)?.label ?? id;
export const laneHint = (id: LaneId): string => LANES.find((l) => l.id === id)?.hint ?? '';
export const isLane = (v: unknown): v is LaneId => typeof v === 'string' && (LANE_IDS as readonly string[]).includes(v);

// ------------------------------------------------------------------ types

export type NoteKind = 'info' | 'warn' | 'heartbeat';

export type KanbanTask = {
  id: string;
  board: string;
  lane: LaneId;
  title: string;
  note: string | null;
  noteKind: NoteKind | null;
  /** `@ops`, `@coder`…; null = unassigned. */
  assignee: string | null;
  workspace: string | null;
  createdAt: number;
  updatedAt: number;
  /** When it entered its current lane; the ordering key and the card's age. */
  movedAt: number;
  blockedAt: number | null;
  needsYou: boolean;
};

export type LinkType = 'depends_on' | 'blocks';
export type TaskLink = { type: LinkType; task: { id: string; title: string; lane: LaneId } };

/** Bridge db.RUN_ID_OFFSET: ids below it are native dispatcher runs (they have a timeline), ids at or above are hand-attached. */
export const RUN_ID_OFFSET = 1_000_000_000;
export const hasTimeline = (r: TaskRun): boolean => r.logSessionId === null && r.id < RUN_ID_OFFSET;

export type TaskRun = {
  id: number;
  label: string;
  createdAt: number;
  startedAt: number | null;
  /** A Hermes session id for the existing run-log viewer; null = no "Log" link. */
  logSessionId: string | null;
};

export type TaskComment = {
  id: number | string;
  author: string;
  authorKind: 'user' | 'agent';
  kind: 'comment' | 'decision';
  body: string;
  createdAt: number;
  /** Local only: posted optimistically, not yet seen in a poll. */
  pending?: boolean;
};

/** The live (or latest) dispatcher lease on a task, as the bridge reports it. */
export type DispatchLease = {
  id: string;
  /** offered | active (live) | gated | completed | released | expired | cancelled. */
  status: string;
  attempt: number | null;
  failureLimit: number | null;
  holder: string | null;
  laneName: string | null;
  branch: string | null;
  repo: string | null;
  lastAliveAt: number | null;
  lastProgressAt: number | null;
  cancelRequested: boolean;
};
/** A dispatcher gate (D30): merge, push, deploy, restart, hermes_config, other; internal retry, quiet, violation. */
export type DispatchGate = {
  id: string;
  kind: string;
  /** pending | approved | denied | executed | superseded. */
  status: string;
  params: Record<string, unknown>;
  askedAt: number | null;
  decidedAt: number | null;
};
export type TaskDispatch = { lease: DispatchLease | null; gate: DispatchGate | null };
export const LIVE_LEASE = ['offered', 'active'] as const;
export const isLiveLease = (l: DispatchLease | null | undefined): l is DispatchLease =>
  !!l && (LIVE_LEASE as readonly string[]).includes(l.status);

export type TaskDetail = KanbanTask & {
  question: { text: string; askedAt: number | null } | null;
  /** null when the dispatcher has never touched this task (or the bridge predates it). */
  dispatch: TaskDispatch | null;
  links: TaskLink[];
  runs: TaskRun[];
  comments: TaskComment[];
  commentsTruncated: boolean;
};

export type LaneCount = { id: LaneId; label: string; count: number };
export type BoardSummary = {
  board: { id: string; name: string };
  defaultLane: LaneId;
  lanes: LaneCount[];
  blocked: { count: number; needsYou: number; alert: boolean };
};
export type LanePage = { lane: LaneId; items: KanbanTask[]; next: string | null };
export type Board = { id: string; name: string };

export type Decision = 'approve' | 'deny';
/** Where approve/deny land (bridge: blocked→ready, blocked→triage). */
export const DECISION_LANE: Record<Decision, LaneId> = { approve: 'ready', deny: 'triage' };

// ---------------------------------------------------------------- parsing

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function parseTask(raw: unknown): KanbanTask | null {
  const o = obj(raw);
  const id = str(o.id);
  if (!id || !isLane(o.lane)) return null;
  const k = o.note_kind;
  const created = num(o.created_at) ?? 0;
  return {
    id,
    board: str(o.board) ?? DEFAULT_BOARD,
    lane: o.lane,
    title: str(o.title) ?? '',
    note: str(o.note),
    noteKind: k === 'info' || k === 'warn' || k === 'heartbeat' ? k : null,
    assignee: str(o.assignee),
    workspace: str(o.workspace),
    createdAt: created,
    updatedAt: num(o.updated_at) ?? created,
    movedAt: num(o.moved_at) ?? created,
    blockedAt: num(o.blocked_at),
    needsYou: o.needs_you === true,
  };
}

export function parseComment(raw: unknown): TaskComment | null {
  const x = obj(raw);
  const id = num(x.id) ?? str(x.id);
  const body = str(x.body);
  if (id === null || !body) return null;
  return {
    id,
    author: str(x.author) ?? '',
    authorKind: x.author_kind === 'agent' ? 'agent' : 'user',
    kind: x.kind === 'decision' ? 'decision' : 'comment',
    body,
    createdAt: num(x.created_at) ?? 0,
  };
}

export function parseDetail(raw: unknown): TaskDetail | null {
  const base = parseTask(raw);
  if (!base) return null;
  const o = obj(raw);
  const q = obj(o.question);
  const qText = str(q.text);
  const links: TaskLink[] = [];
  for (const l of arr(o.links)) {
    const x = obj(l);
    const t = obj(x.task);
    const id = str(t.id);
    if ((x.type !== 'depends_on' && x.type !== 'blocks') || !id || !isLane(t.lane)) continue;
    links.push({ type: x.type, task: { id, title: str(t.title) ?? '', lane: t.lane } });
  }
  const runs: TaskRun[] = [];
  for (const r of arr(o.runs)) {
    const x = obj(r);
    const id = num(x.id);
    if (id === null) continue;
    runs.push({
      id,
      label: str(x.label) ?? '',
      createdAt: num(x.created_at) ?? 0,
      startedAt: num(x.started_at),
      logSessionId: str(obj(x.log).session_id),
    });
  }
  const comments = arr(o.comments)
    .map(parseComment)
    .filter((c): c is TaskComment => c !== null);
  return {
    ...base,
    question: qText ? { text: qText, askedAt: num(q.asked_at) } : null,
    dispatch: parseTaskDispatch(o.dispatch),
    links,
    runs,
    comments,
    commentsTruncated: o.comments_truncated === true,
  };
}

export function parseLease(raw: unknown): DispatchLease | null {
  const x = obj(raw);
  const id = str(x.id);
  const status = str(x.status);
  if (!id || !status) return null;
  return {
    id,
    status,
    attempt: num(x.attempt),
    failureLimit: num(x.failure_limit),
    holder: str(x.holder),
    laneName: str(x.lane_name),
    branch: str(x.branch),
    repo: str(x.repo),
    lastAliveAt: num(x.last_alive_at),
    lastProgressAt: num(x.last_progress_at),
    cancelRequested: x.cancel_requested === true,
  };
}

export function parseGate(raw: unknown): DispatchGate | null {
  const x = obj(raw);
  const id = str(x.id);
  const kind = str(x.kind);
  if (!id || !kind) return null;
  return { id, kind, status: str(x.status) ?? 'pending', params: obj(x.params), askedAt: num(x.asked_at), decidedAt: num(x.decided_at) };
}

export function parseTaskDispatch(raw: unknown): TaskDispatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Json;
  const lease = parseLease(o.lease);
  const gate = parseGate(o.gate);
  return lease || gate ? { lease, gate } : null;
}

// ------------------------------------------------------------ dispatcher status

export type DispatchReason = 'switched_off' | 'native_unsafe' | 'native_unavailable' | 'kd_is_a_profile' | 'allowlist_invalid' | 'daily_cap';
export type DispatchCredential = { id: number; name: string; scope: string; lastUsedAt: number | null; revokedAt: number | null };
export type DispatchStatus = {
  /** Every check passes: the picker may claim. */
  enabled: boolean;
  /** the owner's switch alone (the kill switch). */
  switchedOn: boolean;
  /** First reason it's off; null when enabled. */
  reason: string | null;
  reasons: string[];
  leaderSeenAt: number | null;
  pickerSeenAt: number | null;
  active: {
    taskId: string;
    holder: string | null;
    laneName: string | null;
    lastAliveAt: number | null;
    lastProgressAt: number | null;
    cancelRequested: boolean;
    leaderGoneSince: number | null;
  } | null;
  allowlist: { sha: string | null; error: string | null; repos: { name: string; merge: string }[] };
  claimsToday: number;
  dailyClaimCap: number | null;
  credentials: DispatchCredential[];
};

export function parseDispatchStatus(raw: unknown): DispatchStatus {
  const o = obj(raw);
  const a = obj(o.active);
  const al = obj(o.allowlist);
  const taskId = str(a.task_id);
  const repos: { name: string; merge: string }[] = [];
  for (const r of arr(al.repos)) {
    const name = str(obj(r).name);
    if (name) repos.push({ name, merge: str(obj(r).merge) ?? 'never' });
  }
  const credentials: DispatchCredential[] = [];
  for (const c of arr(o.credentials)) {
    const x = obj(c);
    const id = num(x.id);
    if (id === null) continue;
    credentials.push({ id, name: str(x.name) ?? '', scope: str(x.scope) ?? '', lastUsedAt: num(x.last_used_at), revokedAt: num(x.revoked_at) });
  }
  return {
    enabled: o.enabled === true,
    switchedOn: o.switched_on === true,
    reason: str(o.reason),
    reasons: arr(o.reasons).filter((r): r is string => typeof r === 'string'),
    leaderSeenAt: num(obj(o.leader).seen_at),
    pickerSeenAt: num(obj(o.picker).seen_at),
    active: taskId
      ? {
          taskId,
          holder: str(a.holder),
          laneName: str(a.lane_name),
          lastAliveAt: num(a.last_alive_at),
          lastProgressAt: num(a.last_progress_at),
          cancelRequested: a.cancel_requested === true,
          leaderGoneSince: num(a.leader_gone_since),
        }
      : null,
    allowlist: { sha: str(al.sha), error: str(al.error), repos },
    claimsToday: num(o.claims_today) ?? 0,
    dailyClaimCap: num(o.daily_claim_cap),
    credentials,
  };
}

/** One row of a native run's timeline (heartbeat notes and run events; not a transcript). */
export type RunEvent = { id: number; kind: string; text: string | null; createdAt: number };

export function parseRunEvents(raw: unknown): RunEvent[] {
  const out: RunEvent[] = [];
  for (const e of arr(obj(raw).items)) {
    const x = obj(e);
    const id = num(x.id);
    const kind = str(x.kind);
    if (id === null || !kind) continue;
    out.push({ id, kind, text: str(x.text), createdAt: num(x.created_at) ?? 0 });
  }
  return out;
}

export function parseBoardSummary(raw: unknown): BoardSummary {
  const o = obj(raw);
  const b = obj(o.board);
  const byId = new Map<string, Json>();
  for (const l of arr(o.lanes)) byId.set(String(obj(l).id), obj(l));
  // Always all six lanes in board order, whatever the bridge sent.
  const lanes = LANES.map(({ id, label }) => ({ id, label: str(byId.get(id)?.label) ?? label, count: num(byId.get(id)?.count) ?? 0 }));
  const bl = obj(o.blocked);
  const blockedCount = num(bl.count) ?? lanes.find((l) => l.id === 'blocked')!.count;
  return {
    board: { id: str(b.id) ?? DEFAULT_BOARD, name: str(b.name) ?? str(b.id) ?? DEFAULT_BOARD },
    defaultLane: isLane(o.default_lane) ? o.default_lane : DEFAULT_LANE,
    lanes,
    blocked: { count: blockedCount, needsYou: num(bl.needs_you) ?? 0, alert: typeof bl.alert === 'boolean' ? bl.alert : blockedCount > 0 },
  };
}

export function parseLanePage(raw: unknown, lane: LaneId): LanePage {
  const o = obj(raw);
  return {
    lane: isLane(o.lane) ? o.lane : lane,
    items: arr(o.items)
      .map(parseTask)
      .filter((t): t is KanbanTask => t !== null),
    next: str(o.next),
  };
}

export function parseBoards(raw: unknown): Board[] {
  const out: Board[] = [];
  for (const b of arr(obj(raw).boards)) {
    const id = str(obj(b).id);
    if (id) out.push({ id, name: str(obj(b).name) ?? id });
  }
  return out;
}

// ----------------------------------------------------------------- client

type FetchLike = typeof expoFetch;
const REQUEST_TIMEOUT_MS = 15_000;
const enc = encodeURIComponent;

export class KanbanApi {
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = expoFetch,
  ) {}

  private async request(path: string, init: { method?: string; body?: unknown } = {}): Promise<unknown> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    const headers: Record<string, string> = { Accept: 'application/json', 'X-Hermes-App': APP_CAPS, Authorization: `Bearer ${this.token}` };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    // Called unbound: on web expo/fetch IS window.fetch, which throws "Illegal invocation" with this client as receiver.
    const doFetch = this.fetchImpl;
    let res: Response;
    try {
      res = (await doFetch(`${this.baseUrl}${path}`, {
        method: init.method ?? 'GET',
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: ctrl.signal,
      })) as unknown as Response;
    } catch {
      throw new ApiError(ctrl.signal.aborted ? 'Request timed out' : 'Network request failed', null, 'network');
    } finally {
      clearTimeout(timer);
    }
    const text = res.status === 204 ? '' : await res.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        if (res.ok) throw new ApiError('Bridge returned invalid JSON', res.status, 'bad_response');
      }
    }
    if (!res.ok) throw errorFor(res.status, body);
    return body;
  }

  async boards(): Promise<Board[]> {
    return parseBoards(await this.request('/kanban/boards'));
  }

  async board(board = DEFAULT_BOARD): Promise<BoardSummary> {
    return parseBoardSummary(await this.request(`/kanban/boards/${enc(board)}`));
  }

  async lane(lane: LaneId, opts: { limit?: number; before?: string | null; board?: string } = {}): Promise<LanePage> {
    const q = [`limit=${opts.limit ?? PAGE_SIZE}`];
    if (opts.before) q.push(`before=${enc(opts.before)}`);
    const raw = await this.request(`/kanban/boards/${enc(opts.board ?? DEFAULT_BOARD)}/lanes/${lane}/tasks?${q.join('&')}`);
    return parseLanePage(raw, lane);
  }

  async task(id: string): Promise<TaskDetail> {
    return mustDetail(await this.request(`/kanban/tasks/${enc(id)}`));
  }

  async create(title: string, lane: LaneId = 'triage', opts: { assignee?: string | null; workspace?: string | null } = {}): Promise<TaskDetail> {
    const body: Json = { title: title.trim(), lane };
    if (opts.assignee) body.assignee = opts.assignee;
    if (opts.workspace?.trim()) body.workspace = opts.workspace.trim();
    return mustDetail(await this.request('/kanban/tasks', { method: 'POST', body }));
  }

  async move(id: string, lane: LaneId, question?: string): Promise<TaskDetail> {
    const body: Json = { lane };
    if (lane === 'blocked' && question?.trim()) body.question = question.trim();
    return mustDetail(await this.request(`/kanban/tasks/${enc(id)}/move`, { method: 'POST', body }));
  }

  async decide(id: string, decision: Decision): Promise<TaskDetail> {
    return mustDetail(await this.request(`/kanban/tasks/${enc(id)}/${decision}`, { method: 'POST', body: {} }));
  }

  async dispatch(): Promise<DispatchStatus> {
    return parseDispatchStatus(await this.request('/kanban/dispatch'));
  }

  async setDispatch(enabled: boolean): Promise<DispatchStatus> {
    return parseDispatchStatus(await this.request('/kanban/dispatch', { method: 'PUT', body: { enabled } }));
  }

  /** Ask the live lane to stop (the leader releases it as cancelled → Triage). */
  async stop(id: string): Promise<DispatchLease | null> {
    return parseLease(obj(await this.request(`/kanban/tasks/${enc(id)}/stop`, { method: 'POST', body: {} })).lease);
  }

  async revokeCredential(id: number): Promise<void> {
    await this.request(`/kanban/dispatch/credentials/${enc(String(id))}/revoke`, { method: 'POST', body: {} });
  }

  async runEvents(taskId: string, runId: number): Promise<RunEvent[]> {
    return parseRunEvents(await this.request(`/kanban/tasks/${enc(taskId)}/runs/${enc(String(runId))}/events`));
  }

  async comment(id: string, body: string): Promise<TaskComment> {
    const c = parseComment(await this.request(`/kanban/tasks/${enc(id)}/comments`, { method: 'POST', body: { body } }));
    if (!c) throw new ApiError('Bridge did not return the comment', null, 'bad_response');
    return c;
  }
}

function mustDetail(raw: unknown): TaskDetail {
  const d = parseDetail(raw);
  if (!d) throw new ApiError('Bridge did not return the task', null, 'bad_response');
  return d;
}

function errorFor(status: number, body: unknown): ApiError {
  const b = obj(body);
  const err = b.error;
  const info: ErrorInfo = {};
  const detail = str(b.detail) ?? (typeof err === 'string' ? err : null) ?? str(obj(err).message) ?? '';
  if (err && typeof err === 'object' && typeof (err as Json).code === 'string') info.code = (err as Json).code as string;
  if (status === 401 || status === 403) return new ApiError(detail || 'This device is not paired', status, 'unauthorized', info);
  if (status === 404) return new ApiError(detail || 'Not found', status, 'not_found', info);
  return new ApiError(detail || `Bridge error ${status}`, status, 'http', info);
}

/** 409 no_pending_question: someone already answered (double tap, other device, stale view). */
export const isAlreadyAnswered = (e: unknown): boolean => e instanceof ApiError && e.status === 409;

/** The kanban client for the paired bridge, or null when unpaired. */
export function useKanbanApi(): KanbanApi | null {
  const { creds } = useApp();
  const baseUrl = creds?.baseUrl;
  const token = creds?.token;
  return useMemo(() => (baseUrl && token ? new KanbanApi(baseUrl, token) : null), [baseUrl, token]);
}

// ------------------------------------------------------- optimistic overlay

/**
 * Optimistic changes shared by the board and the detail screen. A mutation
 * records an overlay at once and every fetched record is shown through it.
 * Once the mutation has settled, the first poll that STARTED after it drops the
 * overlay so server truth wins (an older in-flight poll can't flip it back). A
 * failed mutation drops its overlay at once.
 */
type Overlay = {
  /** The task as it was when the mutation began (for lane moves and counts). */
  base: KanbanTask;
  patch: Partial<TaskDetail>;
  /** Optimistic comments, each with the comment ids the task already had when it was posted. */
  comments: { comment: TaskComment; known: Set<string> }[];
  settledAt: number | null;
};

let tick = 0;
let version = 0;
const overlays = new Map<string, Overlay>();
const listeners = new Set<() => void>();
const emit = () => {
  version++;
  listeners.forEach((l) => l());
};

export const overlayStore = {
  /** Call when a poll starts; pass the token to `reconcile` when it lands. */
  pollStarted(): number {
    return ++tick;
  },
  reconcile(startedAt: number): void {
    let changed = false;
    for (const [id, o] of overlays) {
      if (o.settledAt !== null && startedAt > o.settledAt) {
        overlays.delete(id);
        changed = true;
      }
    }
    if (changed) emit();
  },
  apply<T extends KanbanTask>(t: T): T {
    const o = overlays.get(t.id);
    if (!o) return t;
    const next = { ...t, ...o.patch } as T;
    const fetched = (next as unknown as TaskDetail).comments;
    if (o.comments.length && Array.isArray(fetched)) {
      // A poll that was already in flight can carry the posted comment before the overlay is reconciled:
      // a new (not previously known) server comment with the same body replaces the pending copy.
      const pending = o.comments
        .filter(({ comment, known }) => !fetched.some((c) => !c.pending && c.body === comment.body && !known.has(String(c.id))))
        .map(({ comment }) => comment);
      return { ...next, comments: [...fetched, ...pending] } as T;
    }
    return next;
  },
  /** Tasks moved INTO `lane` optimistically (they aren't in that lane's fetched page yet). */
  movedInto(lane: LaneId): KanbanTask[] {
    const out: KanbanTask[] = [];
    for (const o of overlays.values()) if (o.patch.lane === lane && o.base.lane !== lane) out.push({ ...o.base, ...o.patch } as KanbanTask);
    return out;
  },
  /** Server counts adjusted for in-flight optimistic moves. */
  adjustCounts(lanes: LaneCount[]): LaneCount[] {
    const delta = new Map<LaneId, number>();
    for (const o of overlays.values()) {
      const to = o.patch.lane;
      if (!to || to === o.base.lane) continue;
      delta.set(o.base.lane, (delta.get(o.base.lane) ?? 0) - 1);
      delta.set(to, (delta.get(to) ?? 0) + 1);
    }
    return lanes.map((l) => ({ ...l, count: Math.max(0, l.count + (delta.get(l.id) ?? 0)) }));
  },
  async mutate<R>(task: KanbanTask, change: { patch?: Partial<TaskDetail>; comment?: TaskComment }, fn: () => Promise<R>): Promise<R> {
    const prev = overlays.get(task.id);
    const o: Overlay = {
      base: prev?.base ?? task,
      patch: { ...prev?.patch, ...change.patch },
      comments: [
        ...(prev?.comments ?? []),
        ...(change.comment ? [{ comment: change.comment, known: new Set(((task as Partial<TaskDetail>).comments ?? []).map((c) => String(c.id))) }] : []),
      ],
      settledAt: null,
    };
    overlays.set(task.id, o);
    emit();
    try {
      const r = await fn();
      o.settledAt = ++tick;
      return r;
    } catch (e) {
      if (overlays.get(task.id) === o) overlays.delete(task.id);
      emit();
      throw e;
    }
  },
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  version: () => version,
  /** Tests only. */
  reset(): void {
    overlays.clear();
    tick = 0;
    emit();
  },
};

/** Re-render when any optimistic overlay changes. */
export function useOverlayVersion(): number {
  return useSyncExternalStore(overlayStore.subscribe, overlayStore.version, overlayStore.version);
}

/** The local effect of approve/deny until the next poll (mirrors the bridge). */
export function decisionPatch(d: Decision): Partial<TaskDetail> {
  return { lane: DECISION_LANE[d], question: null, needsYou: false, blockedAt: null };
}

/** The local effect of a move until the next poll. */
export function movePatch(lane: LaneId, question?: string): Partial<TaskDetail> {
  const q = lane === 'blocked' ? question?.trim() : undefined;
  if (lane === 'blocked') return q ? { lane, question: { text: q, askedAt: null }, needsYou: true } : { lane };
  return { lane, question: null, needsYou: false, blockedAt: null };
}

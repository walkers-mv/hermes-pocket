/**
 * Kanban dispatcher: the app-side copy and rules (docs/design/kanban-dispatcher.md
 * §6, v2.2c, v2.7 P3). Pure functions over what the bridge returned; nothing here
 * invents a lease, run or gate. Every v2.2c error code maps to one line of copy in
 * ERROR_COPY (one table, tested in __tests__/kanbanDispatch.test.ts).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from './api';
import type { Health } from './protocol';
import { laneHint, POLL_MS, type DispatchGate, type DispatchLease, type DispatchStatus, type KanbanApi, type LaneId, type RunEvent } from './kanban';

/** The dispatcher's assignee (design v2.4: `@kd` set through the app is the opt-in). */
export const DISPATCH_ASSIGNEE = '@kd';
/**
 * R5: dispatch decisions (opt in, Ready for a @kd task, its questions and gates) are an
 * admin's. Hidden only when /health says admin: false; unknown shows them and the bridge
 * answers 403 admin_required.
 */
export function mayDecideDispatch(health: Health | 'error' | null): boolean {
  return !(health && health !== 'error' && health.admin === false);
}

/** R5: is this a dispatch task (opted in, or carrying a dispatcher gate)? */
export function isDispatchTask(task: { assignee: string | null }, gate: unknown = null): boolean {
  return task.assignee === DISPATCH_ASSIGNEE || gate != null;
}

/** A heartbeat older than this is stale (§6), and so is a leader last seen longer ago. */
export const STALE_S = 5 * 60;

// ------------------------------------------------------------------ errors

/** v2.2c: `error.code` → what the phone says. 1.11.5 showed a generic toast for all of these. */
export const ERROR_COPY: Record<string, string> = {
  running_is_dispatcher_only: 'Only the dispatcher moves cards to Running.',
  dependency_open: 'Waiting on a task it depends on. Finish that first.',
  transition_refused: 'Hermes didn’t accept that move. Pull to refresh.',
  link_cycle: 'That would make a loop of dependencies.',
  assignee_is_profile: 'That’s a Hermes profile: Hermes would run it with no approvals. Use @kd to dispatch.',
  task_running: 'It’s running. Stop it before reassigning.',
  native_kanban_unsafe: 'Board is read-only: Hermes’s auto-decompose is on.',
  native_kanban_unavailable: 'Kanban unavailable (Hermes changed or isn’t reachable).',
  no_live_lease: 'Nothing is running this task.',
  credential_not_found: 'That credential is already revoked.',
  admin_required: 'Only an admin device can decide this.',
};

/** v2.2c: GET /kanban/dispatch `reason` → the status line. */
export const REASON_COPY: Record<string, string> = {
  switched_off: 'Dispatch off',
  native_unsafe: 'Hermes could start work on its own: fix kanban config',
  native_unavailable: 'Kanban unavailable',
  kd_is_a_profile: 'A Hermes profile named kd exists',
  allowlist_invalid: 'Allowlist has an error',
  daily_cap: 'Today’s dispatch limit reached',
};

export const reasonCopy = (r: string | null): string | null => (r ? (REASON_COPY[r] ?? r) : null);

/** The copy for a failed kanban call: the v2.2c line for a known code, else the error's own message. */
export function errorCopy(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    const code = e.serverCode;
    if (code && ERROR_COPY[code]) return ERROR_COPY[code];
  }
  return e instanceof Error && e.message ? e.message : fallback;
}

/** 503 native_kanban_unavailable: the board shows a "Kanban unavailable" state instead of an error line. */
export const isKanbanUnavailable = (e: unknown): boolean =>
  e instanceof ApiError && e.status === 503 && e.serverCode === 'native_kanban_unavailable';

// ------------------------------------------------------------------ time

/** 45 → "45s", 130 → "2m", 7300 → "2h", 200000 → "2d". */
export function shortAge(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export type Heartbeat = { text: string; stale: boolean };

/** "heartbeat 2m ago", or after STALE_S "no heartbeat for 12m". null when the bridge gave no time. */
export function heartbeatLine(lastAliveAt: number | null, nowMs: number): Heartbeat | null {
  if (lastAliveAt === null) return null;
  const age = nowMs / 1000 - lastAliveAt;
  return age > STALE_S ? { text: `no heartbeat for ${shortAge(age)}`, stale: true } : { text: `heartbeat ${shortAge(age)} ago`, stale: false };
}

/** Seen within STALE_S of now. */
export const seenRecently = (at: number | null, nowMs: number): boolean => at !== null && nowMs / 1000 - at <= STALE_S;

// ------------------------------------------------------------------ hints

export type DispatchLive = 'live' | 'off' | 'leader_offline' | 'unknown';

/** live = enabled AND the leader was seen < 5 min ago (§6 Hints). unknown = no status (not fetched, or not this profile). */
export function dispatchLive(s: DispatchStatus | null, nowMs: number): DispatchLive {
  if (!s) return 'unknown';
  if (!s.enabled) return 'off';
  return seenRecently(s.leaderSeenAt, nowMs) ? 'live' : 'leader_offline';
}

const DISPATCHER_HINTS: Partial<Record<LaneId, string>> = {
  ready: 'The dispatcher picks these up next.',
  running: 'A worker has claimed these and is sending heartbeats.',
};

/** The lane hint: dispatcher copy only while live, else the v1 copy plus why (Ready and Running only). */
export function laneHintFor(lane: LaneId, live: DispatchLive): string {
  const v1 = laneHint(lane);
  if (!(lane in DISPATCHER_HINTS)) return v1;
  if (live === 'live') return DISPATCHER_HINTS[lane]!;
  if (live === 'off') return `${v1} Dispatcher is off.`;
  if (live === 'leader_offline') return `${v1} Dispatcher leader offline.`;
  return v1;
}

// ------------------------------------------------------------------ cards

/** "claimed by kd-leader · lane kd-3f9a", from the lease (or what the status's active block carries). */
export function claimedLine(holder: string | null, laneName: string | null): string | null {
  const parts = [holder ? `claimed by ${holder}` : null, laneName ? `lane ${laneName}` : null].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

/** "active, attempt 1 of 2" (only the parts the bridge sent). */
export function leaseLine(l: DispatchLease): string {
  const status = l.cancelRequested && (l.status === 'active' || l.status === 'offered') ? `${l.status}, stop requested` : l.status;
  if (l.attempt === null) return status;
  return `${status}, attempt ${l.attempt}${l.failureLimit !== null ? ` of ${l.failureLimit}` : ''}`;
}

// ------------------------------------------------------------------ gates

const GATE_LABEL: Record<string, string> = {
  push: 'Push',
  deploy: 'Deploy',
  restart: 'Restart',
  hermes_config: 'Hermes config',
  other: 'Question',
  retry: 'Try again',
  quiet: 'Lane quiet',
  violation: 'Gate check failed',
};

const pstr = (p: Record<string, unknown>, k: string): string | null => (typeof p[k] === 'string' && (p[k] as string).length ? (p[k] as string) : null);

/** The chip: "Merge to main", "Push", "Deploy", … */
export function gateLabel(g: DispatchGate): string {
  if (g.kind === 'merge') {
    const into = pstr(g.params, 'into') ?? pstr(g.params, 'base');
    return into ? `Merge to ${into}` : 'Merge';
  }
  return GATE_LABEL[g.kind] ?? g.kind;
}

/** Merge params as label/value rows (only those present). */
export function mergeParams(g: DispatchGate): { label: string; value: string }[] {
  if (g.kind !== 'merge') return [];
  const p = g.params;
  const rows: { label: string; value: string }[] = [];
  const repo = pstr(p, 'repo');
  const branch = pstr(p, 'branch');
  const commits = typeof p.commits === 'number' ? p.commits : null;
  const sha = pstr(p, 'head_sha');
  if (repo) rows.push({ label: 'Repo', value: repo });
  if (branch) rows.push({ label: 'Branch', value: branch });
  if (commits !== null) rows.push({ label: 'Commits', value: String(commits) });
  if (sha) rows.push({ label: 'Head', value: sha.slice(0, 12) });
  return rows;
}

/**
 * Under Approve: what the dispatcher does next. Keyed by gate kind and, for merge,
 * the repo's allowlist merge policy (from GET /kanban/dispatch; null = not known).
 */
export function nextStepCopy(g: DispatchGate, mergePolicy: string | null): string {
  switch (g.kind) {
    case 'merge': {
      const sha = pstr(g.params, 'head_sha');
      if (mergePolicy === 'approve') return `The leader will merge this exact commit${sha ? ` (${sha.slice(0, 7)})` : ''}. If the branch moves, it asks again.`;
      return 'Back to Ready; you or t4 run the merge (this repo isn’t set to merge on approval).';
    }
    case 'push':
    case 'deploy':
    case 'restart':
    case 'hermes_config':
      return 'Back to Ready; the task finishes with the exact command for you or t4 to run. The dispatcher never does this itself.';
    case 'retry':
      return 'Back to Ready with the failure count reset; the dispatcher tries again.';
    case 'quiet':
      return 'Back to Ready; a fresh lane picks it up later.';
    case 'violation':
      return 'Back to Ready; a fresh lane picks it up. Check what failed first.';
    default:
      return 'Back to Ready; a fresh lane picks it up with your answer.';
  }
}

export const DENY_COPY = 'Deny sends it to Triage.';

/** The merge policy the allowlist gives a repo name, or null. */
export function mergePolicy(s: DispatchStatus | null, repo: string | null): string | null {
  if (!s || !repo) return null;
  return s.allowlist.repos.find((r) => r.name === repo)?.merge ?? null;
}

// ------------------------------------------------------------------ new task

/** Free-text workspace that isn't an allowlist name: flagged, still allowed. */
export function workspaceWarning(workspace: string, s: DispatchStatus | null): string | null {
  const w = workspace.trim();
  if (!w || !s) return null;
  return s.allowlist.repos.some((r) => r.name === w) ? null : 'Not on the allowlist, won’t be dispatched.';
}

// ------------------------------------------------------------------ timeline

const EVENT_LABEL: Record<string, string> = {
  claimed: 'Claimed',
  blocked: 'Gate asked (blocked)',
  unblocked: 'Gate decided (unblocked)',
  completed: 'Ended: completed',
  released: 'Ended: released',
  reclaimed: 'Ended: reclaimed',
  reclaim_deferred: 'Reclaim deferred',
  block_loop_detected: 'Loop breaker: sent to Triage',
};

/** A timeline row's line: the heartbeat note as sent, else the event kind in words. */
export function eventLine(e: RunEvent): string {
  if (e.kind === 'heartbeat') return e.text ?? 'Heartbeat';
  const label = EVENT_LABEL[e.kind] ?? e.kind.replace(/_/g, ' ');
  return e.text ? `${label}: ${e.text}` : label;
}

// ------------------------------------------------------------------ hook

export type DispatchState = {
  status: DispatchStatus | null;
  /** Date.now() when `status` (or the error) arrived: the "now" for ages on screens without their own poll. */
  loadedAt: number;
  /** 404: the dispatcher only answers the default profile. */
  notHere: boolean;
  error: unknown;
  reload: () => Promise<void>;
  setStatus: (s: DispatchStatus) => void;
};

/** GET /kanban/dispatch, polled every POLL_MS while `active`. A failed poll keeps no stale status. */
export function useDispatchStatus(api: KanbanApi | null, active: boolean): DispatchState {
  const [state, setState] = useState<{ status: DispatchStatus | null; loadedAt: number; notHere: boolean; error: unknown }>({
    status: null,
    loadedAt: 0,
    notHere: false,
    error: null,
  });
  const seq = useRef(0);
  const reload = useCallback(async () => {
    if (!api) return;
    const mine = ++seq.current;
    try {
      const s = await api.dispatch();
      if (mine === seq.current) setState({ status: s, loadedAt: Date.now(), notHere: false, error: null });
    } catch (e) {
      if (mine === seq.current) setState({ status: null, loadedAt: Date.now(), notHere: e instanceof ApiError && e.status === 404, error: e });
    }
  }, [api]);
  useEffect(() => {
    if (!active || !api) return;
    const t = setInterval(() => void reload(), POLL_MS);
    const first = setTimeout(() => void reload(), 0);
    return () => {
      clearInterval(t);
      clearTimeout(first);
    };
  }, [active, api, reload]);
  const setStatus = useCallback((s: DispatchStatus) => {
    seq.current++;
    setState({ status: s, loadedAt: Date.now(), notHere: false, error: null });
  }, []);
  return { ...state, reload, setStatus };
}

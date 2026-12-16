/**
 * RD Work tab (C1): the pure part. Which sections each source chip shows, the chip
 * counts, the Needs-you list (approvals before blocked tasks, oldest waiting first),
 * the Inbox preview and the Running rows, from Pulse (B1) or the per-source fallbacks.
 */
import type { ApprovalCardModel } from '@/lib/approvals';
import type { ActiveRun } from '@/lib/chatlist';
import { approvalModelFor, inboxUnread, isPendingApproval, type InboxItem, type InboxList, type PendingApproval } from '@/lib/inbox';
import type { Job } from '@/lib/jobs';
import type { BoardSummary, KanbanTask, LaneId } from '@/lib/kanban';
import type { Pulse, RunningRun } from '@/lib/pulse';

export type WorkFilter = 'all' | 'inbox' | 'runs' | 'jobs' | 'board';
export type WorkSection = 'needs' | 'running' | 'inbox' | 'upnext' | 'later' | 'blocked' | 'board';

/** Under All every section, Needs you first; a chip narrows to its source. */
export function sectionsFor(filter: WorkFilter, boardAvailable: boolean): WorkSection[] {
  const out: WorkSection[] = (() => {
    switch (filter) {
      case 'inbox':
        return ['inbox'];
      case 'runs':
        return ['running'];
      case 'jobs':
        return ['upnext', 'later'];
      case 'board':
        return ['blocked', 'board'];
      case 'all':
      default:
        return ['needs', 'running', 'inbox', 'upnext', 'board'];
    }
  })();
  return boardAvailable ? out : out.filter((s) => s !== 'board' && s !== 'blocked');
}

export type Blocked = { taskId: string; title: string; question: string | null };

export type NeedsYou = { approvals: ApprovalCardModel[]; blocked: Blocked[] };

/**
 * Approvals (B1/B2, or the pending approval notifications on a bridge without /pulse),
 * then blocked tasks that wait on the user (B1, or the Blocked lane's needs_you tasks).
 */
export function needsYou(
  pulse: Pulse | null,
  inbox: InboxList | null,
  blockedTasks: readonly KanbanTask[] | null,
  nowSec = Date.now() / 1000,
  /** Fallback only: the per-run approval detail fetched for an approval_id (shows the command). */
  details: Readonly<Record<string, PendingApproval>> = {},
): NeedsYou {
  if (pulse) return { approvals: pulse.needsYou.approvals, blocked: pulse.needsYou.blocked };
  const approvals: ApprovalCardModel[] = [];
  const seen = new Set<string>();
  // Oldest waiting first: the one closest to expiring.
  const items = (inbox?.items ?? []).filter((i) => isPendingApproval(i, nowSec)).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  for (const i of items) {
    const m = approvalModelFor(i, (i.approvalId && details[i.approvalId]) || null);
    if (m && !seen.has(m.approvalId)) {
      seen.add(m.approvalId);
      approvals.push(m);
    }
  }
  const blocked = (blockedTasks ?? []).filter((t) => t.needsYou).map((t) => ({ taskId: t.id, title: t.title, question: t.note }));
  return { approvals, blocked };
}

/** Running rows: B4 via Pulse, else /runs?active=1 (no title or step on an older bridge). */
export function runningRows(pulse: Pulse | null, active: readonly ActiveRun[]): RunningRun[] {
  if (pulse) return pulse.running.items;
  return active.map((r) => ({
    sessionId: r.sessionId,
    runId: r.runId,
    sessionTitle: null,
    startedAt: r.startedAt,
    step: null,
    currentTool: null,
    currentPreview: null,
    awaitingApproval: false,
  }));
}

/** "Step 6 · web.search “…”", "Waiting for your approval", or null. */
export function stepLine(r: RunningRun): string | null {
  if (r.awaitingApproval) return 'Waiting for your approval';
  const parts: string[] = [];
  if (r.step !== null) parts.push(`Step ${r.step}`);
  if (r.currentTool) parts.push(r.currentPreview ? `${r.currentTool} “${r.currentPreview}”` : r.currentTool);
  return parts.length ? parts.join(' · ') : null;
}

export const INBOX_PREVIEW = 3;

/**
 * The Inbox rows. Under All: the newest non-approval items (approvals are in Needs
 * you), unread first, capped. Under the Inbox chip: everything loaded, newest first.
 */
export function inboxRows(inbox: InboxList | null, filter: WorkFilter): InboxItem[] {
  const items = inbox?.items ?? [];
  if (filter === 'inbox') return items;
  const rest = items.filter((i) => i.kind !== 'approval');
  const unread = rest.filter((i) => i.readAt === null);
  const read = rest.filter((i) => i.readAt !== null);
  return [...unread, ...read].slice(0, INBOX_PREVIEW);
}

export type ChipCounts = { inbox: number | null; runs: number | null; jobs: number | null };

/**
 * Inbox n = unread (B5 / Pulse), Runs n = running, Jobs n = all jobs. Null = unknown
 * (no number shown): `runsKnown` is false until Pulse or the /runs fallback has answered.
 */
export function chipCounts(pulse: Pulse | null, inbox: InboxList | null, runs: readonly RunningRun[], jobs: readonly Job[] | null, runsKnown = true): ChipCounts {
  return {
    inbox: pulse ? pulse.counts.unread : inbox ? inboxUnread(inbox) : null,
    runs: pulse ? pulse.counts.running : runsKnown ? runs.length : null,
    jobs: jobs ? jobs.length : pulse ? pulse.upNext.length : null,
  };
}

/** The four lanes the Work tab summarises (wireframe C1 §4), in board order. */
export const SUMMARY_LANES: readonly LaneId[] = ['triage', 'ready', 'running', 'blocked'];

export function laneTiles(board: BoardSummary | null): { id: LaneId; label: string; count: number }[] {
  if (!board) return [];
  return SUMMARY_LANES.map((id) => board.lanes.find((l) => l.id === id) ?? { id, label: id, count: 0 });
}

/** Pulse up_next as minimal jobs (when /jobs can't be read). */
export function jobsFromPulse(pulse: Pulse | null): Job[] | null {
  if (!pulse) return null;
  return pulse.upNext.map((u) => ({
    id: u.jobId,
    name: u.name,
    prompt: '',
    schedule: '',
    scheduleDisplay: '',
    skills: [],
    deliver: null,
    enabled: u.enabled,
    state: u.enabled ? 'scheduled' : 'paused',
    paused: !u.enabled,
    nextRunAt: u.nextRunAt,
    lastRunAt: null,
    lastStatus: null,
    lastError: null,
    lastDeliveryError: null,
    appDelivery: 'off',
  }));
}

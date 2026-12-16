/**
 * RD chats: the Pulse header's view model (A1, Main.dc.html pins 1-3). Pure, so the
 * caps, "+N more" counts and row copy are tested without rendering.
 *
 * Two sources:
 *   - B1 `/pulse` (lib/pulse.ts usePulse): Needs you, Running, Today.
 *   - An older bridge (`unsupported`): Running comes from `/runs?active=1`
 *     (useActiveRuns, no step/tool fields), Needs you from B2 `/approvals` if the
 *     bridge has that, else hidden; Today is hidden.
 */
import type { ApprovalCardModel } from '@/lib/approvals';
import type { ActiveRun } from '@/lib/chatlist';
import type { InboxItem } from '@/lib/inbox';
import type { Pulse, RunningRun } from '@/lib/pulse';

/** Every Pulse section shows at most this many rows; the rest is "+N more" → Work. */
export const PULSE_SECTION_CAP = 3;

export type BlockedTask = Pulse['needsYou']['blocked'][number];

export type NeedsYouRow = { kind: 'approval'; approval: ApprovalCardModel } | { kind: 'blocked'; task: BlockedTask };

export type PulseView = {
  /** 'pulse' = B1 served it; 'fallback' = older bridge; 'loading' = nothing known yet. */
  source: 'pulse' | 'fallback' | 'loading';
  needsYou: { rows: NeedsYouRow[]; total: number; more: number };
  running: { rows: RunningRun[]; total: number; more: number };
  today: { items: InboxItem[]; more: number };
  /** Nothing in any section: the Pulse collapses to one line. */
  empty: boolean;
};

const more = (total: number, shown: number) => Math.max(0, total - shown);

/** Approvals first, then blocked tasks; the cap counts both. Answered ids are left out at once. */
export function needsYouSection(
  approvals: ApprovalCardModel[],
  approvalsTotal: number,
  blocked: BlockedTask[],
  blockedTotal: number,
  hidden: ReadonlySet<string> = new Set(),
  cap = PULSE_SECTION_CAP,
): PulseView['needsYou'] {
  const live = approvals.filter((a) => !hidden.has(a.approvalId));
  const gone = approvals.length - live.length;
  const all: NeedsYouRow[] = [
    ...live.map((approval) => ({ kind: 'approval' as const, approval })),
    ...blocked.map((task) => ({ kind: 'blocked' as const, task })),
  ];
  const rows = all.slice(0, cap);
  const total = Math.max(all.length, Math.max(0, approvalsTotal - gone) + Math.max(blockedTotal, blocked.length));
  return { rows, total, more: more(total, rows.length) };
}

export function runningSection(items: RunningRun[], total: number, cap = PULSE_SECTION_CAP): PulseView['running'] {
  const rows = items.slice(0, cap);
  const t = Math.max(total, items.length);
  return { rows, total: t, more: more(t, rows.length) };
}

export function todaySection(items: InboxItem[], cap = PULSE_SECTION_CAP): PulseView['today'] {
  return { items: items.slice(0, cap), more: more(items.length, Math.min(items.length, cap)) };
}

/** A `/runs?active=1` row (no B4 fields) as a Running row. */
export function runFromActive(r: ActiveRun, title: string | null): RunningRun {
  return {
    sessionId: r.sessionId,
    runId: r.runId,
    sessionTitle: title,
    startedAt: r.startedAt,
    step: null,
    currentTool: null,
    currentPreview: null,
    awaitingApproval: false,
  };
}

export function buildPulseView(input: {
  pulse: Pulse | null;
  unsupported: boolean;
  /** Fallback only. */
  activeRuns: ActiveRun[];
  /** Fallback only: B2 list, or 'unsupported'/null (hidden). */
  approvals: ApprovalCardModel[] | 'unsupported' | null;
  titleOf: (sessionId: string) => string | null;
  hiddenApprovals?: ReadonlySet<string>;
  /** Today cards dismissed here: hidden at once, before the next poll agrees. */
  hiddenToday?: ReadonlySet<string>;
  /** Today cards opened here: shown read at once. */
  readToday?: ReadonlySet<string>;
}): PulseView {
  const { pulse, unsupported, titleOf } = input;
  const hidden = input.hiddenApprovals ?? new Set<string>();
  const withTitle = (r: RunningRun): RunningRun => (r.sessionTitle ? r : { ...r, sessionTitle: titleOf(r.sessionId) });
  const approvalTitle = (a: ApprovalCardModel): ApprovalCardModel => (a.sessionTitle ? a : { ...a, sessionTitle: titleOf(a.sessionId) });
  let view: Omit<PulseView, 'empty'>;
  if (pulse && !unsupported) {
    const ny = pulse.needsYou;
    view = {
      source: 'pulse',
      needsYou: needsYouSection(ny.approvals.map(approvalTitle), ny.approvalsTotal, ny.blocked, ny.blockedTotal, hidden),
      running: runningSection(pulse.running.items.map(withTitle), pulse.running.total),
      today: todaySection(
        pulse.today
          .filter((t) => !input.hiddenToday?.has(t.eventId))
          .map((t) => (t.readAt === null && input.readToday?.has(t.eventId) ? { ...t, readAt: Date.now() / 1000 } : t)),
      ),
    };
  } else if (unsupported) {
    const list = Array.isArray(input.approvals) ? input.approvals.map(approvalTitle) : [];
    const runs = input.activeRuns.map((r) => runFromActive(r, titleOf(r.sessionId)));
    view = {
      source: 'fallback',
      needsYou: needsYouSection(list, list.length, [], 0, hidden),
      running: runningSection(runs, runs.length),
      today: todaySection([]),
    };
  } else {
    view = { source: 'loading', needsYou: needsYouSection([], 0, [], 0), running: runningSection([], 0), today: todaySection([]) };
  }
  return { ...view, empty: view.needsYou.rows.length === 0 && view.running.rows.length === 0 && view.today.items.length === 0 };
}

// ------------------------------------------------------------------ copy

/** "4m", "1h 5m", "<1m": how long a run has been going. */
export function elapsedText(startedAt: number | null, nowSec: number = Date.now() / 1000): string | null {
  if (startedAt === null) return null;
  const s = Math.max(0, Math.floor(nowSec - startedAt));
  if (s < 60) return '<1m';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

/** The Running row's second line: B4 "Step 6 · web.search “query”", else "running · 4m". */
export function runningLine(r: RunningRun, nowSec: number = Date.now() / 1000): string {
  if (r.awaitingApproval) return 'Waiting for your approval';
  if (r.step !== null || r.currentTool) {
    const parts: string[] = [];
    if (r.step !== null) parts.push(`Step ${r.step}`);
    if (r.currentTool) parts.push(r.currentPreview ? `${r.currentTool} “${r.currentPreview}”` : r.currentTool);
    return parts.join(' · ');
  }
  const e = elapsedText(r.startedAt, nowSec);
  return e ? `running · ${e}` : 'running';
}

const TODAY_KIND: Record<string, string> = {
  brief: 'scheduled',
  alert: 'alert',
  job_failed: 'job failed',
  run_finished: 'finished',
};

/** "7:00 · scheduled" (local time of day · kind). */
export function todayLabel(item: Pick<InboxItem, 'createdAt' | 'kind'>): string {
  const kind = TODAY_KIND[item.kind] ?? item.kind;
  if (item.createdAt === null) return kind;
  const d = new Date(item.createdAt * 1000);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')} · ${kind}`;
}

export const PULSE_COPY = {
  needsYou: 'Needs you',
  running: 'Running',
  today: 'Today',
  quiet: 'All clear: nothing needs you, nothing running.',
  updateBridge: 'Update the bridge for Needs you / Today.',
  blocked: (title: string) => `${title} needs input`,
  more: (n: number) => `+${n} more`,
};

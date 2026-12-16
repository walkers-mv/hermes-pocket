/**
 * RD chats: the Pulse view model — caps, "+N more", empty/collapse, the fallback for a
 * bridge without B1, and the row copy.
 */
import type { ApprovalCardModel } from '@/lib/approvals';
import type { InboxItem } from '@/lib/inbox';
import type { Pulse, RunningRun } from '@/lib/pulse';
import {
  buildPulseView,
  elapsedText,
  needsYouSection,
  PULSE_SECTION_CAP,
  runningLine,
  runningSection,
  todayLabel,
  todaySection,
} from '../model';

const approval = (n: number): ApprovalCardModel => ({
  sessionId: `s${n}`,
  runId: `r${n}`,
  approvalId: `appr_${String(n).padStart(16, '0')}`,
  sessionTitle: `Chat ${n}`,
  command: 'systemctl restart frigate',
  description: 'Run a shell command',
  commandComplete: true,
  expiresAt: null,
  trigger: null,
  answered: null,
});
const blocked = (n: number) => ({ taskId: `t${n}`, title: `Task ${n}`, question: null });
const run = (n: number, extra: Partial<RunningRun> = {}): RunningRun => ({
  sessionId: `s${n}`,
  runId: `run_${n}`,
  sessionTitle: null,
  startedAt: 1000,
  step: null,
  currentTool: null,
  currentPreview: null,
  awaitingApproval: false,
  ...extra,
});
const note = (n: number, extra: Partial<InboxItem> = {}): InboxItem => ({
  eventId: `evt_${String(n).padStart(16, '0')}`,
  kind: 'brief',
  title: `Note ${n}`,
  body: '',
  createdAt: null,
  readAt: null,
  sessionId: null,
  runId: null,
  jobId: null,
  taskId: null,
  approvalId: null,
  expiresAt: null,
  approvalState: null,
  command: null,
  ...extra,
});
const pulse = (p: Partial<Pulse> = {}): Pulse => ({
  needsYou: { approvals: [], approvalsTotal: 0, blocked: [], blockedTotal: 0 },
  running: { items: [], total: 0 },
  today: [],
  upNext: [],
  counts: { unread: 0, approvals: 0, running: 0, blocked: 0 },
  ...p,
});

describe('caps', () => {
  it('Needs you: approvals first, then blocked; at most 3 rows; +N counts the server totals', () => {
    const s = needsYouSection([approval(1), approval(2)], 4, [blocked(1), blocked(2)], 2);
    expect(PULSE_SECTION_CAP).toBe(3);
    expect(s.rows.map((r) => r.kind)).toEqual(['approval', 'approval', 'blocked']);
    expect(s.total).toBe(6);
    expect(s.more).toBe(3);
  });

  it('Needs you: an answered approval leaves at once and the totals drop with it', () => {
    const a = approval(1);
    const s = needsYouSection([a, approval(2)], 2, [], 0, new Set([a.approvalId]));
    expect(s.rows).toHaveLength(1);
    expect(s.total).toBe(1);
    expect(s.more).toBe(0);
  });

  it('Running: 3 rows, "+N more" from the server total', () => {
    const s = runningSection([run(1), run(2), run(3)], 5);
    expect(s.rows).toHaveLength(3);
    expect(s.more).toBe(2);
    expect(runningSection([run(1)], 0).total).toBe(1); // never below what is shown
  });

  it('Today: 3 cards, the rest as "+N more"', () => {
    const s = todaySection([note(1), note(2), note(3), note(4)]);
    expect(s.items).toHaveLength(3);
    expect(s.more).toBe(1);
    expect(todaySection([note(1)]).more).toBe(0);
  });
});

describe('buildPulseView', () => {
  const titleOf = (id: string) => (id === 's2' ? 'Bin day' : null);

  it('B1: sections from the pulse; running titles fall back to the chat list', () => {
    const v = buildPulseView({
      pulse: pulse({ running: { items: [run(2), run(3, { sessionTitle: 'Served' })], total: 2 }, today: [note(1)] }),
      unsupported: false,
      activeRuns: [],
      approvals: null,
      titleOf,
    });
    expect(v.source).toBe('pulse');
    expect(v.running.rows.map((r) => r.sessionTitle)).toEqual(['Bin day', 'Served']);
    expect(v.today.items).toHaveLength(1);
    expect(v.empty).toBe(false);
  });

  it('approvals without a session title take the chat list’s', () => {
    const v = buildPulseView({
      pulse: pulse({ needsYou: { approvals: [{ ...approval(2), sessionTitle: null }, approval(3)], approvalsTotal: 2, blocked: [], blockedTotal: 0 } }),
      unsupported: false,
      activeRuns: [],
      approvals: null,
      titleOf,
    });
    expect(v.needsYou.rows.map((r) => (r.kind === 'approval' ? r.approval.sessionTitle : null))).toEqual(['Bin day', 'Chat 3']);
  });

  it('all empty → empty (the header collapses to one line)', () => {
    const v = buildPulseView({ pulse: pulse(), unsupported: false, activeRuns: [], approvals: null, titleOf });
    expect(v.empty).toBe(true);
  });

  it('no pulse yet → loading (nothing drawn)', () => {
    expect(buildPulseView({ pulse: null, unsupported: false, activeRuns: [], approvals: null, titleOf }).source).toBe('loading');
  });

  it('older bridge: runs from /runs?active=1, approvals from B2, no Today', () => {
    const v = buildPulseView({
      pulse: null,
      unsupported: true,
      activeRuns: [{ sessionId: 's2', runId: 'run_7', startedAt: 1, detached: true, lastSeq: 3 }],
      approvals: [approval(1)],
      titleOf,
    });
    expect(v.source).toBe('fallback');
    expect(v.running.rows[0]).toMatchObject({ runId: 'run_7', sessionTitle: 'Bin day', step: null });
    expect(v.needsYou.rows).toHaveLength(1);
    expect(v.today.items).toEqual([]);
  });

  it('older bridge without B2 either: Needs you hidden', () => {
    const v = buildPulseView({ pulse: null, unsupported: true, activeRuns: [], approvals: 'unsupported', titleOf });
    expect(v.needsYou.rows).toEqual([]);
    expect(v.empty).toBe(true);
  });
});

describe('copy', () => {
  it('runningLine: B4 step + tool + preview', () => {
    expect(runningLine(run(1, { step: 6, currentTool: 'web.search', currentPreview: 'emmabench rubric' }))).toBe(
      'Step 6 · web.search “emmabench rubric”',
    );
    expect(runningLine(run(1, { step: 2 }))).toBe('Step 2');
    expect(runningLine(run(1, { currentTool: 'terminal' }))).toBe('terminal');
  });

  it('runningLine: without B4 fields, "running · 4m"', () => {
    expect(runningLine(run(1, { startedAt: 1000 }), 1000 + 4 * 60 + 5)).toBe('running · 4m');
    expect(runningLine(run(1, { startedAt: null }))).toBe('running');
  });

  it('runningLine: waiting on an approval says so', () => {
    expect(runningLine(run(1, { awaitingApproval: true, step: 3 }))).toBe('Waiting for your approval');
  });

  it('elapsedText', () => {
    expect(elapsedText(null)).toBeNull();
    expect(elapsedText(100, 130)).toBe('<1m');
    expect(elapsedText(0, 65 * 60)).toBe('1h 5m');
    expect(elapsedText(0, 120 * 60)).toBe('2h');
  });

  it('todayLabel: local time · kind', () => {
    const at = new Date(2026, 11, 15, 7, 0).getTime() / 1000;
    expect(todayLabel({ createdAt: at, kind: 'brief' })).toBe('7:00 · scheduled');
    expect(todayLabel({ createdAt: at + 5 * 3600 + 30 * 60, kind: 'alert' })).toBe('12:30 · alert');
    expect(todayLabel({ createdAt: null, kind: 'job_failed' })).toBe('job failed');
  });
});

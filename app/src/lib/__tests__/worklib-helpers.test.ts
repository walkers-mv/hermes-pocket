/**
 * RD worklib pure helpers: inbox → ApprovalCard model (R1/R4), B5 unread, the Up-next
 * timeline and optimistic job switch, the Work chip/section model, B7/B8 parsing and
 * the search fallback filter.
 */
import { needsYou, chipCounts, inboxRows, sectionsFor, stepLine, laneTiles } from '@/components/work/model';
import { approvalModelFor, inboxUnread, isPendingApproval, parseInboxList, parsePendingApprovals, type InboxItem } from '../inbox';
import { applyToggles, clockText, jobsForDay, laterJobs, setJobOn, type Job } from '../jobs';
import { parseBoardSummary } from '../kanban';
import { filterFallback, hrefFor, parseEntries, searchQuery, snippetAround } from '../search';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../AppContext', () => ({ useApp: () => ({ creds: null }) }));

const AP = '0123456789abcdef0123456789abcdef';
let n = 0;
function item(kind: InboxItem['kind'], over: Partial<InboxItem> = {}): InboxItem {
  n += 1;
  return {
    eventId: `evt_${String(n).padStart(16, '0')}`,
    kind,
    title: kind,
    body: '',
    createdAt: n,
    readAt: null,
    sessionId: null,
    runId: null,
    jobId: null,
    taskId: null,
    approvalId: null,
    expiresAt: null,
    approvalState: null,
    command: null,
    ...over,
  };
}
const approval = (over: Partial<InboxItem> = {}) => item('approval', { sessionId: 's1', runId: 'run_1', approvalId: AP, expiresAt: 2_000, approvalState: 'pending', command: 'decoy', ...over });

describe('inbox → ApprovalCard model', () => {
  it('uses only the fetched command for this approval id (R4), never the notification’s', () => {
    const m = approvalModelFor(approval(), { approvalId: AP, command: 'rm -rf build', description: 'recursive delete', expiresAt: 1_500, trigger: null, commandComplete: true });
    expect(m).toMatchObject({ sessionId: 's1', runId: 'run_1', approvalId: AP, command: 'rm -rf build', description: 'recursive delete', expiresAt: 1_500, answered: null });
    const other = approvalModelFor(approval(), { approvalId: 'f'.repeat(32), command: 'git push --force', description: '', expiresAt: 1_500, commandComplete: true });
    expect(other).toMatchObject({ command: '', description: '', expiresAt: 2_000 });
    expect(approvalModelFor(approval(), null)!.command).toBe('');
  });

  it('keeps the earlier expiry; resolved → answered; expired → past; unroutable → null', () => {
    expect(approvalModelFor(approval({ expiresAt: 900 }), { approvalId: AP, command: 'x', description: '', expiresAt: 5_000, commandComplete: true })!.expiresAt).toBe(900);
    expect(approvalModelFor(approval({ approvalState: 'resolved' }), null)!.answered).toEqual({ choice: null });
    expect(approvalModelFor(approval({ approvalState: 'expired' }), null)!.expiresAt).toBe(0);
    expect(approvalModelFor(approval({ runId: null }), null)).toBeNull();
    expect(approvalModelFor(item('brief'), null)).toBeNull();
  });

  it('parses the B3 trigger on pending approvals', () => {
    const [p] = parsePendingApprovals({ data: [{ approval_id: AP, command: 'x', description: '', expires_at: 1, trigger: { label: 'Ask · recursive delete', rule: 'ask', pattern_keys: ['rm_r'], smart: false } }] });
    expect(p.trigger).toEqual({ label: 'Ask · recursive delete', rule: 'ask', patternKeys: ['rm_r'], smart: false });
  });

  it('B5 unread when the bridge sends it, else counted; pending approvals by state and clock', () => {
    const l = parseInboxList({ data: [], unread: 7 });
    expect(l.unread).toBe(7);
    expect(inboxUnread(l)).toBe(7);
    expect(inboxUnread({ items: [item('brief'), item('alert', { readAt: 1 })], unread: null })).toBe(1);
    expect(parseInboxList({ data: [] }).unread).toBeNull();
    expect(isPendingApproval(approval(), 1_000)).toBe(true);
    expect(isPendingApproval(approval(), 3_000)).toBe(false);
    expect(isPendingApproval(approval({ approvalState: 'resolved' }), 1_000)).toBe(false);
  });
});

const job = (id: string, nextRunAt: number | null, paused = false): Job => ({
  id,
  name: id,
  prompt: '',
  schedule: '',
  scheduleDisplay: '',
  skills: [],
  deliver: null,
  enabled: !paused,
  state: paused ? 'paused' : 'scheduled',
  paused,
  nextRunAt,
  lastRunAt: null,
  lastStatus: null,
  lastError: null,
  lastDeliveryError: null,
  appDelivery: 'off',
});

describe('jobs: Up next', () => {
  const noon = new Date(2026, 11, 15, 12, 0).getTime();
  const at = (h: number, dayOffset = 0) => new Date(2026, 11, 15 + dayOffset, h, 0).getTime() / 1000;

  it('today only, in time order, paused included; the rest is Later (unscheduled last)', () => {
    const jobs = [job('late', at(22), true), job('early', at(7)), job('tomorrow', at(7, 1)), job('never', null), job('yesterday', at(23, -1))];
    expect(jobsForDay(jobs, noon).map((j) => j.id)).toEqual(['early', 'late']);
    expect(laterJobs(jobs, noon).map((j) => j.id)).toEqual(['yesterday', 'tomorrow', 'never']);
    expect(clockText(at(7))).toBe('07:00');
  });

  it('in-flight flips show through a refetch; setJobOn calls pause/resume and falls back to the optimistic job', async () => {
    const shown = applyToggles([job('a', 1), job('b', 2, true)], { a: false, b: true });
    expect(shown.map((j) => [j.id, j.paused])).toEqual([['a', true], ['b', false]]);
    const action = jest.fn(async () => null);
    const out = await setJobOn({ action }, job('a', 1), false);
    expect(action).toHaveBeenCalledWith('a', 'pause');
    expect(out).toMatchObject({ id: 'a', paused: true, enabled: false });
    await setJobOn({ action }, job('b', 1, true), true);
    expect(action).toHaveBeenLastCalledWith('b', 'resume');
  });
});

describe('Work model', () => {
  it('sections per chip; Needs you first under All; Board hidden without kanban', () => {
    expect(sectionsFor('all', true)[0]).toBe('needs');
    expect(sectionsFor('all', false)).toEqual(['needs', 'running', 'inbox', 'upnext']);
    expect(sectionsFor('board', false)).toEqual([]);
    expect(sectionsFor('runs', true)).toEqual(['running']);
  });

  it('fallback Needs you: pending approval notifications, oldest first, deduped; blocked needs-you tasks', () => {
    const a1 = approval({ createdAt: 5 });
    const a2 = approval({ createdAt: 1, approvalId: 'b'.repeat(32) });
    const dup = approval({ createdAt: 9 });
    const done = approval({ approvalState: 'resolved', approvalId: 'c'.repeat(32) });
    const ny = needsYou(null, { items: [a1, a2, dup, done], hasMore: false, unread: null }, [
      { id: 't1', title: 'Pick a disk', note: 'Which one?', needsYou: true } as never,
      { id: 't2', title: 'Waiting on CI', note: null, needsYou: false } as never,
    ], 1_000);
    expect(ny.approvals.map((a) => a.approvalId)).toEqual(['b'.repeat(32), AP]);
    expect(ny.blocked).toEqual([{ taskId: 't1', title: 'Pick a disk', question: 'Which one?' }]);
  });

  it('Inbox rows: under All no approvals, unread first, capped; under Inbox everything', () => {
    const items = [approval(), item('brief', { readAt: 1 }), item('alert'), item('brief'), item('job_failed'), item('run_finished')];
    const list = { items, hasMore: false, unread: null };
    const all = inboxRows(list, 'all');
    expect(all).toHaveLength(3);
    expect(all.every((i) => i.kind !== 'approval' && i.readAt === null)).toBe(true);
    expect(inboxRows(list, 'inbox')).toHaveLength(6);
  });

  it('chip counts and step line', () => {
    expect(chipCounts(null, { items: [item('brief')], hasMore: false, unread: 4 }, [], [job('a', 1)])).toEqual({ inbox: 4, runs: 0, jobs: 1 });
    expect(chipCounts(null, null, [], null)).toEqual({ inbox: null, runs: 0, jobs: null });
    // Not known yet (no Pulse, fallback not live): no "Runs 0".
    expect(chipCounts(null, null, [], null, false).runs).toBeNull();
    const r = { sessionId: 's', runId: 'r', sessionTitle: null, startedAt: 1, step: 6, currentTool: 'web.search', currentPreview: 'q', awaitingApproval: false };
    expect(stepLine(r)).toBe('Step 6 · web.search “q”');
    expect(stepLine({ ...r, awaitingApproval: true })).toBe('Waiting for your approval');
    expect(stepLine({ ...r, step: null, currentTool: null })).toBeNull();
  });

  it('lane tiles: triage, ready, running, blocked with counts', () => {
    const b = parseBoardSummary({ lanes: [{ id: 'ready', count: 3 }, { id: 'blocked', count: 1 }] });
    expect(laneTiles(b).map((t) => [t.id, t.count])).toEqual([['triage', 0], ['ready', 3], ['running', 0], ['blocked', 1]]);
    expect(laneTiles(null)).toEqual([]);
  });
});

describe('search', () => {
  it('parses B7/B8 items, drops unknown types, resolves signed URLs on this bridge only', () => {
    const { items, truncated } = parseEntries(
      {
        items: [
          { type: 'artifact', id: 'a.html', title: 'A', preview: '', preview_text: 'Hello', thumb_url: '/a/t/x.png', updated_at: 3 },
          { type: 'artifact', id: 'b.html', title: 'B', thumb_url: 'https://evil.example/x.png' },
          { type: 'note', id: 'pg_1', title: 'N', preview: 'text', root: 'home', path: 'n.md' },
          { type: 'video', id: 'v' },
          { type: 'note', id: 'pg_1', title: 'dup' },
        ],
        truncated: true,
      },
      'https://box',
      'preview',
    );
    expect(truncated).toBe(true);
    expect(items.map((i) => i.id)).toEqual(['a.html', 'b.html', 'pg_1']);
    expect(items[0]).toMatchObject({ thumbUrl: 'https://box/a/t/x.png', previewText: 'Hello', snippet: 'Hello' });
    const [b8] = parseEntries({ items: [{ type: 'artifact', id: 'p.html', title: 'P', preview: 'Only preview' }] }, 'https://box', 'preview').items;
    expect(b8.previewText).toBe('Only preview');
    expect(items[1].thumbUrl).toBeNull();
    expect(items[2]).toMatchObject({ snippet: 'text', root: 'home', path: 'n.md' });
  });

  it('query bounds, snippet window, fallback filter by type, routes', () => {
    expect(searchQuery(' a ')).toBeNull();
    expect(searchQuery('  ab ')).toBe('ab');
    expect(snippetAround('x'.repeat(200) + 'needle' + 'y'.repeat(200), 'needle', 40)).toMatch(/^….*needle.*…$/);
    const src = {
      library: [{ id: 'e.html', kind: 'artifact' as const, title: 'Energy', mime: 'text/html', size: null, createdAt: 1, sessionId: null, thumbUrl: null, url: null, pinned: false }],
      skills: [{ name: 'energy-report', description: null, category: null }],
      memory: { memory: { text: 'nothing here', mtime: 1 }, user: { text: 'Tracks energy use', mtime: 2 }, persona: null, errors: [] },
    };
    expect(filterFallback('energy', src, ['artifact', 'skill', 'agent']).map((e) => `${e.type}:${e.id}`)).toEqual(['artifact:e.html', 'skill:energy-report', 'agent:user']);
    expect(filterFallback('energy', src, ['skill']).map((e) => e.id)).toEqual(['energy-report']);
    expect(hrefFor({ type: 'skill', id: 'x' })).toBe('/agent/skills');
    expect(hrefFor({ type: 'agent', id: 'persona' })).toEqual({ pathname: '/agent/doc', params: { which: 'persona' } });
  });
});

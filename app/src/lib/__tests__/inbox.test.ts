/**
 * w1-inbox: wire parsing, filter chips, the approval state machine, card
 * routing, deep links and the client's requests (fake fetch, no network).
 */
import { ApiError } from '../api';
import {
  applyFilter,
  approvalOutcome,
  approvalView,
  canAnswer,
  formatCountdown,
  InboxClient,
  parseInboxItem,
  parseInboxList,
  parsePendingApprovals,
  pendingFor,
  targetFor,
  unreadCounts,
  type ApprovalLocal,
  type InboxItem,
} from '../inbox';
import { routeForSystemPath } from '../push';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

const EID = 'evt_0123456789abcdef';
const raw = (over: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({
  event_id: EID,
  kind: 'brief',
  title: 'Morning brief',
  body: 'Three things',
  data,
  created_at: 1000,
  read_at: null,
  dismissed_at: null,
  ...over,
});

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

describe('parse', () => {
  it('reads a brief with its job and cron session', () => {
    const it = parseInboxItem(raw({}, { job_id: 'abc123', session_id: 'cron_abc123_20261127' }))!;
    expect(it).toMatchObject({ kind: 'brief', jobId: 'abc123', sessionId: 'cron_abc123_20261127', readAt: null, approvalState: null });
  });

  it('reads an approval: run, expiry (number or ISO), state at top level or in data, command', () => {
    const a = parseInboxItem(
      raw({ kind: 'approval', state: 'pending' }, { session_id: 's1', run_id: 'run_1', approval_id: 'ap1', expires_at: 1060, command: 'rm -rf build' }),
    )!;
    expect(a).toMatchObject({ runId: 'run_1', approvalId: 'ap1', expiresAt: 1060, approvalState: 'pending', command: 'rm -rf build' });
    const b = parseInboxItem(raw({ kind: 'approval' }, { expires_at: '1970-01-01T00:17:40Z', state: 'expired' }))!;
    expect(b.expiresAt).toBe(1060);
    expect(b.approvalState).toBe('expired');
  });

  it('drops malformed, dismissed and unknown-kind rows; bad ids in data become null', () => {
    expect(parseInboxItem(raw({ event_id: 'short' }))).toBeNull();
    expect(parseInboxItem(raw({ kind: 'spam' }))).toBeNull();
    expect(parseInboxItem(raw({ title: ' ' }))).toBeNull();
    expect(parseInboxItem(raw({ dismissed_at: 5 }))).toBeNull();
    expect(parseInboxItem(raw({}, { session_id: '../etc' }))!.sessionId).toBeNull();
    const list = parseInboxList({ object: 'list', data: [raw(), { nope: 1 }], has_more: true });
    expect(list.items).toHaveLength(1);
    expect(list.hasMore).toBe(true);
    expect(() => parseInboxList({})).toThrow(ApiError);
  });
});

describe('filters', () => {
  const items = [
    item('approval'),
    item('job_failed', { readAt: 5 }),
    item('alert'),
    item('brief'),
    item('brief', { readAt: 9 }),
    item('run_finished'),
  ];

  it('Needs you = approval + job_failed; Alerts; Briefs; All', () => {
    expect(applyFilter(items, 'needs').map((i) => i.kind)).toEqual(['approval', 'job_failed']);
    expect(applyFilter(items, 'alerts').map((i) => i.kind)).toEqual(['alert']);
    expect(applyFilter(items, 'briefs').map((i) => i.kind)).toEqual(['brief', 'brief']);
    expect(applyFilter(items, 'all')).toHaveLength(6);
  });

  it('counts unread per chip', () => {
    expect(unreadCounts(items)).toEqual({ needs: 1, alerts: 1, briefs: 1, all: 4 });
  });
});

describe('approval state machine', () => {
  const pending = { approvalState: 'pending' as const, expiresAt: 1060 };
  const idle: ApprovalLocal = { phase: 'idle' };

  it('pending → sending → resolved', () => {
    const v0 = approvalView(pending, idle, 1000);
    expect(v0).toEqual({ status: 'pending', secondsLeft: 60, error: null });
    expect(canAnswer(v0)).toBe(true);

    const v1 = approvalView(pending, { phase: 'sending', choice: 'once' }, 1001);
    expect(v1.status).toBe('sending');
    expect(canAnswer(v1)).toBe(false);

    const local = approvalOutcome('once', null);
    expect(local).toEqual({ phase: 'answered', choice: 'once' });
    // Even after the expiry passes, an answered approval stays resolved.
    expect(approvalView(pending, local, 2000)).toEqual({ status: 'resolved', choice: 'once' });
  });

  it('expired disables the buttons, by clock or by the bridge', () => {
    const byClock = approvalView(pending, idle, 1060);
    expect(byClock.status).toBe('expired');
    expect(canAnswer(byClock)).toBe(false);
    const byBridge = approvalView({ approvalState: 'expired', expiresAt: 9999 }, idle, 1000);
    expect(byBridge.status).toBe('expired');
    expect(canAnswer(byBridge)).toBe(false);
  });

  it('a bridge "resolved" wins (answered elsewhere, e.g. Telegram)', () => {
    expect(approvalView({ approvalState: 'resolved', expiresAt: 1060 }, idle, 1000)).toEqual({ status: 'resolved', choice: null });
  });

  it('409/404 → closed; network → retryable error', () => {
    const gone = approvalOutcome('deny', new ApiError('x', 409, 'http', { code: 'approval_not_active' }));
    expect(gone).toEqual({ phase: 'gone' });
    expect(approvalView(pending, gone, 1000).status).toBe('closed');
    expect(approvalOutcome('deny', new ApiError('x', 404, 'not_found')).phase).toBe('gone');
    const net = approvalOutcome('once', new ApiError('Network request failed', null, 'network'));
    expect(net.phase).toBe('error');
    const v = approvalView(pending, net, 1000);
    expect(v.status).toBe('pending');
    expect(canAnswer(v)).toBe(true);
  });

  it('countdown text', () => {
    expect(formatCountdown(42)).toBe('42s');
    expect(formatCountdown(61)).toBe('1:01');
  });
});

describe('routing', () => {
  it('job_failed → /jobs/{id}; brief/alert → cron session; approval → its Inbox page', () => {
    expect(targetFor(item('job_failed', { jobId: 'j1', sessionId: 'cron_j1_1' }))).toBe('/jobs/j1');
    expect(targetFor(item('job_failed', { sessionId: 'cron_j1_1' }))).toBe('/session/cron_j1_1');
    expect(targetFor(item('brief', { jobId: 'j1', sessionId: 'cron_j1_1' }))).toBe('/session/cron_j1_1');
    expect(targetFor(item('alert', { jobId: 'j1' }))).toBe('/jobs/j1');
    const a = item('approval', { sessionId: 's', runId: 'r' });
    expect(targetFor(a)).toBe(`/inbox/${a.eventId}`);
    const bare = item('brief');
    expect(targetFor(bare)).toBe(`/inbox/${bare.eventId}`);
  });

  it('dispatcher gate alert (data.task_id) → /kanban/{id}; other alerts unchanged', async () => {
    const parsed = parseInboxItem(raw({ kind: 'alert' }, { task_id: 't_837244be' }))!;
    expect(parsed.taskId).toBe('t_837244be');
    expect(targetFor(parsed)).toBe('/kanban/t_837244be');
    expect(parseInboxItem(raw({ kind: 'alert' }, { task_id: '../settings' }))!.taskId).toBeNull();
    expect(targetFor(item('alert', { sessionId: 'cron_j1_1' }))).toBe('/session/cron_j1_1');
    // Only alerts route by task: a brief carrying a task id (none do today) keeps its old route.
    expect(targetFor(item('brief', { taskId: 't_1', sessionId: 'cron_j1_1' }))).toBe('/session/cron_j1_1');
  });

  it('push deep links hermes://inbox/{id} still land on the Inbox item route', () => {
    expect(routeForSystemPath(`hermes://inbox/${EID}`)).toBe(`/inbox/${EID}`);
    expect(routeForSystemPath(`/inbox/${EID}`)).toBe(`/inbox/${EID}`);
    expect(routeForSystemPath('hermes://inbox/bad')).toBe('/');
  });
});

describe('InboxClient', () => {
  const calls: { url: string; method: string; body: string | undefined; auth: string }[] = [];
  const fetchImpl = jest.fn(async (url: string, init: { method: string; body?: string; headers: Record<string, string> }) => {
    calls.push({ url, method: init.method, body: init.body, auth: init.headers.Authorization });
    if (url.endsWith('/approval')) return new Response(JSON.stringify({ error: { code: 'approval_not_active' } }), { status: 409 });
    if (url.includes('/notifications?')) return new Response(JSON.stringify({ object: 'list', data: [raw()], has_more: false }));
    return new Response(JSON.stringify(raw()));
  });
  const client = new InboxClient('https://box', 'tok', fetchImpl as never);

  beforeEach(() => {
    calls.length = 0;
  });

  it('lists, reads, dismisses with the device token', async () => {
    expect((await client.list()).items).toHaveLength(1);
    await client.markRead(EID);
    await client.dismiss(EID);
    expect(calls.map((c) => `${c.method} ${c.url.replace('https://box', '')}`)).toEqual([
      'GET /notifications?limit=100',
      `POST /notifications/${EID}/read`,
      `POST /notifications/${EID}/dismiss`,
    ]);
    expect(calls.every((c) => c.auth === 'Bearer tok')).toBe(true);
  });

  it('approval posts once/deny with its approval_id; 409 surfaces as ApiError with the code; never "always"', async () => {
    const AP = '0123456789abcdef0123456789abcdef';
    await expect(client.answerApproval('s1', 'run_1', AP, 'once')).rejects.toMatchObject({ status: 409, serverCode: 'approval_not_active' });
    expect(calls[0].url).toBe('https://box/sessions/s1/runs/run_1/approval');
    expect(JSON.parse(calls[0].body!)).toEqual({ choice: 'once', approval_id: AP });
    await expect(client.answerApproval('s1', 'run_1', AP, 'always' as never)).rejects.toThrow('unsupported');
    await expect(client.answerApproval('s1', 'run_1', AP, 'session' as never)).rejects.toThrow('unsupported');
    await expect(client.answerApproval('s1', 'run_1', 'run_1:1', 'once')).rejects.toThrow('approval id');
    expect(calls).toHaveLength(1);
  });

  it('R4: pendingApprovals parses the bridge list; pendingFor binds by id', async () => {
    const AP = '0123456789abcdef0123456789abcdef';
    const OTHER = 'fedcba9876543210fedcba9876543210';
    const list = parsePendingApprovals({
      object: 'list',
      data: [
        { approval_id: OTHER, command: 'git push --force', description: '', expires_at: 1060 },
        { approval_id: AP, command: 'rm -rf build', description: 'recursive delete', expires_at: 1060 },
        { approval_id: 'bad', command: 'x' },
      ],
    });
    expect(list.map((a) => a.approvalId)).toEqual([OTHER, AP]);
    expect(pendingFor({ approvalId: AP }, list)).toMatchObject({ command: 'rm -rf build', description: 'recursive delete' });
    expect(pendingFor({ approvalId: 'run_1:1' }, list)).toBeNull(); // never another approval of the run
    expect(pendingFor({ approvalId: null }, list)).toBeNull();
    expect(pendingFor({ approvalId: AP }, [{ approvalId: AP, command: ' ', description: '', expiresAt: null, commandComplete: false }])).toBeNull();
    expect(() => parsePendingApprovals({})).toThrow();
  });
});

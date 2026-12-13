/**
 * lib/kanban.ts against docs/design/kanban-api.md: parsers take the documented
 * shapes exactly, the client hits the documented routes, the optimistic overlay
 * reconciles only on a poll that started after the mutation settled.
 * All task data is TEST FIXTURE data.
 */
import {
  KanbanApi,
  LANES,
  isAlreadyAnswered,
  overlayStore,
  parseBoardSummary,
  parseDetail,
  parseLanePage,
  parseTask,
  type KanbanTask,
} from '../kanban';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../AppContext', () => ({ useApp: () => ({}) }));

const TASK = {
  id: 'k_3f9a1c2b7d10',
  board: 'default',
  lane: 'blocked',
  title: 'Fixture title',
  note: 'Fixture note',
  note_kind: 'warn',
  assignee: '@ops',
  workspace: '~/fixture',
  created_at: 1764320000.12,
  updated_at: 1764323600.5,
  moved_at: 1764323600.5,
  blocked_at: 1764323600.5,
  needs_you: true,
};

it('v1 lane hints imply no worker or dispatcher (softened copy, 28 Nov)', () => {
  expect(Object.fromEntries(LANES.map((l) => [l.id, l.hint]))).toEqual({
    triage: 'New tasks. Not yet sorted or assigned.',
    todo: 'Planned, waiting on something first.',
    ready: 'Ready to be picked up.',
    running: 'Being worked on.',
    blocked: 'Stopped until someone answers. These need you.',
    done: 'Completed tasks, newest first.',
  });
  for (const l of LANES) expect(l.hint).not.toMatch(/worker|dispatcher|heartbeat|agent|orchestrator/i);
});

describe('parsers', () => {
  it('Task', () => {
    expect(parseTask(TASK)).toEqual({
      id: 'k_3f9a1c2b7d10',
      board: 'default',
      lane: 'blocked',
      title: 'Fixture title',
      note: 'Fixture note',
      noteKind: 'warn',
      assignee: '@ops',
      workspace: '~/fixture',
      createdAt: 1764320000.12,
      updatedAt: 1764323600.5,
      movedAt: 1764323600.5,
      blockedAt: 1764323600.5,
      needsYou: true,
    });
    expect(parseTask({ ...TASK, lane: 'nope' })).toBeNull();
    expect(parseTask({ ...TASK, note: null, note_kind: null, assignee: null })).toMatchObject({ note: null, noteKind: null, assignee: null });
  });

  it('Task detail: question, links, runs (log handle), comments', () => {
    const d = parseDetail({
      ...TASK,
      question: { text: 'Fixture q?', asked_at: 1764323600.5 },
      links: [
        { type: 'depends_on', task: { id: 'k_a', title: 'A', lane: 'done' } },
        { type: 'blocks', task: { id: 'k_b', title: 'B', lane: 'todo' } },
        { type: 'weird', task: { id: 'k_c', title: 'C', lane: 'todo' } },
      ],
      runs: [
        { id: 7, label: 'Run 2', created_at: 1764323000.0, started_at: 1764322990.0, log: { session_id: '20261128_101500_ab12cd' } },
        { id: 6, label: 'Run 1', created_at: 1764320000.0, started_at: null, log: null },
      ],
      comments: [
        { id: 41, author: 'alice', author_kind: 'user', kind: 'comment', body: 'x', created_at: 1764323700.0 },
        { id: 42, author: 'alice', author_kind: 'user', kind: 'decision', body: 'Approved', created_at: 1764323800.0 },
      ],
      comments_truncated: true,
    })!;
    expect(d.question).toEqual({ text: 'Fixture q?', askedAt: 1764323600.5 });
    expect(d.links).toEqual([
      { type: 'depends_on', task: { id: 'k_a', title: 'A', lane: 'done' } },
      { type: 'blocks', task: { id: 'k_b', title: 'B', lane: 'todo' } },
    ]);
    expect(d.runs.map((r) => [r.id, r.logSessionId, r.startedAt])).toEqual([
      [7, '20261128_101500_ab12cd', 1764322990.0],
      [6, null, null],
    ]);
    expect(d.comments.map((c) => [c.id, c.kind])).toEqual([
      [41, 'comment'],
      [42, 'decision'],
    ]);
    expect(d.commentsTruncated).toBe(true);
    expect(parseDetail({ ...TASK, question: null })!.question).toBeNull();
  });

  it('board summary: always six lanes in order, blocked alert', () => {
    const s = parseBoardSummary({
      board: { id: 'default', name: 'default' },
      default_lane: 'running',
      lanes: [
        { id: 'done', label: 'Done', count: 9 },
        { id: 'blocked', label: 'Blocked', count: 1 },
      ],
      blocked: { count: 1, needs_you: 1, alert: true },
    });
    expect(s.lanes.map((l) => [l.id, l.count])).toEqual([
      ['triage', 0],
      ['todo', 0],
      ['ready', 0],
      ['running', 0],
      ['blocked', 1],
      ['done', 9],
    ]);
    expect(s.blocked).toEqual({ count: 1, needsYou: 1, alert: true });
    expect(s.defaultLane).toBe('running');
  });

  it('lane page', () => {
    expect(parseLanePage({ lane: 'running', items: [{ ...TASK, lane: 'running' }, { bad: 1 }], next: '1.5:k_x' }, 'running')).toMatchObject({
      lane: 'running',
      items: [{ id: 'k_3f9a1c2b7d10' }],
      next: '1.5:k_x',
    });
    expect(parseLanePage({ lane: 'done', items: [], next: null }, 'done').next).toBeNull();
  });
});

describe('client routes', () => {
  const calls: { url: string; method: string; body?: unknown; auth: string }[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: {} };
  const fetchImpl = jest.fn(async (url: string, init: { method: string; body?: string; headers: Record<string, string> }) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.Authorization });
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  });
  const api = new KanbanApi('https://box', 'devtok', fetchImpl as never);
  beforeEach(() => {
    calls.length = 0;
    reply = { status: 200, body: { ...TASK, question: null, links: [], runs: [], comments: [] } };
  });

  it.each([
    ['board', () => api.board(), 'GET', '/kanban/boards/default', undefined],
    ['boards', () => api.boards(), 'GET', '/kanban/boards', undefined],
    ['lane', () => api.lane('running'), 'GET', '/kanban/boards/default/lanes/running/tasks?limit=50', undefined],
    ['lane page 2', () => api.lane('done', { before: '1.5:k_x', limit: 20 }), 'GET', '/kanban/boards/default/lanes/done/tasks?limit=20&before=1.5%3Ak_x', undefined],
    ['task', () => api.task('k_1'), 'GET', '/kanban/tasks/k_1', undefined],
    ['create', () => api.create(' T '), 'POST', '/kanban/tasks', { title: 'T', lane: 'triage' }],
    ['move', () => api.move('k_1', 'done'), 'POST', '/kanban/tasks/k_1/move', { lane: 'done' }],
    ['move+question', () => api.move('k_1', 'blocked', ' q? '), 'POST', '/kanban/tasks/k_1/move', { lane: 'blocked', question: 'q?' }],
    ['question dropped off blocked', () => api.move('k_1', 'ready', 'q?'), 'POST', '/kanban/tasks/k_1/move', { lane: 'ready' }],
    ['approve', () => api.decide('k_1', 'approve'), 'POST', '/kanban/tasks/k_1/approve', {}],
    ['deny', () => api.decide('k_1', 'deny'), 'POST', '/kanban/tasks/k_1/deny', {}],
  ])('%s', async (_n, call, method, path, body) => {
    await call();
    expect(calls[0]).toEqual({ url: `https://box${path}`, method, body, auth: 'Bearer devtok' });
  });

  it('comment', async () => {
    reply = { status: 201, body: { id: 41, author: 'alice', author_kind: 'user', kind: 'comment', body: 'b', created_at: 1 } };
    expect(await api.comment('k_1', 'b')).toMatchObject({ id: 41, author: 'alice' });
    expect(calls[0]).toMatchObject({ method: 'POST', url: 'https://box/kanban/tasks/k_1/comments', body: { body: 'b' } });
  });

  it('409 no_pending_question is recognisable', async () => {
    reply = { status: 409, body: { error: { code: 'no_pending_question', message: 'No pending question' } } };
    const e = await api.decide('k_1', 'approve').catch((x) => x);
    expect(isAlreadyAnswered(e)).toBe(true);
    expect(e.info.code).toBe('no_pending_question');
  });
});

describe('optimistic overlay', () => {
  const t = parseTask(TASK) as KanbanTask;
  beforeEach(() => overlayStore.reset());

  it('applies at once, survives a poll that started before it settled, drops on the next one', async () => {
    const before = overlayStore.pollStarted();
    let done!: () => void;
    const p = overlayStore.mutate(t, { patch: { lane: 'ready', needsYou: false } }, () => new Promise<void>((r) => (done = r)));
    expect(overlayStore.apply(t).lane).toBe('ready');
    expect(overlayStore.adjustCounts([{ id: 'blocked', label: 'Blocked', count: 1 }, { id: 'ready', label: 'Ready', count: 0 }]).map((l) => l.count)).toEqual([0, 1]);
    expect(overlayStore.movedInto('ready').map((x) => x.id)).toEqual([t.id]);
    done();
    await p;
    overlayStore.reconcile(before); // stale poll: still overlaid
    expect(overlayStore.apply(t).lane).toBe('ready');
    const after = overlayStore.pollStarted();
    overlayStore.reconcile(after);
    expect(overlayStore.apply(t).lane).toBe('blocked'); // server truth wins (here: unchanged fixture)
  });

  it('a poll in flight during a comment POST: the server copy replaces the pending one, an older same-text comment does not', async () => {
    const old = { id: 5, author: 'alice', authorKind: 'user' as const, kind: 'comment' as const, body: 'Same text', createdAt: 1 };
    const d = { ...parseDetail({ ...TASK, comments: [] })!, comments: [old] };
    const pending = { id: 'local-1', author: '', authorKind: 'user' as const, kind: 'comment' as const, body: 'Same text', createdAt: 2, pending: true };
    let done!: () => void;
    const p = overlayStore.mutate(d, { comment: pending }, () => new Promise<void>((r) => (done = r)));
    // Before the server has it: old + pending.
    expect(overlayStore.apply(d).comments.map((c) => c.id)).toEqual([5, 'local-1']);
    // A poll that started before the POST settled already carries the stored comment (41): no duplicate.
    const withNew = { ...d, comments: [old, { ...old, id: 41, createdAt: 3 }] };
    expect(overlayStore.apply(withNew).comments.map((c) => c.id)).toEqual([5, 41]);
    done();
    await p;
  });

  it('a failed mutation drops its overlay', async () => {
    await expect(overlayStore.mutate(t, { patch: { lane: 'ready' } }, async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(overlayStore.apply(t).lane).toBe('blocked');
  });
});

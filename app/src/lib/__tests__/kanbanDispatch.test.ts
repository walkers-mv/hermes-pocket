/**
 * Dispatcher client + copy (docs/design/kanban-dispatcher.md §6, v2.2c). Fixtures are
 * real bridge phone-route responses (fixtures/kd/README.md says which bridge test each
 * replays), captured at kd-phase1 008b01a (detail `dispatch` block + active.holder included).
 */
import { ApiError } from '../api';
import { KanbanApi, isLiveLease, parseDetail, parseDispatchStatus, parseLanePage, parseLease, parseRunEvents, parseTaskDispatch } from '../kanban';
import {
  DENY_COPY,
  ERROR_COPY,
  REASON_COPY,
  claimedLine,
  dispatchLive,
  errorCopy,
  eventLine,
  gateLabel,
  heartbeatLine,
  isDispatchTask,
  isKanbanUnavailable,
  laneHintFor,
  leaseLine,
  mayDecideDispatch,
  mergeParams,
  mergePolicy,
  nextStepCopy,
  reasonCopy,
  shortAge,
  workspaceWarning,
} from '../kanbanDispatch';
import { parseHealth } from '../protocol';
import detailRunning from './fixtures/kd/detail_running.json';
import detailMergeGate from './fixtures/kd/detail_merge_gate.json';
import dispatchActive from './fixtures/kd/dispatch_active.json';
import dispatchIdle from './fixtures/kd/dispatch_idle.json';
import dispatchOff from './fixtures/kd/dispatch_off.json';
import laneRunning from './fixtures/kd/lane_running.json';
import moveRunning409 from './fixtures/kd/move_running_409.json';
import revoke404 from './fixtures/kd/revoke_404.json';
import runEvents from './fixtures/kd/run_events.json';
import stop200 from './fixtures/kd/stop_200.json';
import stop409 from './fixtures/kd/stop_409.json';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../AppContext', () => ({ useApp: () => ({}) }));

const TID = detailRunning.id;
const ALIVE = dispatchActive.active.last_alive_at;
const nowAt = (secondsAfterAlive: number) => (ALIVE + secondsAfterAlive) * 1000;
const DISPATCH = detailRunning.dispatch;
const MERGE_GATE = detailMergeGate.dispatch.gate;

describe('parsers (real bridge responses)', () => {
  it('detail without a dispatch block (an older bridge) parses with dispatch null', () => {
    const { dispatch: _omit, ...old } = detailRunning;
    expect(_omit).toBeTruthy();
    const d = parseDetail(old)!;
    expect(d.dispatch).toBeNull();
    expect([d.lane, d.note, d.noteKind, d.assignee, d.workspace]).toEqual(['running', 'Tests pass', 'heartbeat', '@kd', 'kd-scratch']);
    expect(d.runs).toEqual([{ id: 2, label: 'Run 1 · running', createdAt: expect.any(Number), startedAt: expect.any(Number), logSessionId: null }]);
  });

  it('detail with the dispatch block (live lease; gated lease + pending merge gate)', () => {
    const d = parseDetail(detailRunning)!;
    expect(d.dispatch!.lease).toEqual({
      id: DISPATCH.lease.id,
      status: 'active',
      attempt: 1,
      failureLimit: 2,
      holder: 'kd-leader',
      laneName: 'kd-abc123',
      branch: `kd/${TID}`,
      repo: 'kd-scratch',
      lastAliveAt: DISPATCH.lease.last_alive_at,
      lastProgressAt: DISPATCH.lease.last_progress_at,
      cancelRequested: false,
    });
    expect(d.dispatch!.gate).toBeNull();
    const g = parseDetail(detailMergeGate)!;
    expect(g.dispatch!.lease).toMatchObject({ status: 'gated', cancelRequested: true });
    expect(g.dispatch!.gate).toMatchObject({ kind: 'merge', status: 'pending', params: { repo: 'kd-scratch', branch: `kd/${TID}`, into: 'main', head_sha: '1a2b3c4d5e', commits: 3 } });
  });

  it('dispatch block: null, {} and junk are "no dispatch"', () => {
    expect(parseTaskDispatch(null)).toBeNull();
    expect(parseTaskDispatch({ lease: null, gate: null })).toBeNull();
    expect(parseTaskDispatch([1])).toBeNull();
    expect(parseLease({ status: 'active' })).toBeNull();
  });

  it('live lease = offered | active only', () => {
    const l = parseLease(stop200.lease)!;
    expect(isLiveLease(l)).toBe(true);
    expect(isLiveLease({ ...l, status: 'offered' })).toBe(true);
    for (const s of ['gated', 'completed', 'released', 'expired', 'cancelled']) expect(isLiveLease({ ...l, status: s })).toBe(false);
    expect(isLiveLease(null)).toBe(false);
  });

  it('GET /kanban/dispatch (active)', () => {
    const s = parseDispatchStatus(dispatchActive);
    expect(s).toMatchObject({
      enabled: true,
      switchedOn: true,
      reason: null,
      reasons: [],
      leaderSeenAt: dispatchActive.leader.seen_at,
      pickerSeenAt: dispatchActive.picker.seen_at,
      active: { taskId: TID, holder: 'kd-leader', laneName: 'kd-abc123', lastAliveAt: ALIVE, cancelRequested: false, leaderGoneSince: null },
      allowlist: { sha: dispatchActive.allowlist.sha, error: null, repos: [{ name: 'kd-scratch', merge: 'approve' }] },
      claimsToday: 1,
      dailyClaimCap: 6,
    });
    expect(s.credentials.map((c) => [c.id, c.name, c.scope, c.revokedAt])).toEqual([
      [1, 'hermes-picker', 'picker', null],
      [2, 'kd-leader', 'leader', null],
    ]);
  });

  it('GET /kanban/dispatch (idle, off)', () => {
    expect(parseDispatchStatus(dispatchIdle).active).toBeNull();
    const off = parseDispatchStatus(dispatchOff);
    expect([off.enabled, off.switchedOn, off.reason]).toEqual([false, false, 'switched_off']);
  });

  it('run events', () => {
    expect(parseRunEvents(runEvents).map(eventLine)).toEqual(['Claimed', 'Claimed by kd-leader', 'Starting', 'Tests pass']);
  });
});

describe('client routes', () => {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: {} };
  const fetchImpl = jest.fn(async (url: string, init: { method: string; body?: string }) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    return reply.status === 204 ? new Response(null, { status: 204 }) : new Response(JSON.stringify(reply.body), { status: reply.status });
  });
  const api = new KanbanApi('https://box', 'devtok', fetchImpl as never);
  beforeEach(() => {
    calls.length = 0;
  });

  it('dispatch status, switch', async () => {
    reply = { status: 200, body: dispatchActive };
    expect((await api.dispatch()).enabled).toBe(true);
    reply = { status: 200, body: dispatchOff };
    expect((await api.setDispatch(false)).switchedOn).toBe(false);
    expect(calls).toEqual([
      { url: 'https://box/kanban/dispatch', method: 'GET', body: undefined },
      { url: 'https://box/kanban/dispatch', method: 'PUT', body: { enabled: false } },
    ]);
  });

  it('stop → the lease; 409 no_live_lease has its copy', async () => {
    reply = { status: 200, body: stop200 };
    expect((await api.stop(TID))!.cancelRequested).toBe(true);
    expect(calls[0]).toMatchObject({ url: `https://box/kanban/tasks/${TID}/stop`, method: 'POST' });
    reply = stop409;
    const e = await api.stop(TID).catch((x) => x);
    expect(errorCopy(e, 'x')).toBe('Nothing is running this task.');
  });

  it('revoke: 204, and 404 credential_not_found', async () => {
    reply = { status: 204, body: null };
    await expect(api.revokeCredential(2)).resolves.toBeUndefined();
    expect(calls[0]).toMatchObject({ url: 'https://box/kanban/dispatch/credentials/2/revoke', method: 'POST' });
    reply = revoke404;
    expect(errorCopy(await api.revokeCredential(999).catch((x) => x), 'x')).toBe('That credential is already revoked.');
  });

  it('run events route', async () => {
    reply = { status: 200, body: runEvents };
    expect(await api.runEvents(TID, 2)).toHaveLength(4);
    expect(calls[0].url).toBe(`https://box/kanban/tasks/${TID}/runs/2/events`);
  });

  it('create with @kd and a workspace', async () => {
    reply = { status: 201, body: detailRunning };
    await api.create(' T ', 'triage', { assignee: '@kd', workspace: ' kd-scratch ' });
    expect(calls[0].body).toEqual({ title: 'T', lane: 'triage', assignee: '@kd', workspace: 'kd-scratch' });
    await api.create('T');
    expect(calls[1].body).toEqual({ title: 'T', lane: 'triage' });
  });

  it('move to Running: 409 running_is_dispatcher_only has its copy', async () => {
    reply = moveRunning409;
    const e = await api.move(TID, 'running').catch((x) => x);
    expect(errorCopy(e, 'x')).toBe('Only the dispatcher moves cards to Running.');
  });
});

describe('v2.2c error copy: one table', () => {
  it.each([
    ['running_is_dispatcher_only', 409, 'Only the dispatcher moves cards to Running.'],
    ['dependency_open', 409, 'Waiting on a task it depends on. Finish that first.'],
    ['transition_refused', 409, 'Hermes didn’t accept that move. Pull to refresh.'],
    ['link_cycle', 409, 'That would make a loop of dependencies.'],
    ['assignee_is_profile', 400, 'That’s a Hermes profile: Hermes would run it with no approvals. Use @kd to dispatch.'],
    ['task_running', 409, 'It’s running. Stop it before reassigning.'],
    ['native_kanban_unsafe', 503, 'Board is read-only: Hermes’s auto-decompose is on.'],
    ['native_kanban_unavailable', 503, 'Kanban unavailable (Hermes changed or isn’t reachable).'],
    ['no_live_lease', 409, 'Nothing is running this task.'],
  ])('%s', (code, status, copy) => {
    expect(ERROR_COPY[code]).toBe(copy);
    expect(errorCopy(new ApiError('bridge words', status, 'http', { code }), 'fallback')).toBe(copy);
  });

  it('unknown code → the error message; non-errors → fallback', () => {
    expect(errorCopy(new ApiError('bridge words', 409, 'http', { code: 'something_new' }), 'fallback')).toBe('bridge words');
    expect(errorCopy('nope', 'fallback')).toBe('fallback');
  });

  it('dispatch reasons', () => {
    expect(REASON_COPY).toEqual({
      switched_off: 'Dispatch off',
      native_unsafe: 'Hermes could start work on its own: fix kanban config',
      native_unavailable: 'Kanban unavailable',
      kd_is_a_profile: 'A Hermes profile named kd exists',
      allowlist_invalid: 'Allowlist has an error',
      daily_cap: 'Today’s dispatch limit reached',
    });
    expect(reasonCopy(null)).toBeNull();
    expect(reasonCopy('new_reason')).toBe('new_reason');
  });

  it('503 native_kanban_unavailable is the board state; unsafe is not', () => {
    expect(isKanbanUnavailable(new ApiError('x', 503, 'http', { code: 'native_kanban_unavailable' }))).toBe(true);
    expect(isKanbanUnavailable(new ApiError('x', 503, 'http', { code: 'native_kanban_unsafe' }))).toBe(false);
    expect(isKanbanUnavailable(new Error('x'))).toBe(false);
  });
});

describe('heartbeat and hints', () => {
  it('shortAge', () => {
    expect([shortAge(45), shortAge(130), shortAge(7300), shortAge(200000), shortAge(-3)]).toEqual(['45s', '2m', '2h', '2d', '0s']);
  });

  it('heartbeat age, stale after 5 min', () => {
    expect(heartbeatLine(ALIVE, nowAt(120))).toEqual({ text: 'heartbeat 2m ago', stale: false });
    expect(heartbeatLine(ALIVE, nowAt(300))).toEqual({ text: 'heartbeat 5m ago', stale: false });
    expect(heartbeatLine(ALIVE, nowAt(12 * 60))).toEqual({ text: 'no heartbeat for 12m', stale: true });
    expect(heartbeatLine(null, nowAt(0))).toBeNull();
  });

  it('dispatcher copy only while enabled and the leader was seen < 5 min ago', () => {
    const s = parseDispatchStatus(dispatchActive);
    const seen = s.leaderSeenAt!;
    const at = (sec: number) => (seen + sec) * 1000;
    expect(dispatchLive(s, at(60))).toBe('live');
    expect(laneHintFor('ready', 'live')).toBe('The dispatcher picks these up next.');
    expect(laneHintFor('running', 'live')).toBe('A worker has claimed these and is sending heartbeats.');
    expect(dispatchLive(s, at(6 * 60))).toBe('leader_offline');
    expect(dispatchLive({ ...s, leaderSeenAt: null }, at(0))).toBe('leader_offline');
    expect(laneHintFor('running', 'leader_offline')).toBe('Being worked on. Dispatcher leader offline.');
    const off = parseDispatchStatus(dispatchOff);
    expect(dispatchLive(off, at(0))).toBe('off');
    expect(laneHintFor('ready', 'off')).toBe('Ready to be picked up. Dispatcher is off.');
    expect(dispatchLive(null, at(0))).toBe('unknown');
    expect(laneHintFor('ready', 'unknown')).toBe('Ready to be picked up.');
    // Lanes the dispatcher doesn't act on keep the v1 copy in every state.
    for (const live of ['live', 'off', 'leader_offline', 'unknown'] as const) expect(laneHintFor('triage', live)).toBe('New tasks. Not yet sorted or assigned.');
  });

  it('claimed-by and lease lines use only what the bridge sent', () => {
    expect(claimedLine('kd-leader', 'kd-abc123')).toBe('claimed by kd-leader · lane kd-abc123');
    expect(claimedLine(null, 'kd-abc123')).toBe('lane kd-abc123');
    expect(claimedLine(null, null)).toBeNull();
    const l = parseLease(DISPATCH.lease)!;
    expect(leaseLine(l)).toBe('active, attempt 1 of 2');
    expect(leaseLine({ ...l, failureLimit: null })).toBe('active, attempt 1');
    expect(leaseLine({ ...l, cancelRequested: true })).toBe('active, stop requested, attempt 1 of 2');
  });

  it('lane page of the running fixture keeps the heartbeat note kind', () => {
    expect(parseLanePage(laneRunning, 'running').items[0]).toMatchObject({ id: TID, noteKind: 'heartbeat', note: 'Tests pass' });
  });
});

describe('gates', () => {
  const g = parseDetail(detailMergeGate)!.dispatch!.gate!;
  it('the captured gate is the merge gate', () => expect(g.id).toBe(MERGE_GATE.id));

  it('chip label', () => {
    expect(gateLabel(g)).toBe('Merge to main');
    for (const [kind, label] of [
      ['push', 'Push'],
      ['deploy', 'Deploy'],
      ['restart', 'Restart'],
      ['hermes_config', 'Hermes config'],
      ['other', 'Question'],
      ['retry', 'Try again'],
      ['quiet', 'Lane quiet'],
      ['violation', 'Gate check failed'],
    ])
      expect(gateLabel({ ...g, kind, params: {} })).toBe(label);
    expect(gateLabel({ ...g, params: {} })).toBe('Merge');
  });

  it('merge params', () => {
    expect(mergeParams(g)).toEqual([
      { label: 'Repo', value: 'kd-scratch' },
      { label: 'Branch', value: `kd/${TID}` },
      { label: 'Commits', value: '3' },
      { label: 'Head', value: '1a2b3c4d5e' },
    ]);
    expect(mergeParams({ ...g, kind: 'push' })).toEqual([]);
  });

  it('what happens next: by kind + merge policy', () => {
    const s = parseDispatchStatus(dispatchIdle);
    expect(mergePolicy(s, 'kd-scratch')).toBe('approve');
    expect(mergePolicy(s, 'elsewhere')).toBeNull();
    expect(nextStepCopy(g, 'approve')).toBe('The leader will merge this exact commit (1a2b3c4). If the branch moves, it asks again.');
    expect(nextStepCopy(g, 'never')).toMatch(/^Back to Ready; you or t4 run the merge/);
    expect(nextStepCopy(g, null)).toMatch(/^Back to Ready; you or t4 run the merge/);
    for (const k of ['push', 'deploy', 'restart', 'hermes_config']) expect(nextStepCopy({ ...g, kind: k }, null)).toMatch(/never does this itself/);
    expect(nextStepCopy({ ...g, kind: 'retry' }, null)).toMatch(/failure count reset/);
    expect(nextStepCopy({ ...g, kind: 'other' }, null)).toBe('Back to Ready; a fresh lane picks it up with your answer.');
    expect(DENY_COPY).toBe('Deny sends it to Triage.');
  });
});

describe('new task workspace', () => {
  const s = parseDispatchStatus(dispatchIdle);
  it('allowlist names pass; free text is flagged; no status = no flag', () => {
    expect(workspaceWarning('kd-scratch', s)).toBeNull();
    expect(workspaceWarning('~/elsewhere', s)).toBe('Not on the allowlist, won’t be dispatched.');
    expect(workspaceWarning('', s)).toBeNull();
    expect(workspaceWarning('~/elsewhere', null)).toBeNull();
  });
});

describe('R5: dispatch decisions are an admin device\'s', () => {
  it('/health admin is parsed; only an explicit false hides the decisions', () => {
    expect(parseHealth({ admin: true }).admin).toBe(true);
    expect(parseHealth({ admin: false }).admin).toBe(false);
    expect(parseHealth({}).admin).toBeNull();
    expect(mayDecideDispatch(parseHealth({ admin: false }))).toBe(false);
    expect(mayDecideDispatch(parseHealth({ admin: true }))).toBe(true);
    expect(mayDecideDispatch(parseHealth({}))).toBe(true); // an older bridge: its 403 decides
    expect(mayDecideDispatch(null)).toBe(true);
    expect(mayDecideDispatch('error')).toBe(true);
  });

  it('a dispatch task is @kd or carries a gate', () => {
    expect(isDispatchTask({ assignee: '@kd' })).toBe(true);
    expect(isDispatchTask({ assignee: '@ops' })).toBe(false);
    expect(isDispatchTask({ assignee: null }, { id: 'g' })).toBe(true);
    expect(ERROR_COPY.admin_required).toBe('Only an admin device can decide this.');
  });
});

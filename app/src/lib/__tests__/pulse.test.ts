import { ApiError } from '../api';
import { clampCap, fetchPulse, localMidnight, parsePulse, PulseStore, pulseNeedsAttention } from '../pulse';

jest.mock('../AppContext', () => ({ useApp: () => ({ client: null, reportError: () => undefined }) }));

const AID = 'a'.repeat(32);
const EVT = 'evt_0123456789abcdef';
const RAW = {
  needs_you: {
    approvals: [
      { approval_id: AID, session_id: 's1', run_id: 'r1', session_title: 'T', command: 'ls', description: '', expires_at: 5, trigger: null },
      { approval_id: 'bad', session_id: 's1', run_id: 'r1' },
    ],
    approvals_total: 4,
    blocked: [{ task_id: 't_1', title: 'DuckLake snapshot', question: 'Which bucket?' }, { task_id: '', title: 'x' }],
    blocked_total: 1,
  },
  running: {
    items: [
      {
        session_id: 's2',
        run_id: 'r2',
        session_title: 'Draft Q1 eval report',
        started_at: 100,
        step: 6,
        current_tool: 'web.search',
        current_preview: 'x'.repeat(300),
        awaiting_approval: false,
      },
    ],
    total: 2,
  },
  today: {
    items: [
      { event_id: EVT, kind: 'brief', title: 'Morning brief', body: '', data: {}, created_at: 10 },
      { event_id: 'evt_approval_00000001', kind: 'approval', title: 'Approve', body: '', data: {}, created_at: 11 },
    ],
  },
  up_next: [
    { job_id: 'j2', name: 'Camera summary', next_run_at: 300, enabled: true },
    { job_id: 'j1', name: 'Morning brief', next_run_at: 200, enabled: false },
  ],
  counts: { unread: 3, approvals: 1, running: 2, blocked: 1 },
};

describe('parsePulse', () => {
  it('parses every section, drops bad rows, caps the preview, sorts up next', () => {
    const p = parsePulse(RAW);
    expect(p.needsYou.approvals.map((a) => a.approvalId)).toEqual([AID]);
    expect(p.needsYou.approvalsTotal).toBe(4);
    expect(p.needsYou.blocked).toEqual([{ taskId: 't_1', title: 'DuckLake snapshot', question: 'Which bucket?' }]);
    expect(p.running.total).toBe(2);
    expect(p.running.items[0]).toMatchObject({ sessionId: 's2', step: 6, currentTool: 'web.search', sessionTitle: 'Draft Q1 eval report' });
    expect(p.running.items[0].currentPreview).toHaveLength(120);
    // Only the Today kinds.
    expect(p.today.map((t) => t.kind)).toEqual(['brief']);
    expect(p.upNext.map((j) => j.jobId)).toEqual(['j1', 'j2']);
    expect(p.upNext[0].enabled).toBe(false);
    expect(p.counts).toEqual({ unread: 3, approvals: 1, running: 2, blocked: 1 });
  });

  it('tolerates missing sections (totals default to the list length)', () => {
    const p = parsePulse({ counts: {} });
    expect(p.needsYou).toEqual({ approvals: [], approvalsTotal: 0, blocked: [], blockedTotal: 0 });
    expect(p.running).toEqual({ items: [], total: 0 });
    expect(p.counts).toEqual({ unread: 0, approvals: 0, running: 0, blocked: 0 });
  });

  it('a wrong shape throws', () => {
    expect(() => parsePulse([])).toThrow(ApiError);
    expect(() => parsePulse({ data: [] })).toThrow(ApiError);
  });

  it('tab dot: approvals or blocked or unread', () => {
    const p = parsePulse({ counts: {} });
    expect(pulseNeedsAttention(null)).toBe(false);
    expect(pulseNeedsAttention(p)).toBe(false);
    expect(pulseNeedsAttention({ ...p, counts: { ...p.counts, blocked: 1 } })).toBe(true);
    expect(pulseNeedsAttention({ ...p, counts: { ...p.counts, unread: 2 } })).toBe(true);
    expect(pulseNeedsAttention({ ...p, counts: { ...p.counts, running: 5 } })).toBe(false);
  });
});

describe('fetchPulse', () => {
  it('asks for since=<local midnight>&cap; 404/405 → unsupported', async () => {
    const ok = { request: jest.fn().mockResolvedValue(RAW) };
    await fetchPulse(ok, { cap: 50 });
    expect(ok.request.mock.calls[0][0]).toBe(`/pulse?since=${localMidnight()}&cap=10`);
    const old = { request: jest.fn().mockRejectedValue(new ApiError('Not Found', 404, 'not_found')) };
    expect(await fetchPulse(old)).toBe('unsupported');
    const gone = { request: jest.fn().mockRejectedValue(new ApiError('x', 405, 'http')) };
    expect(await fetchPulse(gone)).toBe('unsupported');
    const down = { request: jest.fn().mockRejectedValue(new ApiError('down', 502, 'http')) };
    await expect(fetchPulse(down)).rejects.toThrow('down');
  });

  it('cap is clamped to 1..10 (default 3, also for 0)', () => {
    expect([clampCap(undefined), clampCap(0), clampCap(-4), clampCap(7), clampCap(99)]).toEqual([3, 3, 1, 7, 10]);
  });

  it('localMidnight is today 00:00 local', () => {
    const d = new Date(2026, 11, 15, 13, 45);
    expect(localMidnight(d.getTime())).toBe(new Date(2026, 11, 15).getTime() / 1000);
  });
});

describe('PulseStore (one shared poll)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('polls while any subscriber is enabled, with the largest cap; stops when none is', async () => {
    const request = jest.fn().mockResolvedValue(RAW);
    const store = new PulseStore({ request }, 10_000);
    const a = { enabled: true, cap: 3, listener: jest.fn() };
    const b = { enabled: true, cap: 5, listener: jest.fn() };
    const offA = store.subscribe(a);
    const offB = store.subscribe(b);
    await jest.advanceTimersByTimeAsync(0);
    expect(a.listener).toHaveBeenCalled();
    request.mockClear();
    await jest.advanceTimersByTimeAsync(10_000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toMatch(/cap=5$/);
    offA();
    offB();
    request.mockClear();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(request).not.toHaveBeenCalled();
  });

  it('unsupported stops polling and is reported to subscribers', async () => {
    const request = jest.fn().mockRejectedValue(new ApiError('Not Found', 404, 'not_found'));
    const store = new PulseStore({ request }, 10_000);
    const sub = { enabled: true, cap: 3, listener: jest.fn() };
    store.subscribe(sub);
    await jest.advanceTimersByTimeAsync(0);
    expect(sub.listener).toHaveBeenLastCalledWith({ pulse: null, unsupported: true });
    request.mockClear();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(request).not.toHaveBeenCalled();
  });

  it('a transient error keeps the last pulse', async () => {
    const request = jest.fn().mockResolvedValueOnce(RAW).mockRejectedValueOnce(new ApiError('x', null, 'network'));
    const onError = jest.fn();
    const store = new PulseStore({ request }, 10_000, onError);
    store.subscribe({ enabled: true, cap: 3, listener: () => undefined });
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(onError).toHaveBeenCalled();
    expect(store.snapshot.pulse?.counts.unread).toBe(3);
  });
});

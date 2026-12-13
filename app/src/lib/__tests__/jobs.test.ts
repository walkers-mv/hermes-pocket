/**
 * W1 jobs client: wire parsing (Hermes 0.19.0 job records via the bridge),
 * the request shapes of every route, the debounced last-wins schedule
 * preview, presets, and form validation.
 */
import { ApiError } from '../api';
import {
  JobsApi,
  PREVIEW_DEBOUNCE_MS,
  SchedulePreviewer,
  deliverLabel,
  jobBadge,
  jobPatch,
  parseClock,
  parseJob,
  parseJobList,
  parseJobRuns,
  parseSchedulePreview,
  presetFor,
  presetSchedule,
  runDuration,
  runOutcome,
  validateJobForm,
  type PreviewState,
  type SchedulePreview,
} from '../jobs';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../AppContext', () => ({ useApp: () => ({ creds: null }) }));

/** A Hermes cron/jobs.py record as GET /api/jobs returns it (prompt text is fake). */
const hermesJob = (over: Record<string, unknown> = {}) => ({
  id: 'abc123def456',
  name: 'Morning brief',
  prompt: 'p',
  skills: ['arxiv-daily'],
  skill: 'arxiv-daily',
  schedule: { kind: 'cron', expr: '0 8 * * *', display: '0 8 * * *' },
  schedule_display: '0 8 * * *',
  repeat: { times: null, completed: 3 },
  enabled: true,
  state: 'scheduled',
  paused_at: null,
  next_run_at: '2026-11-28T08:00:00-08:00',
  last_run_at: '2026-11-27T08:00:01.5-08:00',
  last_status: 'ok',
  last_error: null,
  last_delivery_error: null,
  deliver: 'telegram:12345',
  app_delivery: 'brief',
  ...over,
});

describe('parsing', () => {
  it('normalizes a Hermes job record', () => {
    const j = parseJob({ job: hermesJob() })!;
    expect(j).toMatchObject({
      id: 'abc123def456',
      name: 'Morning brief',
      schedule: '0 8 * * *',
      scheduleDisplay: '0 8 * * *',
      skills: ['arxiv-daily'],
      enabled: true,
      paused: false,
      lastStatus: 'ok',
      lastError: null,
      appDelivery: 'brief',
    });
    expect(j.nextRunAt).toBe(Date.parse('2026-11-28T08:00:00-08:00') / 1000);
  });

  it('turns interval and one-shot schedules back into strings Hermes accepts', () => {
    expect(parseJob(hermesJob({ schedule: { kind: 'interval', minutes: 4320, display: 'every 4320m' } }))!.schedule).toBe('every 4320m');
    expect(parseJob(hermesJob({ schedule: { kind: 'once', run_at: '2026-12-01T09:00:00-08:00' } }))!.schedule).toBe('2026-12-01T09:00:00-08:00');
    expect(parseJob(hermesJob({ schedule: 'every 5m' }))!.schedule).toBe('every 5m');
  });

  it('treats paused state or enabled:false as paused, and unknown app_delivery as off', () => {
    expect(parseJob(hermesJob({ state: 'paused', enabled: false }))!.paused).toBe(true);
    expect(parseJob(hermesJob({ enabled: false }))!.paused).toBe(true);
    expect(parseJob(hermesJob({ app_delivery: 'loud' }))!.appDelivery).toBe('off');
    expect(parseJob(hermesJob({ app_delivery: undefined }))!.appDelivery).toBe('off');
  });

  it('accepts {jobs}, {data} and bare arrays; drops records without an id', () => {
    expect(parseJobList({ jobs: [hermesJob(), { name: 'x' }] })).toHaveLength(1);
    expect(parseJobList({ object: 'list', data: [hermesJob()] })).toHaveLength(1);
    expect(parseJobList([hermesJob()])).toHaveLength(1);
    expect(parseJobList(null)).toEqual([]);
  });

  it('parses runs newest first, from ISO or epoch times', () => {
    const runs = parseJobRuns({
      runs: [
        { session_id: 'cron_abc_1', started_at: 1000, ended_at: 1065, end_reason: 'cron_complete', title: 'A · 1' },
        { session_id: 'cron_abc_2', started_at: '1970-01-01T00:50:00Z', ended_at: null, end_reason: null, title: 'A · 2' },
        { title: 'no id' },
      ],
    });
    expect(runs.map((r) => r.sessionId)).toEqual(['cron_abc_2', 'cron_abc_1']);
    expect(runs[0].startedAt).toBe(3000);
    expect(runDuration(runs[1])).toBe('1 m 5 s');
    expect(runOutcome(runs[1])).toEqual({ label: 'OK', tone: 'ok' });
    expect(runOutcome(runs[0]).label).toBe('Running');
    expect(runOutcome({ ...runs[1], endReason: 'agent_error' }).tone).toBe('error');
  });

  it('parses previews; anything not valid:true is invalid with a reason', () => {
    expect(parseSchedulePreview({ valid: true, human: 'Every day at 08:00', next_runs: ['2026-11-28T08:00:00Z', 1764316800, 'junk'] })).toEqual({
      valid: true,
      human: 'Every day at 08:00',
      nextRuns: [Date.parse('2026-11-28T08:00:00Z') / 1000, 1764316800],
    });
    expect(parseSchedulePreview({ valid: false, reason: 'Unknown format' })).toEqual({ valid: false, reason: 'Unknown format' });
    expect(parseSchedulePreview({})).toMatchObject({ valid: false });
  });

  it('badges: error beats paused; the delivery chat id is never shown', () => {
    expect(jobBadge(parseJob(hermesJob({ last_status: 'error', state: 'paused', enabled: false }))!).label).toBe('Error');
    expect(jobBadge(parseJob(hermesJob({ state: 'paused', enabled: false }))!).label).toBe('Paused');
    expect(jobBadge(parseJob(hermesJob({ last_status: null }))!).label).toBe('Not run yet');
    expect(deliverLabel('telegram:12345')).toBe('telegram');
    expect(deliverLabel('local')).toBe('local');
  });
});

describe('JobsApi requests', () => {
  const calls: { url: string; method: string; body: unknown; auth: string }[] = [];
  const reply = (body: unknown, status = 200) =>
    jest.fn(async (url: string, init: { method: string; body?: string; headers: Record<string, string> }) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.Authorization });
      return new Response(body === null ? null : JSON.stringify(body), { status });
    });
  beforeEach(() => {
    calls.length = 0;
  });
  const api = (f: jest.Mock) => new JobsApi('https://box', 'tok', f as never);

  it('hits each W1-B route with the right method and body', async () => {
    const job = { job: hermesJob() };
    await api(reply({ jobs: [hermesJob()] })).list();
    await api(reply(job)).get('abc123def456');
    await api(reply(job)).create({ name: ' N ', prompt: 'p', schedule: ' every 15m ', skills: [] });
    await api(reply(job)).create({ name: 'N', prompt: '', schedule: '0 8 * * *', skills: ['s1'] });
    await api(reply(job)).update('abc123def456', { name: 'M' });
    await api(reply({ ok: true })).remove('abc123def456');
    await api(reply(job)).action('abc123def456', 'pause');
    await api(reply(job)).action('abc123def456', 'resume');
    await api(reply(job)).action('abc123def456', 'run');
    await api(reply({ runs: [] })).runs('abc123def456', 7);
    await api(reply({ valid: false, reason: 'r' })).preview('every 15m');
    expect(await api(reply({ mode: 'alert' })).setAppDelivery('abc123def456', 'alert')).toBe('alert');
    expect(await api(reply(null, 204)).setAppDelivery('abc123def456', 'brief')).toBe('brief');
    expect(calls.map((c) => `${c.method} ${c.url.replace('https://box', '')}`)).toEqual([
      'GET /jobs',
      'GET /jobs/abc123def456',
      'POST /jobs',
      'POST /jobs',
      'PATCH /jobs/abc123def456',
      'DELETE /jobs/abc123def456',
      'POST /jobs/abc123def456/pause',
      'POST /jobs/abc123def456/resume',
      'POST /jobs/abc123def456/run',
      'GET /jobs/abc123def456/runs?limit=7',
      'POST /jobs/schedule-preview',
      'PUT /jobs/abc123def456/app-delivery',
      'PUT /jobs/abc123def456/app-delivery',
    ]);
    expect(calls[2].body).toEqual({ name: 'N', schedule: 'every 15m', prompt: 'p' }); // no empty skills
    expect(calls[3].body).toEqual({ name: 'N', schedule: '0 8 * * *', prompt: '', skills: ['s1'] });
    expect(calls[4].body).toEqual({ name: 'M' });
    expect(calls[10].body).toEqual({ schedule: 'every 15m' });
    expect(calls[11].body).toEqual({ mode: 'alert' });
    expect(calls.every((c) => c.auth === 'Bearer tok')).toBe(true);
  });

  it('maps errors: 401 → unauthorized, 404 → not_found, Hermes {error:"…"} text kept', async () => {
    await expect(api(reply({ detail: 'Invalid device token' }, 401)).list()).rejects.toMatchObject({ code: 'unauthorized', status: 401 });
    await expect(api(reply({ error: { code: 'not_found', message: 'Job not found' } }, 404)).get('x')).rejects.toMatchObject({
      code: 'not_found',
      serverCode: 'not_found',
      message: 'Job not found',
    });
    await expect(api(reply({ error: 'Name is required' }, 400)).create({ name: '', prompt: '', schedule: 'x', skills: [] })).rejects.toMatchObject({
      code: 'http',
      message: 'Name is required',
    });
    const offline = jest.fn(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(api(offline).list()).rejects.toBeInstanceOf(ApiError);
    await expect(api(offline).list()).rejects.toMatchObject({ code: 'network' });
  });
});

describe('SchedulePreviewer', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  type Pending = { schedule: string; signal: AbortSignal; resolve: (p: SchedulePreview) => void; reject: (e: unknown) => void };
  const setup = () => {
    const pending: Pending[] = [];
    const states: PreviewState[] = [];
    const p = new SchedulePreviewer(
      (schedule, signal) => new Promise((resolve, reject) => pending.push({ schedule, signal, resolve, reject })),
      (s) => states.push(s),
    );
    return { p, pending, states };
  };
  const flush = () => Promise.resolve().then(() => Promise.resolve());

  it('debounces keystrokes into one call for the final text', async () => {
    const { p, pending, states } = setup();
    p.set('0');
    p.set('0 8');
    p.set('0 8 * * *');
    expect(states.at(-1)).toEqual({ status: 'loading', schedule: '0 8 * * *' });
    expect(pending).toHaveLength(0);
    jest.advanceTimersByTime(PREVIEW_DEBOUNCE_MS);
    expect(pending.map((x) => x.schedule)).toEqual(['0 8 * * *']);
    pending[0].resolve({ valid: true, human: 'Every day at 08:00', nextRuns: [1, 2, 3, 4, 5] });
    await flush();
    expect(p.current).toEqual({ status: 'valid', schedule: '0 8 * * *', human: 'Every day at 08:00', nextRuns: [1, 2, 3, 4, 5] });
  });

  it('is last-wins: a slow answer for older text is aborted and dropped', async () => {
    const { p, pending } = setup();
    p.set('every 15m');
    jest.advanceTimersByTime(PREVIEW_DEBOUNCE_MS);
    p.set('every 2x');
    expect(pending[0].signal.aborted).toBe(true);
    jest.advanceTimersByTime(PREVIEW_DEBOUNCE_MS);
    pending[1].resolve({ valid: false, reason: 'Unknown unit' });
    pending[0].resolve({ valid: true, human: 'stale', nextRuns: [] });
    await flush();
    expect(p.current).toEqual({ status: 'invalid', schedule: 'every 2x', reason: 'Unknown unit' });
  });

  it('empty text clears without a call; a failed call is "error", not "invalid"', async () => {
    const { p, pending } = setup();
    p.set('   ');
    expect(p.current).toEqual({ status: 'empty' });
    jest.advanceTimersByTime(PREVIEW_DEBOUNCE_MS * 2);
    expect(pending).toHaveLength(0);
    p.set('every 1h');
    jest.advanceTimersByTime(PREVIEW_DEBOUNCE_MS);
    pending[0].reject(new ApiError('Network request failed', null, 'network'));
    await flush();
    expect(p.current).toEqual({ status: 'error', schedule: 'every 1h', message: 'Network request failed' });
  });

  it('dispose stops a pending call from reporting', async () => {
    const { p, pending, states } = setup();
    p.set('every 1h');
    jest.advanceTimersByTime(PREVIEW_DEBOUNCE_MS);
    const n = states.length;
    p.dispose();
    pending[0].resolve({ valid: true, human: 'x', nextRuns: [] });
    await flush();
    expect(states).toHaveLength(n);
  });
});

describe('presets', () => {
  it('produce Hermes schedules and round-trip existing ones', () => {
    expect(presetSchedule('every15m', '')).toBe('every 15m');
    expect(presetSchedule('hourly', '')).toBe('every 60m');
    expect(presetSchedule('daily', '7:05')).toBe('5 7 * * *');
    expect(presetSchedule('daily', '25:00')).toBeNull();
    expect(presetSchedule('custom', '08:00')).toBeNull();
    expect(presetFor('every 60m').key).toBe('hourly');
    expect(presetFor('every 15m').key).toBe('every15m');
    expect(presetFor('30 8 * * *')).toEqual({ key: 'daily', dailyAt: '08:30' });
    expect(presetFor('30 8 * * 1,2,4,5').key).toBe('custom');
    expect(presetFor('every 4320m').key).toBe('custom');
    expect(parseClock('8:3')).toBeNull();
    expect(parseClock(' 21:30 ')).toEqual({ h: 21, m: 30 });
  });
});

describe('validateJobForm', () => {
  const valid: PreviewState = { status: 'valid', schedule: '0 8 * * *', human: 'h', nextRuns: [] };
  const form = { name: 'Brief', prompt: 'p', schedule: '0 8 * * *', skills: [] as string[] };

  it('passes a complete form with a matching valid preview', () => {
    expect(validateJobForm(form, valid)).toEqual({});
  });

  it('requires a name (≤200) and a prompt or a skill (≤5000)', () => {
    expect(validateJobForm({ ...form, name: '  ' }, valid).name).toBeTruthy();
    expect(validateJobForm({ ...form, name: 'x'.repeat(201) }, valid).name).toMatch(/200/);
    expect(validateJobForm({ ...form, prompt: ' ' }, valid).prompt).toBeTruthy();
    expect(validateJobForm({ ...form, prompt: '', skills: ['s'] }, valid)).toEqual({});
    expect(validateJobForm({ ...form, prompt: 'x'.repeat(5001) }, valid).prompt).toMatch(/5000/);
  });

  it('blocks on an invalid, failed, pending or stale preview', () => {
    expect(validateJobForm(form, { status: 'invalid', schedule: '0 8 * * *', reason: 'Bad field' }).schedule).toBe('Bad field');
    expect(validateJobForm(form, { status: 'error', schedule: '0 8 * * *', message: 'offline' }).schedule).toMatch(/offline/);
    expect(validateJobForm(form, { status: 'loading', schedule: '0 8 * * *' }).schedule).toMatch(/Checking/);
    expect(validateJobForm({ ...form, schedule: '0 9 * * *' }, valid).schedule).toMatch(/Checking/);
    expect(validateJobForm({ ...form, schedule: '' }, { status: 'empty' }).schedule).toBeTruthy();
  });

  it('an unchanged schedule on edit does not wait for the preview', () => {
    expect(validateJobForm(form, { status: 'loading', schedule: '0 8 * * *' }, '0  8 * * *')).toEqual({});
    expect(validateJobForm(form, { status: 'invalid', schedule: '0 8 * * *', reason: 'x' }, '0 8 * * *')).toEqual({});
  });

  it('jobPatch sends only what changed', () => {
    const job = parseJob(hermesJob())!;
    const same = { name: job.name, prompt: job.prompt, schedule: '0  8 * * *', skills: [...job.skills] };
    expect(jobPatch(job, same)).toEqual({});
    expect(jobPatch(job, { ...same, name: 'New', schedule: 'every 15m', skills: [] })).toEqual({ name: 'New', schedule: 'every 15m', skills: [] });
  });
});

/**
 * Scheduled jobs (artboard 9, Wave 1 contract W1-B).
 *
 * Bridge routes (proxy of Hermes `/api/jobs`, default profile):
 *   GET /jobs · GET /jobs/{id} · POST /jobs {name, schedule, prompt, skills?, deliver?}
 *   PATCH /jobs/{id} · DELETE /jobs/{id} · POST /jobs/{id}/pause|resume|run
 *   GET /jobs/{id}/runs?limit= → [{session_id, started_at, ended_at, end_reason, title}]
 *   POST /jobs/schedule-preview {schedule} → {valid, human, next_runs[5], reason?}
 *   PUT /jobs/{id}/app-delivery {mode: off|brief|alert}
 * A run's log is the ordinary GET /sessions/{session_id}/messages.
 *
 * Job fields are Hermes 0.19.0 `cron/jobs.py` records (times are ISO strings
 * with an offset); the parsers also accept epoch seconds. Self-contained on
 * purpose so this lane doesn't edit api.ts/protocol.ts. Never logs prompts,
 * errors or tokens.
 */
import { fetch as expoFetch } from 'expo/fetch';
import { useMemo } from 'react';
import { APP_CAPS, ApiError, type ErrorInfo } from './api';
import { bodyBeforeDeadline } from './bodyDeadline';
import { useApp } from './AppContext';

// ------------------------------------------------------------------ types

export type AppDelivery = 'off' | 'brief' | 'alert';
export const APP_DELIVERY_MODES: readonly AppDelivery[] = ['off', 'brief', 'alert'];

export type Job = {
  id: string;
  name: string;
  prompt: string;
  /** The schedule as Hermes accepts it back (cron expr, `every Nm`, or an ISO one-shot). */
  schedule: string;
  /** Hermes `schedule_display` (often the raw cron expression). */
  scheduleDisplay: string;
  skills: string[];
  /** Hermes delivery target (`local`, `telegram:<chat>`, …). Not edited by the app. */
  deliver: string | null;
  enabled: boolean;
  /** Hermes job state: scheduled | paused | completed | error | … */
  state: string | null;
  paused: boolean;
  /** Epoch seconds. */
  nextRunAt: number | null;
  lastRunAt: number | null;
  /** `ok` | `error` | null (never run). */
  lastStatus: string | null;
  /** As the bridge gives it (it redacts); shown verbatim, never logged. */
  lastError: string | null;
  lastDeliveryError: string | null;
  appDelivery: AppDelivery;
};

export type JobRun = {
  sessionId: string;
  title: string | null;
  /** Epoch seconds. */
  startedAt: number | null;
  endedAt: number | null;
  endReason: string | null;
};

export type SchedulePreview = { valid: true; human: string; nextRuns: number[] } | { valid: false; reason: string };

export type JobInput = { name: string; prompt: string; schedule: string; skills: string[] };

// ---------------------------------------------------------------- parsing

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** Epoch seconds from epoch seconds/ms or an ISO string; null otherwise. */
export function toEpoch(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v > 1e12 ? v / 1000 : v;
  if (typeof v === 'string' && v.trim()) {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms / 1000 : null;
  }
  return null;
}

/** Hermes stores the schedule parsed; turn it back into the string form it accepts. */
function scheduleString(raw: unknown, display: string | null): string {
  if (typeof raw === 'string') return raw;
  const s = obj(raw);
  if (s.kind === 'cron' && typeof s.expr === 'string') return s.expr;
  if (s.kind === 'interval' && typeof s.minutes === 'number') return `every ${s.minutes}m`;
  if (s.kind === 'once' && typeof s.run_at === 'string') return s.run_at;
  return str(s.expr) ?? str(s.display) ?? display ?? '';
}

export function parseAppDelivery(v: unknown): AppDelivery {
  return v === 'brief' || v === 'alert' ? v : 'off';
}

export function parseJob(raw: unknown): Job | null {
  const top = obj(raw);
  const o = top.job && typeof top.job === 'object' ? obj(top.job) : top;
  const id = str(o.id);
  if (!id) return null;
  const display = str(o.schedule_display);
  const schedule = scheduleString(o.schedule, display);
  const enabled = o.enabled !== false;
  const state = str(o.state);
  const skills = Array.isArray(o.skills)
    ? o.skills.filter((s): s is string => typeof s === 'string' && s.length > 0)
    : typeof o.skill === 'string' && o.skill
      ? [o.skill]
      : [];
  return {
    id,
    name: str(o.name) || id,
    prompt: str(o.prompt) ?? '',
    schedule,
    scheduleDisplay: display || schedule,
    skills,
    deliver: str(o.deliver),
    enabled,
    state,
    paused: state === 'paused' || !enabled,
    nextRunAt: toEpoch(o.next_run_at),
    lastRunAt: toEpoch(o.last_run_at),
    lastStatus: str(o.last_status),
    lastError: str(o.last_error) || null,
    lastDeliveryError: str(o.last_delivery_error) || null,
    appDelivery: parseAppDelivery(o.app_delivery),
  };
}

export function parseJobList(raw: unknown): Job[] {
  const o = obj(raw);
  const list = Array.isArray(raw) ? raw : Array.isArray(o.jobs) ? o.jobs : Array.isArray(o.data) ? o.data : [];
  return list.map(parseJob).filter((j): j is Job => j !== null);
}

export function parseJobRuns(raw: unknown): JobRun[] {
  const o = obj(raw);
  const list = Array.isArray(raw) ? raw : Array.isArray(o.runs) ? o.runs : Array.isArray(o.data) ? o.data : [];
  const out: JobRun[] = [];
  for (const r of list) {
    const x = obj(r);
    const sessionId = str(x.session_id) ?? str(x.id);
    if (!sessionId) continue;
    out.push({
      sessionId,
      title: str(x.title) || null,
      startedAt: toEpoch(x.started_at),
      endedAt: toEpoch(x.ended_at),
      endReason: str(x.end_reason),
    });
  }
  // Newest first, whatever order the bridge used.
  return out.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

export function parseSchedulePreview(raw: unknown): SchedulePreview {
  const o = obj(raw);
  if (o.valid === true) {
    const runs = Array.isArray(o.next_runs) ? o.next_runs.map(toEpoch).filter((t): t is number => t !== null) : [];
    return { valid: true, human: str(o.human) ?? '', nextRuns: runs.slice(0, 5) };
  }
  return { valid: false, reason: str(o.reason) || 'That schedule isn’t valid.' };
}

// ----------------------------------------------------------------- client

type FetchLike = typeof expoFetch;
const REQUEST_TIMEOUT_MS = 15_000;

export class JobsApi {
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = expoFetch,
  ) {}

  private async request(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<unknown> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    const onOuterAbort = () => ctrl.abort();
    init.signal?.addEventListener('abort', onOuterAbort, { once: true });
    const headers: Record<string, string> = { Accept: 'application/json', 'X-Hermes-App': APP_CAPS, Authorization: `Bearer ${this.token}` };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    let text: string;
    // P2-3: the deadline (and the caller's abort) runs until the body is read.
    try {
      try {
        res = (await this.fetchImpl(`${this.baseUrl}${path}`, {
          method: init.method ?? 'GET',
          headers,
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
          signal: ctrl.signal,
        })) as unknown as Response;
      } catch {
        throw new ApiError(ctrl.signal.aborted ? 'Request timed out' : 'Network request failed', null, 'network');
      }
      text =
        res.status === 204
          ? ''
          : await bodyBeforeDeadline(res, ctrl.signal, () => new ApiError('Request timed out', null, 'network')).text();
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener('abort', onOuterAbort);
    }
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        if (res.ok) throw new ApiError('Bridge returned invalid JSON', res.status, 'bad_response');
      }
    }
    if (!res.ok) throw errorFor(res.status, body);
    return body;
  }

  async list(): Promise<Job[]> {
    return parseJobList(await this.request('/jobs'));
  }

  async get(id: string): Promise<Job> {
    return must(parseJob(await this.request(`/jobs/${enc(id)}`)));
  }

  async create(input: JobInput): Promise<Job> {
    const body: Json = { name: input.name.trim(), schedule: input.schedule.trim(), prompt: input.prompt };
    if (input.skills.length) body.skills = input.skills;
    return must(parseJob(await this.request('/jobs', { method: 'POST', body })));
  }

  /** Only the fields given are sent, so Hermes-side settings the app doesn't edit (deliver, model) are left alone. */
  async update(id: string, patch: Partial<JobInput>): Promise<Job> {
    return must(parseJob(await this.request(`/jobs/${enc(id)}`, { method: 'PATCH', body: patch })));
  }

  async remove(id: string): Promise<void> {
    await this.request(`/jobs/${enc(id)}`, { method: 'DELETE' });
  }

  /** pause/resume/run return the job; a bridge that answers with no body still resolves (null). */
  async action(id: string, what: 'pause' | 'resume' | 'run'): Promise<Job | null> {
    return parseJob(await this.request(`/jobs/${enc(id)}/${what}`, { method: 'POST', body: {} }));
  }

  async runs(id: string, limit = 20): Promise<JobRun[]> {
    return parseJobRuns(await this.request(`/jobs/${enc(id)}/runs?limit=${limit}`));
  }

  async preview(schedule: string, signal?: AbortSignal): Promise<SchedulePreview> {
    return parseSchedulePreview(await this.request('/jobs/schedule-preview', { method: 'POST', body: { schedule }, signal }));
  }

  async setAppDelivery(id: string, mode: AppDelivery): Promise<AppDelivery> {
    const raw = obj(await this.request(`/jobs/${enc(id)}/app-delivery`, { method: 'PUT', body: { mode } }));
    return raw.mode === undefined && raw.app_delivery === undefined ? mode : parseAppDelivery(raw.mode ?? raw.app_delivery);
  }
}

const enc = encodeURIComponent;

function must(j: Job | null): Job {
  if (!j) throw new ApiError('Bridge did not return the job', null, 'bad_response');
  return j;
}

/** Same mapping as api.ts throwForStatus (bridge `{error:{code,message}}`, Hermes `{error:"…"}`, FastAPI `{detail}`). */
function errorFor(status: number, body: unknown): ApiError {
  const b = obj(body);
  const err = b.error;
  const info: ErrorInfo = {};
  let detail = str(b.detail) ?? (typeof err === 'string' ? err : null) ?? str(obj(err).message) ?? '';
  if (err && typeof err === 'object' && typeof (err as Json).code === 'string') info.code = (err as Json).code as string;
  if (!detail && Array.isArray(b.detail)) detail = 'The bridge rejected that request.';
  if (status === 401 || status === 403) return new ApiError(detail || 'This device is not paired', status, 'unauthorized', info);
  if (status === 404) return new ApiError(detail || 'Not found', status, 'not_found', info);
  return new ApiError(detail || `Bridge error ${status}`, status, 'http', info);
}

/** The jobs client for the paired bridge, or null when unpaired. */
export function useJobsApi(): JobsApi | null {
  const { creds } = useApp();
  const baseUrl = creds?.baseUrl;
  const token = creds?.token;
  return useMemo(() => (baseUrl && token ? new JobsApi(baseUrl, token) : null), [baseUrl, token]);
}

// ------------------------------------------------------ schedule preview state

export type PreviewState =
  | { status: 'empty' }
  | { status: 'loading'; schedule: string }
  | { status: 'valid'; schedule: string; human: string; nextRuns: number[] }
  | { status: 'invalid'; schedule: string; reason: string }
  /** The preview call itself failed (offline, old bridge); the schedule is unknown, not invalid. */
  | { status: 'error'; schedule: string; message: string };

export const PREVIEW_DEBOUNCE_MS = 400;

/**
 * Debounced, last-wins schedule preview. `set()` on every keystroke; only the
 * newest schedule's answer is ever reported (older in-flight calls are aborted
 * and their late answers dropped).
 */
export class SchedulePreviewer {
  private state: PreviewState = { status: 'empty' };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ctrl: AbortController | null = null;
  private gen = 0;

  constructor(
    private readonly fetchPreview: (schedule: string, signal: AbortSignal) => Promise<SchedulePreview>,
    private readonly onChange: (s: PreviewState) => void,
    private readonly delayMs = PREVIEW_DEBOUNCE_MS,
  ) {}

  get current(): PreviewState {
    return this.state;
  }

  set(input: string): void {
    const schedule = input.trim();
    const gen = ++this.gen;
    this.cancelPending();
    if (!schedule) return this.emit({ status: 'empty' });
    this.emit({ status: 'loading', schedule });
    this.timer = setTimeout(() => {
      this.timer = null;
      const ctrl = new AbortController();
      this.ctrl = ctrl;
      this.fetchPreview(schedule, ctrl.signal).then(
        (p) => {
          if (gen !== this.gen) return;
          this.ctrl = null;
          this.emit(p.valid ? { status: 'valid', schedule, human: p.human, nextRuns: p.nextRuns } : { status: 'invalid', schedule, reason: p.reason });
        },
        (e: unknown) => {
          if (gen !== this.gen) return;
          this.ctrl = null;
          this.emit({ status: 'error', schedule, message: e instanceof Error ? e.message : 'Couldn’t check the schedule' });
        },
      );
    }, this.delayMs);
  }

  dispose(): void {
    this.gen++;
    this.cancelPending();
  }

  private cancelPending() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.ctrl?.abort();
    this.ctrl = null;
  }

  private emit(s: PreviewState) {
    this.state = s;
    this.onChange(s);
  }
}

// ---------------------------------------------------------- schedule presets

export type PresetKey = 'every15m' | 'hourly' | 'daily' | 'custom';

export const PRESETS: { key: PresetKey; label: string }[] = [
  { key: 'every15m', label: 'Every 15 min' },
  { key: 'hourly', label: 'Every hour' },
  { key: 'daily', label: 'Daily at…' },
  { key: 'custom', label: 'Custom' },
];

/** "HH:MM" (24 h) → {h, m}, or null. */
export function parseClock(text: string): { h: number; m: number } | null {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(text);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h <= 23 && min <= 59 ? { h, m: min } : null;
}

/** The schedule string a preset produces (daily needs a valid HH:MM). */
export function presetSchedule(key: PresetKey, dailyAt: string): string | null {
  switch (key) {
    case 'every15m':
      return 'every 15m';
    case 'hourly':
      // Hermes stores intervals in minutes; "every 60m" round-trips unchanged on edit.
      return 'every 60m';
    case 'daily': {
      const c = parseClock(dailyAt);
      return c ? `${c.m} ${c.h} * * *` : null;
    }
    default:
      return null;
  }
}

/** Which preset an existing schedule matches, so editing opens on the right chip. */
export function presetFor(schedule: string): { key: PresetKey; dailyAt: string } {
  const s = schedule.trim().toLowerCase().replace(/\s+/g, ' ');
  if (s === 'every 15m' || s === 'every 15 m') return { key: 'every15m', dailyAt: '08:00' };
  if (s === 'every 1h' || s === 'every 60m' || s === 'every 1 h') return { key: 'hourly', dailyAt: '08:00' };
  const d = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(s);
  if (d && Number(d[1]) <= 59 && Number(d[2]) <= 23) {
    return { key: 'daily', dailyAt: `${d[2].padStart(2, '0')}:${d[1].padStart(2, '0')}` };
  }
  return { key: 'custom', dailyAt: '08:00' };
}

// ----------------------------------------------------------- form validation

const sameSchedule = (a: string, b: string) => a.trim().replace(/\s+/g, ' ') === b.trim().replace(/\s+/g, ' ');

export const MAX_NAME = 200;
export const MAX_PROMPT = 5000;

export type JobForm = { name: string; prompt: string; schedule: string; skills: string[] };
export type FormErrors = Partial<Record<'name' | 'prompt' | 'schedule', string>>;

/**
 * Client-side checks that mirror Hermes's create/patch rules (name 1–200,
 * prompt ≤ 5000 and either a prompt or a skill), plus the schedule preview:
 * a schedule must preview valid before it is saved. When editing and the
 * schedule is unchanged (`originalSchedule`), the preview doesn't block.
 */
export function validateJobForm(form: JobForm, preview: PreviewState, originalSchedule?: string): FormErrors {
  const errors: FormErrors = {};
  const name = form.name.trim();
  if (!name) errors.name = 'Give the job a name.';
  else if (name.length > MAX_NAME) errors.name = `Keep the name under ${MAX_NAME} characters.`;
  if (form.prompt.length > MAX_PROMPT) errors.prompt = `The prompt can be at most ${MAX_PROMPT} characters.`;
  else if (!form.prompt.trim() && form.skills.length === 0) errors.prompt = 'Say what the job should do, or pick a skill.';
  const schedule = form.schedule.trim();
  const unchanged = originalSchedule !== undefined && sameSchedule(schedule, originalSchedule);
  if (!schedule) errors.schedule = 'Pick or type a schedule.';
  else if (!unchanged) {
    const matches = 'schedule' in preview && preview.schedule === schedule;
    if (!matches || preview.status === 'loading') errors.schedule = 'Checking the schedule…';
    else if (preview.status === 'invalid') errors.schedule = preview.reason;
    else if (preview.status === 'error') errors.schedule = `Couldn’t check the schedule: ${preview.message}`;
  }
  return errors;
}

/** The PATCH body for an edit: only what changed. Empty = nothing to save. */
export function jobPatch(original: Job, form: JobForm): Partial<JobInput> {
  const patch: Partial<JobInput> = {};
  if (form.name.trim() !== original.name) patch.name = form.name.trim();
  if (form.prompt !== original.prompt) patch.prompt = form.prompt;
  if (!sameSchedule(form.schedule, original.schedule)) patch.schedule = form.schedule.trim();
  const same = form.skills.length === original.skills.length && form.skills.every((s, i) => s === original.skills[i]);
  if (!same) patch.skills = form.skills;
  return patch;
}

// ------------------------------------------------------------ display helpers

export type JobBadge = { label: string; tone: 'ok' | 'error' | 'dim' };

export function jobBadge(job: Job): JobBadge {
  if (job.lastStatus === 'error' || job.state === 'error') return { label: 'Error', tone: 'error' };
  if (job.paused) return { label: 'Paused', tone: 'dim' };
  if (job.state === 'completed') return { label: 'Done', tone: 'dim' };
  if (job.lastStatus === 'ok') return { label: 'OK', tone: 'ok' };
  return { label: 'Not run yet', tone: 'dim' };
}

/** "telegram:8869…" → "telegram" (the chat id is the user's, not something to put on screen). */
export function deliverLabel(deliver: string | null): string | null {
  if (!deliver) return null;
  return deliver.split(':')[0] || null;
}

/** Absolute, short: "Sat 28 Nov, 08:00". */
export function formatWhen(epoch: number | null): string {
  if (!epoch) return '—';
  return new Date(epoch * 1000).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** "in 5 min", "in 3 h", "in 2 d" (or "overdue"). */
export function untilText(epoch: number | null, now = Date.now()): string {
  if (!epoch) return '';
  const s = epoch - now / 1000;
  if (s < 0) return 'due now';
  if (s < 60) return 'in <1 min';
  if (s < 3600) return `in ${Math.round(s / 60)} min`;
  if (s < 86400) return `in ${Math.round(s / 3600)} h`;
  return `in ${Math.round(s / 86400)} d`;
}

export function runDuration(run: JobRun): string | null {
  if (!run.startedAt || !run.endedAt || run.endedAt < run.startedAt) return null;
  const s = Math.round(run.endedAt - run.startedAt);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} m ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} m`;
}

/** cron_complete → OK; anything else that ended is shown as its reason; no end = still running. */
export function runOutcome(run: JobRun): JobBadge {
  if (!run.endedAt && !run.endReason) return { label: 'Running', tone: 'dim' };
  if (run.endReason === 'cron_complete') return { label: 'OK', tone: 'ok' };
  if (run.endReason && /error|fail/i.test(run.endReason)) return { label: 'Error', tone: 'error' };
  return { label: run.endReason ? run.endReason.replace(/_/g, ' ') : 'Ended', tone: 'dim' };
}

// ------------------------------------------------------- RD Work tab (C1)

/** Local midnight (epoch s) of the day `nowMs` falls in. */
function dayStart(nowMs: number): number {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

/**
 * "Up next": jobs whose next run falls on today's local date, earliest first,
 * paused ones included (Hermes keeps next_run_at on pause), so a job switched
 * off stays on the timeline with its switch off.
 */
export function jobsForDay(jobs: readonly Job[], nowMs = Date.now()): Job[] {
  const from = dayStart(nowMs);
  const to = from + 86_400;
  return jobs
    .filter((j) => j.nextRunAt !== null && j.nextRunAt >= from && j.nextRunAt < to)
    .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0) || a.name.localeCompare(b.name));
}

/** Everything not on today's timeline: soonest first, never-scheduled last. */
export function laterJobs(jobs: readonly Job[], nowMs = Date.now()): Job[] {
  const today = new Set(jobsForDay(jobs, nowMs).map((j) => j.id));
  return jobs
    .filter((j) => !today.has(j.id))
    .sort((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity) || a.name.localeCompare(b.name));
}

/** "07:00" (24 h, local). */
export function clockText(epoch: number | null): string {
  if (!epoch) return '—';
  const d = new Date(epoch * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** The switch's state: on = enabled and not paused. */
export const jobOn = (j: Pick<Job, 'paused'>): boolean => !j.paused;

/** A job with the switch flipped locally (optimistic), before the bridge confirms. */
export function withOn(j: Job, on: boolean): Job {
  return { ...j, enabled: on, paused: !on, state: on ? 'scheduled' : 'paused' };
}

/** Show fetched jobs through the in-flight switch flips, so a refresh mid-request can't flip them back. */
export function applyToggles(jobs: readonly Job[], pending: Readonly<Record<string, boolean>>): Job[] {
  return jobs.map((j) => (j.id in pending ? withOn(j, pending[j.id]) : j));
}

/**
 * The Up-next switch: pause or resume (POST /jobs/{id}/pause|resume). Resolves with
 * the job as the bridge has it now (the returned record, or the optimistic one when
 * the bridge answers without a body).
 */
export async function setJobOn(api: Pick<JobsApi, 'action'>, job: Job, on: boolean): Promise<Job> {
  const out = await api.action(job.id, on ? 'resume' : 'pause');
  return out ?? withOn(job, on);
}

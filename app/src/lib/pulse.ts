/**
 * RD-C3: the Pulse client. B1 `GET /pulse?since=<epoch s>&cap=<1..10>` is one aggregated
 * poll for the Chats header, the Work sections and the Work tab dot:
 *   {needs_you:{approvals:[<B2 item>], approvals_total, blocked:[{task_id,title,question}], blocked_total},
 *    running:{items:[<B4 item + session_title>], total}, today:{items:[<notification>]},
 *    up_next:[{job_id,name,next_run_at,enabled}], counts:{unread,approvals,running,blocked}}
 *
 * One shared poller per bridge client, however many screens use it: every `usePulse`
 * subscribes, polling runs (every PULSE_POLL_MS) while at least one subscriber is
 * enabled, with the largest cap asked for. A bridge without B1 (404/405) → `unsupported`
 * and the poller stops; callers fall back (run strip, inbox unread).
 *
 * `current_preview` (tool args) stays in memory only: never cached, never logged.
 */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { ApiError, type BridgeClient } from './api';
import { useApp } from './AppContext';
import { isUnsupportedRoute, parseApproval, type ApprovalCardModel } from './approvals';
import { ChatListApi, useUnreadCount } from './chatlist';
import { parseInboxItem, type InboxItem } from './inbox';

export type RunningRun = {
  sessionId: string;
  runId: string;
  sessionTitle: string | null;
  startedAt: number | null;
  step: number | null;
  currentTool: string | null;
  currentPreview: string | null;
  awaitingApproval: boolean;
};

export type Pulse = {
  needsYou: {
    approvals: ApprovalCardModel[];
    approvalsTotal: number;
    blocked: { taskId: string; title: string; question: string | null }[];
    blockedTotal: number;
  };
  running: { items: RunningRun[]; total: number };
  /** Kinds brief|alert|job_failed|run_finished, newest first. */
  today: InboxItem[];
  upNext: { jobId: string; name: string; nextRunAt: number; enabled: boolean }[];
  counts: { unread: number; approvals: number; running: number; blocked: number };
};

export const PULSE_POLL_MS = 10_000;
export const PULSE_DEFAULT_CAP = 3;
const TODAY_KINDS = new Set(['brief', 'alert', 'job_failed', 'run_finished']);

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const id = (v: unknown): string | null => (typeof v === 'string' && ID_RE.test(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const count = (v: unknown, floor = 0): number => {
  const n = num(v);
  return n === null ? floor : Math.max(floor, Math.floor(n));
};

export function parseRunningRun(raw: unknown): RunningRun | null {
  const o = obj(raw);
  const sessionId = id(o.session_id);
  const runId = id(o.run_id);
  if (!sessionId || !runId) return null;
  const preview = str(o.current_preview);
  return {
    sessionId,
    runId,
    sessionTitle: str(o.session_title),
    startedAt: num(o.started_at),
    step: num(o.step),
    currentTool: str(o.current_tool),
    currentPreview: preview ? preview.slice(0, 120) : null,
    awaitingApproval: o.awaiting_approval === true,
  };
}

/** B1 body → Pulse. Throws when the top-level shape is wrong (not an object with counts). */
export function parsePulse(raw: unknown): Pulse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('counts' in (raw as Json)))
    throw new ApiError('Bridge returned an unexpected pulse', null, 'bad_response');
  const o = raw as Json;
  const ny = obj(o.needs_you);
  const approvals = arr(ny.approvals)
    .map(parseApproval)
    .filter((x): x is ApprovalCardModel => x !== null);
  const blocked: Pulse['needsYou']['blocked'] = [];
  for (const b of arr(ny.blocked)) {
    const r = obj(b);
    const taskId = id(r.task_id);
    const title = str(r.title);
    if (taskId && title) blocked.push({ taskId, title, question: str(r.question) });
  }
  const run = obj(o.running);
  const items = arr(run.items)
    .map(parseRunningRun)
    .filter((x): x is RunningRun => x !== null);
  const today = arr(obj(o.today).items)
    .map(parseInboxItem)
    .filter((x): x is InboxItem => x !== null && TODAY_KINDS.has(x.kind));
  const upNext: Pulse['upNext'] = [];
  for (const j of arr(o.up_next)) {
    const r = obj(j);
    const jobId = id(r.job_id);
    const at = num(r.next_run_at);
    if (jobId && at !== null) upNext.push({ jobId, name: str(r.name) ?? jobId, nextRunAt: at, enabled: r.enabled !== false });
  }
  upNext.sort((a, b) => a.nextRunAt - b.nextRunAt);
  const c = obj(o.counts);
  return {
    needsYou: {
      approvals,
      approvalsTotal: count(ny.approvals_total, approvals.length),
      blocked,
      blockedTotal: count(ny.blocked_total, blocked.length),
    },
    running: { items, total: count(run.total, items.length) },
    today,
    upNext,
    counts: { unread: count(c.unread), approvals: count(c.approvals), running: count(c.running), blocked: count(c.blocked) },
  };
}

/** Epoch seconds of local midnight today (the `since` of "Today"). */
export function localMidnight(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

export const clampCap = (cap: number | undefined): number => Math.min(10, Math.max(1, Math.floor(cap ?? PULSE_DEFAULT_CAP) || PULSE_DEFAULT_CAP));

export async function fetchPulse(
  client: Pick<BridgeClient, 'request'>,
  opts: { since?: number; cap?: number } = {},
): Promise<Pulse | 'unsupported'> {
  const since = opts.since ?? localMidnight();
  try {
    return parsePulse(await client.request(`/pulse?since=${since}&cap=${clampCap(opts.cap)}`, { timeoutMs: 8_000 }));
  } catch (e) {
    if (isUnsupportedRoute(e)) return 'unsupported';
    throw e;
  }
}

/** The tab dot: anything waiting on you, or unread notifications. */
export const pulseNeedsAttention = (p: Pulse | null): boolean =>
  !!p && (p.counts.approvals + p.counts.blocked > 0 || p.counts.unread > 0);

// ------------------------------------------------------------------ shared poller

type Snapshot = { pulse: Pulse | null; unsupported: boolean };
type Sub = { enabled: boolean; cap: number; listener: (s: Snapshot) => void };

export class PulseStore {
  private snap: Snapshot = { pulse: null, unsupported: false };
  private subs = new Set<Sub>();
  private watchers = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight: Promise<void> | null = null;
  private lastCap = 0;

  constructor(
    private readonly client: Pick<BridgeClient, 'request'>,
    private readonly intervalMs = PULSE_POLL_MS,
    private onError: (e: unknown) => void = () => undefined,
  ) {}

  /** Where poll errors go (the app's reportError); set by usePulse. */
  setOnError(fn: (e: unknown) => void): void {
    this.onError = fn;
  }

  get snapshot(): Snapshot {
    return this.snap;
  }

  subscribe(sub: Sub): () => void {
    this.subs.add(sub);
    this.reschedule();
    return () => {
      this.subs.delete(sub);
      this.reschedule();
    };
  }

  /** Snapshot changes only (useSyncExternalStore); polling is driven by subscribe(). */
  listen = (cb: () => void): (() => void) => {
    this.watchers.add(cb);
    return () => {
      this.watchers.delete(cb);
    };
  };

  getSnapshot = (): Snapshot => this.snap;

  /** A subscriber's enabled/cap changed. */
  update(): void {
    this.reschedule();
  }

  private cap(): number {
    let c = 0;
    for (const s of this.subs) if (s.enabled) c = Math.max(c, s.cap);
    return c || PULSE_DEFAULT_CAP;
  }

  private active(): boolean {
    for (const s of this.subs) if (s.enabled) return true;
    return false;
  }

  private reschedule(): void {
    const want = this.active() && !this.snap.unsupported;
    if (!want) {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      return;
    }
    const cap = this.cap();
    if (!this.timer) {
      this.timer = setInterval(() => void this.refresh(), this.intervalMs);
      void this.refresh();
    } else if (cap > this.lastCap) {
      void this.refresh();
    }
  }

  refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    const cap = this.cap();
    this.lastCap = cap;
    this.inflight = fetchPulse(this.client, { cap })
      .then(
        (p) => {
          this.set(p === 'unsupported' ? { pulse: null, unsupported: true } : { pulse: p, unsupported: false });
          if (p === 'unsupported') this.reschedule();
        },
        (e) => {
          // Transient errors keep the last pulse.
          this.onError(e);
        },
      )
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private set(s: Snapshot): void {
    this.snap = s;
    for (const sub of this.subs) sub.listener(s);
    for (const w of this.watchers) w();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

const stores = new WeakMap<object, PulseStore>();

function storeFor(client: Pick<BridgeClient, 'request'>): PulseStore {
  let s = stores.get(client);
  if (!s) {
    s = new PulseStore(client, PULSE_POLL_MS);
    stores.set(client, s);
  }
  return s;
}

/**
 * The Pulse for this screen. `enabled` = the screen is focused and online. Every caller
 * shares one poll (see PulseStore); `refresh()` for pull-to-refresh.
 */
export function usePulse(enabled: boolean, opts?: { cap?: number }): { pulse: Pulse | null; unsupported: boolean; refresh(): Promise<void> } {
  const { client, reportError } = useApp();
  const store = useMemo(() => (client ? storeFor(client) : null), [client]);
  useEffect(() => {
    store?.setOnError(reportError);
  }, [store, reportError]);
  const snap = useSyncExternalStore(store ? store.listen : noListen, store ? store.getSnapshot : emptySnapshot);
  const cap = clampCap(opts?.cap);
  const sub = useRef<Sub | null>(null);

  // Join the shared poll for this store; leave on unmount or a new client.
  useEffect(() => {
    if (!store) return;
    const s: Sub = { enabled: false, cap: PULSE_DEFAULT_CAP, listener: () => undefined };
    sub.current = s;
    const off = store.subscribe(s);
    return () => {
      sub.current = null;
      off();
    };
  }, [store]);

  // enabled/cap changes update the existing subscription (declared after it, so it runs after it).
  useEffect(() => {
    const s = sub.current;
    if (!s || !store) return;
    s.enabled = enabled;
    s.cap = cap;
    store.update();
  }, [enabled, cap, store]);

  const refresh = useCallback(() => (store ? store.refresh() : Promise.resolve()), [store]);
  return { pulse: snap.pulse, unsupported: snap.unsupported, refresh };
}

const EMPTY: Snapshot = { pulse: null, unsupported: false };
const emptySnapshot = (): Snapshot => EMPTY;
const noListen = (): (() => void) => () => undefined;

/** Is anything on Work waiting for the user? Pulse when supported, else Inbox unread. */
export function useWorkDot(enabled: boolean): boolean {
  const { client } = useApp();
  const { pulse, unsupported } = usePulse(enabled);
  const api = useMemo(() => (client ? new ChatListApi(client) : null), [client]);
  const { unread } = useUnreadCount(api, enabled && unsupported);
  return unsupported ? (unread?.count ?? 0) > 0 : pulseNeedsAttention(pulse);
}

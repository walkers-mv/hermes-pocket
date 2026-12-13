/**
 * Stream a reply and, if the connection drops mid-reply, RESUME it instead of
 * failing: reconnect with Last-Event-ID = the highest seq received and keep
 * appending.
 *
 * Never re-sends the user's message to "resume" — that would start a second
 * Hermes turn. Resume only reconnects to the run that is already going
 * (`GET /sessions/{id}/runs/{run_id}/events?after=<seq>`). The run id comes
 * from the events received (every Hermes event carries `run_id`); a reply that
 * was never acknowledged has none, and its error goes back to the send path.
 *
 * Outcomes:
 *  'complete' – the reply finished (first try or after a resume)
 *  'gone'     – the bridge says the run already ended while we were away; the
 *               caller should refetch history to get the final reply
 *  'aborted'  – the caller aborted (Stop, unpair, unmount)
 * Throws ApiError('interrupted') after `attempts` failed resumes, or at once when
 * the bridge has no resume route; partial text stays where the reducer put it.
 */
import { ApiError } from './api';
import type { ChatEvent } from './protocol';

export type Sink = (e: ChatEvent) => void;

export type ResumeArgs = {
  start: (sink: Sink) => Promise<void>;
  resume: (afterSeq: number, runId: string, sink: Sink) => Promise<void>;
  onEvent: Sink;
  /** attempt number while reconnecting, null once streaming again or given up */
  onReconnecting: (attempt: number | null) => void;
  signal: AbortSignal;
  /** Resume from here even before any event (manual retry of a failed stream). */
  afterSeq?: number;
  /** The run to resume (manual retry); otherwise learned from the events. */
  runId?: string | null;
  /** Skip `start` and go straight to resuming (manual retry). */
  resumeOnly?: boolean;
  attempts?: number;
  backoffMs?: (attempt: number) => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

export const RESUME_ATTEMPTS = 4;
const defaultBackoff = (attempt: number) => Math.min(1000 * 2 ** (attempt - 1), 8000); // 1s 2s 4s 8s

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

export const isInterrupted = (e: unknown): e is ApiError => e instanceof ApiError && e.code === 'interrupted';

/**
 * A stream the app can declare dead from outside. Run each attempt (the first
 * request, then every resume) through `attempt`. `kick()` makes the attempt in
 * flight fail at once with ApiError('interrupted'), so streamWithResume resumes
 * from the last seq (or, if Hermes never acknowledged it, the send path decides).
 * It also aborts that attempt's request and drops anything it still delivers. With
 * no attempt in flight (a backoff sleep, or the stream already over) it does nothing.
 *
 * For when the bridge says the run is over (409 no_active_run) while we still wait
 * on its stream: no terminal event is coming, and a half-open socket's read() may
 * never settle, so don't wait for either.
 */
export type KillableStream = {
  kick: () => void;
  attempt: (go: (sink: Sink, signal: AbortSignal) => Promise<void>, sink: Sink) => Promise<void>;
};

export function killableStream(outer: AbortSignal): KillableStream {
  let inFlight: (() => void) | null = null;
  return {
    kick: () => inFlight?.(),
    attempt(go, sink) {
      const own = new AbortController();
      const forward = () => own.abort();
      if (outer.aborted) own.abort();
      else outer.addEventListener('abort', forward, { once: true });
      let fail: (e: unknown) => void = () => {};
      const killed = new Promise<never>((_, reject) => {
        fail = reject;
      });
      const kick = () => {
        fail(new ApiError('Stream interrupted', null, 'interrupted')); // first, so it wins the race
        own.abort();
      };
      inFlight = kick;
      let live: Promise<void>;
      try {
        const guarded: Sink = (e) => {
          if (!own.signal.aborted) sink(e);
        };
        live = Promise.resolve(go(guarded, own.signal));
      } catch (e) {
        live = Promise.reject(e);
      }
      return Promise.race([live, killed]).finally(() => {
        outer.removeEventListener('abort', forward);
        if (inFlight === kick) inFlight = null;
      });
    },
  };
}

export async function streamWithResume(a: ResumeArgs): Promise<'complete' | 'gone' | 'aborted'> {
  const attempts = a.attempts ?? RESUME_ATTEMPTS;
  const backoff = a.backoffMs ?? defaultBackoff;
  const sleep = a.sleep ?? abortableSleep;
  let lastSeq = a.afterSeq ?? -1;
  let acknowledged = a.resumeOnly === true;
  let runId: string | null = a.runId ?? null;
  // Highest seq RECEIVED (not dispatched: the coalescer may still hold text).
  // Events without a seq (`end`, cards, keepalive comments never reach here)
  // don't move it.
  const track: Sink = (e) => {
    if (e.kind !== 'end') {
      acknowledged = true;
      if (e.seq !== null && e.seq > lastSeq) lastSeq = e.seq;
      if (e.runId) runId = e.runId;
    }
    a.onEvent(e);
  };

  if (!a.resumeOnly) {
    try {
      await a.start(track);
      return a.signal.aborted ? 'aborted' : 'complete';
    } catch (e) {
      if (a.signal.aborted) return 'aborted';
      // Not a mid-reply drop (or Hermes never acknowledged the message): the
      // caller's send/outbox retry logic owns it.
      // No run id: nothing to resume against, so the send path decides too.
      if (!isInterrupted(e) || !acknowledged || !runId) throw e;
    }
  }
  if (!runId) throw new ApiError('Connection lost.', null, 'interrupted');
  const run = runId;

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    a.onReconnecting(attempt);
    await sleep(backoff(attempt), a.signal);
    if (a.signal.aborted) return 'aborted';
    const before = lastSeq;
    try {
      await a.resume(lastSeq, run, track);
      a.onReconnecting(null);
      return a.signal.aborted ? 'aborted' : 'complete';
    } catch (e) {
      if (a.signal.aborted) return 'aborted';
      lastError = e;
      if (e instanceof ApiError && e.code === 'resume_gone') {
        a.onReconnecting(null);
        return 'gone';
      }
      if (e instanceof ApiError && (e.code === 'resume_unsupported' || e.isAuth)) break;
      // A resume that delivered new events and then dropped again earns a fresh
      // set of attempts: the connection works, it's just flaky.
      if (lastSeq > before) attempt = 0;
    }
  }
  a.onReconnecting(null);
  if (lastError instanceof ApiError && lastError.isAuth) throw lastError;
  throw new ApiError(
    lastError instanceof ApiError && lastError.code === 'resume_unsupported'
      ? 'Connection lost. This bridge can’t resume replies yet.'
      : 'Connection lost.',
    null,
    'interrupted',
  );
}

/**
 * Coalesce streamed text deltas so the chat re-renders at most once per
 * interval instead of once per token.
 *
 * Why: every reducer dispatch re-renders the streaming message. Hermes can send
 * hundreds of small `assistant.delta` events per answer; dispatching each one
 * made the app do work proportional to (deltas × text length) on the JS thread
 * and crash mid-stream on long answers (1.2.0).
 *
 * Rules:
 * - Consecutive deltas for the same run + message are merged into one delta
 *   (texts concatenated in arrival order; the merged event carries the last seq).
 * - The buffer is flushed on a timer (default 50 ms) — one emit per flush.
 * - Any non-delta event (tool.*, message.done, run.done, error, card, end, …)
 *   flushes the buffer SYNCHRONOUSLY first, then is emitted, so nothing is
 *   reordered or lost around completion.
 * - A delta for a different run/message flushes the pending one first.
 * - Replayed/duplicate deltas (seq ≤ highest seq already seen) are dropped
 *   here, because merging would otherwise hide them from the reducer's own
 *   seq check.
 */
import type { ChatEvent } from './protocol';

type Delta = Extract<ChatEvent, { kind: 'delta' }>;

export type Scheduler = {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
};

const timers: Scheduler = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export type DeltaCoalescer = {
  push: (ev: ChatEvent) => void;
  /** Emit anything buffered now. Safe to call repeatedly. */
  flush: () => void;
  /** Flush and stop accepting events (end of stream, stop, unmount). */
  close: () => void;
};

export function createDeltaCoalescer(
  emit: (ev: ChatEvent) => void,
  {
    intervalMs = 50,
    scheduler = timers,
    afterSeq,
  }: {
    intervalMs?: number;
    scheduler?: Scheduler;
    /** Treat seqs up to this as already applied (resuming an earlier stream). */
    afterSeq?: number;
  } = {},
): DeltaCoalescer {
  let pending: Delta | null = null;
  let timer: unknown = null;
  let maxSeq = afterSeq ?? -Infinity;
  let closed = false;

  const flush = () => {
    if (timer !== null) {
      scheduler.clear(timer);
      timer = null;
    }
    if (pending) {
      const out = pending;
      pending = null;
      emit(out);
    }
  };

  const push = (ev: ChatEvent) => {
    if (closed) return;
    const seq = ev.kind === 'end' ? null : ev.seq;
    if (ev.kind !== 'delta') {
      flush();
      if (seq !== null) maxSeq = Math.max(maxSeq, seq);
      emit(ev);
      return;
    }
    if (seq !== null) {
      if (seq <= maxSeq) return; // replay/duplicate
      maxSeq = seq;
    }
    if (!ev.text) return;
    if (pending && (pending.runId !== ev.runId || pending.messageId !== ev.messageId)) flush();
    if (pending) {
      pending = { ...pending, text: pending.text + ev.text, seq: seq ?? pending.seq };
    } else {
      pending = { ...ev };
    }
    if (timer === null) {
      timer = scheduler.set(() => {
        timer = null;
        flush();
      }, intervalMs);
    }
  };

  return {
    push,
    flush,
    close: () => {
      flush();
      closed = true;
    },
  };
}

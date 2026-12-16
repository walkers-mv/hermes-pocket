/**
 * Chat screen controller: history (cache first, then bridge), streaming send,
 * stop, and outbox flushing (N1).
 *
 * Retry policy: a send is retried only if it failed before ANY stream event
 * arrived (i.e. Hermes never acknowledged it with run.started). Once a run has
 * started, a broken stream is shown as an error instead of retried, so a
 * message is never delivered twice.
 *
 * SEND (P1-A): every user message has a turn id (outbox.ts newTurnId), sent as
 * `turn_id` on every attempt. A retry after a lost acknowledgment is then safe:
 * the bridge attaches it to the turn it already started. If the bridge can't
 * tell whether Hermes took it (409 turn_uncertain), the message is marked
 * 'uncertain' and NEVER re-sent automatically; Resend makes a new turn id.
 *
 * SEND (P1-B): Stop shows "Stopping…" and keeps reading the stream until the
 * bridge confirms (bridge.cancelled, or the run's own end). Never an instant
 * 'stopped'; after STOP_CONFIRM_MS without an answer it says so instead.
 *
 * STEER: send() while a turn is running steers it (POST /sessions/{id}/steer)
 * instead of queueing. A steer never becomes a message: it shows as a local chip
 * (state.steers) that the next history refresh drops. If the run ended first
 * (409 no_active_run / run_not_started / run_not_steerable) or the bridge can't
 * steer, the text is queued as a normal message; any other failure hands the text
 * back to the composer (hooks.onRestoreDraft). Text is never dropped. Anything
 * already queued goes first: then a send is queued too, never steered ahead of it.
 *
 * 409 no_active_run also means the stream we hold for that run is dead (no
 * terminal event is coming; on a half-open socket read() never settles). The
 * stream is kicked (resume.ts killableStream): it resumes from the last seq, or
 * settles from history, and the queued text then goes out as a normal message.
 *
 * RX-FWD (reply_to vs steer): a send that replies to a message (quote bar, or a
 * Yes / No / Too long chip) is NEVER steered. Hermes's steer takes plain text into
 * the running turn; it has no per-turn system message, and the reply context must
 * never enter the user's text (reactions spec invariant 3). So while a turn runs,
 * or while anything is queued, a reply-to send is queued in the outbox WITH its
 * reply_to, and the flush sends it as a normal turn bound to that message.
 */
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { ApiError, type SendExtras } from './api';
import { useApp } from './AppContext';
import { cache } from './cache';
import { chatReducer, initialChat } from './chat';
import { activeRunFor, isUnsupported } from './chatlist';
import { createDeltaCoalescer, type DeltaCoalescer } from './coalesce';
import { commandErrorText, commandStatus, rotatedTo } from './commands';
import { newTurnId } from './outbox';
import { isInterrupted, killableStream, streamWithResume, type KillableStream } from './resume';
import type { ChatEvent, ReplyTo } from './protocol';

/**
 * How a turn starts. 'send' is a normal message (queued and retried offline);
 * the others are command turns that are never queued or re-sent (W2-A1 adds
 * edit, a retry model, and the remember / save-skill instruction turns).
 */
type TurnStart =
  | { mode: 'send' }
  | { mode: 'retry'; model?: string | null }
  | { mode: 'edit'; messageId: number }
  | { mode: 'instruction'; kind: 'remember' | 'save-skill'; messageId: number; name?: string };

/** How long Stop waits for the bridge to confirm before saying it couldn't. */
export const STOP_CONFIRM_MS = 20_000;
/** A turn the bridge took without a stream (lost ack, reconciled): poll history for the reply. */
export const PENDING_POLL_MS = 3_000;
export const PENDING_POLL_MAX = 100;

/** STEER: 409s that mean "no run to steer any more": the text is queued instead. */
const STEER_TO_QUEUE = new Set(['no_active_run', 'run_not_started', 'run_not_steerable']);
export const STEER_QUEUED_NOTICE = 'Turn ended, message queued';
export const STEER_UNSUPPORTED_NOTICE = 'This box can’t steer a running turn yet, message queued';
/** Chip text: the first 60 characters of a steer. */
export const steerPreview = (text: string) => (text.length > 60 ? `${text.slice(0, 60)}…` : text);

/**
 * RD-A2: options for send(). `noQueue`: this chat has a sticky tool narrowing, which
 * the outbox can't carry, so the text must never be queued (that would run it with
 * every tool on). It steers the live run, or comes back to the composer with a notice.
 */
export type SendOptions = { noQueue?: boolean };
export const NARROWED_NOT_QUEUED_NOTICE = 'Not sent: this chat uses fewer tools, and a queued message can’t keep that. It’s kept in the composer.';
/** F5: see send(). */
export type SendDisposition = 'sent' | 'steered' | 'queued' | 'refused';
export const NARROWED_TURN_ENDED_NOTICE = 'The turn ended before your steer. Your message is back in the composer; send it now.';

/** 409 codes for a turn_id the bridge already knows and won't start again. */
const NOT_RESENT = new Set(['turn_uncertain', 'turn_failed']);

let counter = 0;
const newLocalId = () => `local_${Date.now().toString(36)}_${(counter++).toString(36)}`;

export type ChatHooks = {
  /**
   * The bridge said `409 session_rotated`: /compress moved this chat to `newId`.
   * A send that hit it has already been re-queued there.
   */
  onRotated?: (newId: string) => void;
  /** /retry rewound the old turn but couldn't start the new one: put the text back in the composer. */
  onRestoreDraft?: (text: string) => void;
  /** A /retry was refused before it started (e.g. 409 stream_active). History is refetched. */
  onCommandError?: (e: unknown) => void;
  /** STEER: a one-line status for the user (e.g. "Turn ended, message queued"). Never message text. */
  onNotice?: (text: string) => void;
  /**
   * The run to attach to on open (route params from the chat list's
   * background strip). Only a hint that skips the GET /runs?active=1 lookup.
   */
  attachHint?: { runId: string; after: number } | null;
};

export function useChat(sessionId: string, hooks: ChatHooks = {}) {
  const hooksRef = useRef(hooks);
  useEffect(() => {
    hooksRef.current = hooks;
  });
  const { client, conn, health, outbox, touchOutbox, reportError, outboxVersion, trackStream } = useApp();
  const canSteer = commandStatus(health ?? null, 'steer').available;
  const [state, dispatch] = useReducer(chatReducer, initialChat);
  const abortRef = useRef<AbortController | null>(null);
  const coalescerRef = useRef<DeltaCoalescer | null>(null);
  /** Where a dropped, un-resumed reply left off, for "tap to retry". */
  const lostRef = useRef<{ lastSeq: number; runId: string } | null>(null);
  const runningRef = useRef(false);
  const mounted = useRef(true);
  /** W2-A2/S4: extras of sends made with sendWith(), by local id (for "tap to retry"). */
  const extrasRef = useRef(new Map<string, SendExtras>());
  /** RX-FWD: reply_to of each queued reply-to send, by local id (a Resend after it gave up keeps it). */
  const queuedRepliesRef = useRef(new Map<string, ReplyTo>());
  /** SEND (P1-A): the turn id of each user message not (or no longer) in the outbox. */
  const turnIdsRef = useRef(new Map<string, string>());
  /** SEND (P1-B): Stop tapped for the current stream, waiting for the bridge. */
  const stoppingRef = useRef(false);
  const stopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The stream run() or resumeRun() is reading now; a steer refused with no_active_run kicks it. */
  const liveRef = useRef<KillableStream | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      abortRef.current?.abort();
      if (stopTimerRef.current) clearTimeout(stopTimerRef.current);
      if (pollRef.current) clearTimeout(pollRef.current);
    };
  }, []);

  /** The stream Stop was waiting on has ended (one way or another). */
  const endStopping = () => {
    stoppingRef.current = false;
    if (stopTimerRef.current) {
      clearTimeout(stopTimerRef.current);
      stopTimerRef.current = null;
    }
  };

  /**
   * A stream just ended and runningRef is false again: re-run the outbox flush for
   * what was queued behind it (a steer refused with no_active_run, a send while
   * offline). Otherwise it waits for an unrelated re-render (the 30 s health poll).
   */
  const releaseOutbox = useCallback(() => {
    if (mounted.current && outbox.forSession(sessionId).length > 0) touchOutbox();
  }, [outbox, sessionId, touchOutbox]);

  const refresh = useCallback(async () => {
    if (!client) return;
    try {
      const msgs = await client.messages(sessionId);
      cache.setMessages(sessionId, msgs);
      if (mounted.current) dispatch({ type: 'history', messages: msgs });
    } catch (e) {
      reportError(e);
    }
  }, [client, sessionId, reportError]);

  // Cold start: cache, queued sends, then live history.
  useEffect(() => {
    dispatch({ type: 'history', messages: cache.messages(sessionId) });
    for (const q of outbox.forSession(sessionId)) {
      dispatch({ type: 'send', localId: q.localId, text: q.text, queued: true });
    }
    void refresh();
  }, [sessionId, outbox, refresh]);

  /**
   * SEND (P1-A): the bridge took the turn but couldn't stream it (202 accepted). Poll
   * history until the reply lands (the last message is an assistant reply with text).
   */
  const followHistory = useCallback(() => {
    if (!client) return;
    if (pollRef.current) clearTimeout(pollRef.current);
    let n = 0;
    const tick = async () => {
      pollRef.current = null;
      if (!mounted.current) return;
      try {
        const msgs = await client.messages(sessionId);
        cache.setMessages(sessionId, msgs);
        if (!mounted.current) return;
        dispatch({ type: 'history', messages: msgs });
        const last = msgs[msgs.length - 1];
        if (last && last.role === 'assistant' && last.content.trim()) return;
      } catch {
        // keep polling; the connection may be coming back
      }
      if (++n < PENDING_POLL_MAX && mounted.current) pollRef.current = setTimeout(() => void tick(), PENDING_POLL_MS);
    };
    void tick();
  }, [client, sessionId]);

  const run = useCallback(
    async (localId: string, text: string, fromOutbox: boolean, how: TurnStart = { mode: 'send' }, extra?: SendExtras) => {
      const mode = how.mode;
      if (!client || runningRef.current) return;
      runningRef.current = true;
      const sentAt = Date.now();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const untrack = trackStream(ctrl);
      const live = killableStream(ctrl.signal);
      liveRef.current = live;
      let acknowledged = false;
      let pendingEnd = false; // 202 accepted: the reply will land in history
      // SEND (P1-A): one turn id per user message, the same on every attempt.
      let turnId: string | undefined;
      // RX-FWD: a queued reply-to send carries its reply_to through the flush.
      const queuedReply = fromOutbox && !extra ? outbox.replyToFor(localId) : null;
      if (mode === 'send') {
        turnId = (fromOutbox ? outbox.turnFor(localId) : null) ?? turnIdsRef.current.get(localId) ?? newTurnId();
        turnIdsRef.current.set(localId, turnId);
      }
      let lastSeq = -1; // highest seq received (the coalescer may still hold text)
      let runId: string | null = null; // every Hermes event carries run_id
      lostRef.current = null;
      // One dispatch per ~50 ms of streamed text, not one per token (see coalesce.ts).
      const coalescer = createDeltaCoalescer((event) => {
        if (mounted.current) dispatch({ type: 'event', event });
      });
      coalescerRef.current = coalescer;
      const sink = (event: ChatEvent) => {
        if (event.kind === 'end' && event.pending) pendingEnd = true;
        if (event.kind !== 'end') {
          acknowledged = true;
          if (event.seq !== null && event.seq > lastSeq) lastSeq = event.seq;
          if (event.runId) runId = event.runId;
        }
        coalescer.push(event);
      };
      dispatch({ type: 'sending', localId });
      try {
        // A mid-reply drop reconnects to the same run (never re-sends the message).
        const outcome = await streamWithResume({
          start: (s) =>
            live.attempt((sink, signal) => {
              switch (how.mode) {
                case 'retry':
                  return client.retryTurn(sessionId, sink, signal, how.model);
                case 'edit':
                  return client.editTurn(sessionId, how.messageId, text, sink, signal);
                case 'instruction':
                  return client.instructionTurn(
                    sessionId,
                    how.kind,
                    { message_id: how.messageId, ...(how.name ? { name: how.name } : {}) },
                    sink,
                    signal,
                  );
                default:
                  return client.sendMessage(sessionId, text, sink, signal, {
                    ...extra,
                    ...(queuedReply ? { replyTo: queuedReply } : {}),
                    turnId,
                  });
              }
            }, s),
          resume: (after, rid, s) => live.attempt((sink, signal) => client.resumeStream(sessionId, rid, after, sink, signal), s),
          onEvent: sink,
          onReconnecting: (attempt) => {
            if (attempt !== null) coalescer.flush();
            if (mounted.current) dispatch({ type: 'reconnecting', attempt });
          },
          signal: ctrl.signal,
        });
        coalescer.close();
        // The run finished while we were disconnected: settle, then history has the reply.
        if (outcome === 'gone' && mounted.current) dispatch({ type: 'event', event: { kind: 'end' } });
        if (fromOutbox || stoppingRef.current) {
          outbox.remove(localId);
          touchOutbox();
        }
        if (pendingEnd && !ctrl.signal.aborted) followHistory();
        else if (!ctrl.signal.aborted) await refresh();
      } catch (e) {
        coalescer.close(); // buffered text lands before any failure state
        if (ctrl.signal.aborted) {
          // Stopped or unpaired: the user doesn't want this delivered later.
          outbox.remove(localId);
          touchOutbox();
          return;
        }
        reportError(e);
        const code = e instanceof ApiError ? e.serverCode : null;
        if (stoppingRef.current) {
          // Stop was tapped and the stream broke before the bridge confirmed it: never
          // re-send, and don't claim it stopped.
          outbox.remove(localId);
          touchOutbox();
          if (mounted.current) {
            if (code === 'turn_cancelled') dispatch({ type: 'event', event: { kind: 'cancelled', runId: null, seq: null } });
            else if (acknowledged) dispatch({ type: 'stopUnconfirmed', error: 'Stop not confirmed. Check the chat.' });
            else dispatch({ type: 'uncertain', localId });
          }
          return;
        }
        if (mode === 'send' && code !== null && (NOT_RESENT.has(code) || code === 'turn_cancelled')) {
          // SEND (P1-A): the bridge knows this turn and won't start it again. Never
          // auto-resubmit; the user checks the chat and Resends (a new turn id).
          outbox.remove(localId);
          touchOutbox();
          if (mounted.current) {
            dispatch(
              code === 'turn_cancelled'
                ? { type: 'event', event: { kind: 'cancelled', runId: null, seq: null } }
                : { type: 'uncertain', localId },
            );
          }
          return;
        }
        if (extra) {
          // sendWith(): never queued (upload ids and a narrowed toolset are not
          // replayed later); a failure before the run started is "tap to retry".
          const msg = e instanceof Error ? e.message : 'Send failed';
          const resumable = acknowledged && isInterrupted(e) && runId !== null;
          if (resumable && runId) lostRef.current = { lastSeq, runId };
          if (mounted.current) {
            dispatch(acknowledged ? { type: 'streamFailed', error: msg, retryable: resumable } : { type: 'sendFailed', localId, error: msg });
          }
          const moved = rotatedTo(e);
          if (moved) hooksRef.current.onRotated?.(moved);
          return;
        }
        const newId = rotatedTo(e);
        if (newId) {
          // Compressed into a new session: nothing was sent here. Hand the text
          // to the new session's outbox (a retry re-sends it as a normal message).
          // A reply_to is dropped: the message it quotes is in the old chat.
          outbox.remove(localId);
          outbox.enqueue(newId, text, localId);
          touchOutbox();
          if (mounted.current) dispatch({ type: 'sendFailed', localId, error: 'Moved to the compressed chat' });
          hooksRef.current.onRotated?.(newId);
          return;
        }
        if (mode !== 'send') {
          // Never queued or re-sent: a command turn (/retry, edit, remember…) is not replayed later.
          if (acknowledged) {
            // The new turn exists on the box; only the stream broke.
            const msg = e instanceof Error ? e.message : 'Retry failed';
            if (mounted.current) dispatch({ type: 'streamFailed', error: msg, retryable: false });
            return;
          }
          // Refused before a turn started: show the box's history again, not a
          // "tap to retry" bubble that would send the text a second time.
          if (mounted.current) dispatch({ type: 'discard', localId });
          if (e instanceof ApiError && e.info.rewound && e.info.messageText) hooksRef.current.onRestoreDraft?.(e.info.messageText);
          hooksRef.current.onCommandError?.(e);
          void refresh();
          return;
        }
        const retriable =
          !acknowledged && e instanceof ApiError && (e.code === 'network' || e.code === 'interrupted' || (e.status ?? 0) >= 500);
        // Queued at the time it was first sent, so whatever was typed after it stays after it.
        if (!fromOutbox && retriable) outbox.enqueue(sessionId, text, localId, sentAt, turnId);
        if (retriable) outbox.markAttempt(localId);
        if (retriable && !outbox.exhausted(localId)) {
          touchOutbox();
          if (mounted.current) dispatch({ type: 'requeue', localId });
        } else {
          if (queuedReply) queuedRepliesRef.current.set(localId, queuedReply); // Resend keeps the binding
          outbox.remove(localId); // no-op if it was never queued
          touchOutbox();
          const msg = e instanceof Error ? e.message : 'Send failed';
          const resumable = acknowledged && isInterrupted(e) && runId !== null;
          if (resumable && runId) lostRef.current = { lastSeq, runId };
          if (mounted.current) {
            dispatch(acknowledged ? { type: 'streamFailed', error: msg, retryable: resumable } : { type: 'sendFailed', localId, error: msg });
          }
        }
      } finally {
        coalescer.close();
        if (coalescerRef.current === coalescer) coalescerRef.current = null;
        if (liveRef.current === live) liveRef.current = null;
        untrack();
        runningRef.current = false;
        endStopping();
        if (abortRef.current === ctrl) abortRef.current = null;
        releaseOutbox();
      }
    },
    [client, sessionId, outbox, touchOutbox, refresh, reportError, trackStream, followHistory, releaseOutbox],
  );

  /** Queue `text` as a normal message (sent when connected and idle), optionally bound by reply_to. */
  const enqueue = useCallback(
    (text: string, replyTo?: ReplyTo): string => {
      const localId = newLocalId();
      outbox.enqueue(sessionId, text, localId, undefined, undefined, replyTo);
      if (replyTo) queuedRepliesRef.current.set(localId, replyTo);
      touchOutbox();
      if (mounted.current) dispatch({ type: 'send', localId, text, queued: true });
      return localId;
    },
    [outbox, sessionId, touchOutbox],
  );

  /** STEER: add `text` to the running turn; queue it if the run is gone; never drop it. */
  const steer = useCallback(
    async (text: string, noQueue = false) => {
      if (!client) return;
      const aimedAt = liveRef.current; // the stream of the run this steer is for
      try {
        await client.steer(sessionId, text);
        if (mounted.current) dispatch({ type: 'steered', id: newLocalId(), text });
      } catch (e) {
        const code = e instanceof ApiError ? e.serverCode : null;
        if (code !== null && STEER_TO_QUEUE.has(code)) {
          if (noQueue) {
            hooksRef.current.onRestoreDraft?.(text);
            hooksRef.current.onNotice?.(NARROWED_TURN_ENDED_NOTICE);
          } else {
            enqueue(text);
            hooksRef.current.onNotice?.(STEER_QUEUED_NOTICE);
          }
          if (code === 'no_active_run' && aimedAt && liveRef.current === aimedAt) {
            // The bridge has no run in flight, so no terminal event is coming on the
            // stream we still hold for it (a half-open socket the read watchdog hasn't
            // caught yet, or the run's last events still on the wire). Kick it: it
            // resumes from the last seq (the bridge replays the tail from its buffer,
            // or says the run is gone and history settles the reply), run() ends, and
            // the outbox sends this text. Only no_active_run: the other codes mean the
            // run exists, so its stream is left alone.
            aimedAt.kick();
          }
          return;
        }
        reportError(e);
        hooksRef.current.onRestoreDraft?.(text);
        hooksRef.current.onNotice?.(`Couldn’t steer, your message is back in the composer. ${commandErrorText(e)}`);
      }
    },
    [client, sessionId, enqueue, reportError],
  );

  /**
   * F5: what became of the text. 'sent' (a new turn), 'steered' (handed to the running
   * turn; if the bridge refuses later, onRestoreDraft gives it back), 'queued' (outbox),
   * 'refused' (nothing happened: the caller still holds the text, so it is NOT handed
   * back through onRestoreDraft; onNotice says why). Callers clear their input only
   * when the text was accepted.
   */
  const send = useCallback(
    (raw: string, opts: SendOptions = {}): SendDisposition => {
      const text = raw.trim();
      if (!text) return 'refused';
      const refuse = (): SendDisposition => {
        hooksRef.current.onNotice?.(NARROWED_NOT_QUEUED_NOTICE);
        return 'refused';
      };
      // Messages already waiting go first: never steer (or send) ahead of them.
      const queuedAhead = outbox.forSession(sessionId).length > 0;
      if (conn === 'ok' && runningRef.current && !stoppingRef.current && client && !queuedAhead) {
        if (canSteer) {
          void steer(text, opts.noQueue === true);
          return 'steered';
        }
        if (opts.noQueue) return refuse();
        enqueue(text);
        hooksRef.current.onNotice?.(STEER_UNSUPPORTED_NOTICE);
        return 'queued';
      }
      const localId = newLocalId();
      if (conn === 'ok' && !runningRef.current && !queuedAhead) {
        turnIdsRef.current.set(localId, newTurnId());
        dispatch({ type: 'send', localId, text, queued: false });
        void run(localId, text, false);
        return 'sent';
      }
      if (opts.noQueue) return refuse();
      enqueue(text);
      return 'queued';
    },
    [conn, client, canSteer, steer, enqueue, outbox, sessionId, run],
  );

  /**
   * Send with upload ids, a narrowed toolset list (W2-A2, S4) and/or a reply_to (RX).
   * Upload ids and a narrowed toolset go only when online and idle (nothing queued):
   * those sends never go through the outbox. A reply_to ALONE (RX-FWD), online while a
   * turn runs or behind queued sends, is queued with its reply_to (never steered) and
   * the local id is returned. Offline, every extras send is refused (null).
   * Text may be empty when there are attachments. Returns the new item's local
   * id, or null if it can't send now (the composer keeps its state). With no
   * extras it is a plain send() (outbox rules apply) and returns 'sent'.
   */
  const sendWith = useCallback(
    (raw: string, extra: SendExtras): string | null => {
      const text = raw.trim();
      const hasExtra = !!(extra.attachments?.length || extra.toolsets?.length || extra.replyTo);
      if (!hasExtra) {
        if (!text) return null;
        send(text);
        return 'sent';
      }
      if (!text && !extra.attachments?.length) return null;
      if (conn !== 'ok') return null; // offline: the composer keeps the draft (and the quote)
      const blocked = runningRef.current || outbox.forSession(sessionId).length > 0;
      const replyOnly = !!extra.replyTo && !extra.attachments?.length && !extra.toolsets?.length;
      if (blocked && replyOnly && extra.replyTo) return enqueue(text, extra.replyTo);
      if (blocked) return null;
      const localId = newLocalId();
      extrasRef.current.set(localId, extra);
      dispatch({ type: 'send', localId, text, queued: false });
      void run(localId, text, false, { mode: 'send' }, extra);
      return localId;
    },
    [conn, outbox, sessionId, run, send, enqueue],
  );

  /**
   * /retry (S2): replace the last exchange with a fresh reply to the same user
   * message. Streams like a send. Refused (false) while a reply is running or
   * there's no user message to retry.
   */
  const retryLast = useCallback((): boolean => {
    if (!client || runningRef.current) return false;
    let text: string | null = null;
    for (let i = state.items.length - 1; i >= 0; i--) {
      if (state.items[i].role === 'user') {
        text = state.items[i].content;
        break;
      }
    }
    if (!text) return false;
    const localId = newLocalId();
    dispatch({ type: 'retrying', localId, text });
    void run(localId, text, false, { mode: 'retry' });
    return true;
  }, [client, state.items, run]);

  /** W2-A1 Regenerate: /retry with an optional model override. Same rules as retryLast. */
  const regenerate = useCallback(
    (model: string | null): boolean => {
      if (!client || runningRef.current) return false;
      let text: string | null = null;
      for (let i = state.items.length - 1; i >= 0; i--) {
        if (state.items[i].role === 'user') {
          text = state.items[i].content;
          break;
        }
      }
      if (!text) return false;
      const localId = newLocalId();
      dispatch({ type: 'retrying', localId, text });
      void run(localId, text, false, { mode: 'retry', model });
      return true;
    },
    [client, state.items, run],
  );

  /**
   * W2-A1 Edit & resend: rewind to user message `itemId` (a server id) and send
   * `text` in its place. Locally drops that message and everything after it.
   */
  const editResend = useCallback(
    (itemId: string, messageId: number, raw: string): boolean => {
      const text = raw.trim();
      if (!client || runningRef.current || !text) return false;
      const localId = newLocalId();
      dispatch({ type: 'retrying', localId, text, fromId: itemId });
      void run(localId, text, false, { mode: 'edit', messageId });
      return true;
    },
    [client, run],
  );

  /**
   * W2-A1 Remember / Save as skill: the bridge sends a visible instruction turn.
   * `label` is the local placeholder until history shows the real text.
   */
  const instruct = useCallback(
    (kind: 'remember' | 'save-skill', messageId: number, label: string, name?: string): boolean => {
      if (!client || runningRef.current) return false;
      const localId = newLocalId();
      dispatch({ type: 'send', localId, text: label, queued: false });
      void run(localId, label, false, { mode: 'instruction', kind, messageId, name });
      return true;
    },
    [client, run],
  );

  /**
   * Re-send a message that failed permanently. An 'uncertain' one (Hermes may have
   * it) is the user's explicit Resend: a NEW turn id, so the bridge starts it. Any
   * other failure never reached Hermes, so the same turn id is kept (still deduped).
   */
  const retry = useCallback(
    (localId: string) => {
      const item = state.items.find((it) => it.id === localId);
      if (!item) return;
      const turnId =
        item.status === 'uncertain' || item.status === 'stopped'
          ? newTurnId()
          : (outbox.turnFor(localId) ?? turnIdsRef.current.get(localId) ?? newTurnId());
      turnIdsRef.current.set(localId, turnId);
      const extra = extrasRef.current.get(localId);
      if (extra) {
        // Re-send directly with the same upload ids (never via the outbox).
        if (conn === 'ok' && !runningRef.current) void run(localId, item.content, false, { mode: 'send' }, extra);
        return;
      }
      outbox.remove(localId);
      outbox.enqueue(sessionId, item.content, localId, Date.now(), turnId, queuedRepliesRef.current.get(localId));
      touchOutbox();
      dispatch({ type: 'requeue', localId });
    },
    [state.items, outbox, sessionId, touchOutbox, conn, run],
  );

  /**
   * SEND (P1-B): ask the bridge to stop and keep reading until it confirms
   * (bridge.cancelled or the run's own end). The bridge records a Stop that lands
   * while the turn is still starting and applies it once Hermes has the run.
   */
  const stop = useCallback(() => {
    if (!client || stoppingRef.current) return;
    stoppingRef.current = true;
    coalescerRef.current?.flush(); // text already received shows before "Stopping…"
    dispatch({ type: 'stopping' });
    const ctrl = abortRef.current;
    const cancelled = client.cancel(sessionId);
    if (!ctrl || !runningRef.current) {
      // No stream of ours to confirm on: the bridge's answer is the confirmation.
      cancelled
        .then(() => mounted.current && dispatch({ type: 'stopped' }))
        .catch((e: unknown) => {
          if (!mounted.current) return;
          if (e instanceof ApiError && e.serverCode === 'no_active_stream') dispatch({ type: 'stopped' });
          else {
            reportError(e);
            dispatch({ type: 'stopUnconfirmed', error: 'Stop not confirmed. Check the chat.' });
          }
        })
        .finally(() => {
          stoppingRef.current = false;
          setTimeout(() => void refresh(), 1500);
        });
      return;
    }
    cancelled.catch((e: unknown) => {
      // 404 no_active_stream: nothing left on the bridge; our stream ends on its own.
      if (!(e instanceof ApiError && e.serverCode === 'no_active_stream')) reportError(e);
    });
    if (stopTimerRef.current) clearTimeout(stopTimerRef.current);
    stopTimerRef.current = setTimeout(() => {
      stopTimerRef.current = null;
      if (!stoppingRef.current || abortRef.current !== ctrl) return;
      ctrl.abort(); // stop waiting; say so rather than claim it stopped
      // No history refresh here: it would drop this notice (an assistant error item).
      if (mounted.current) dispatch({ type: 'stopUnconfirmed', error: 'Stop not confirmed. Check the chat.' });
    }, STOP_CONFIRM_MS);
  }, [client, sessionId, refresh, reportError]);

  /**
   * Reconnect to `lost.runId` after `lost.lastSeq` (resumeOnly: never re-POSTs
   * the message). The caller has set runningRef. On the end, refresh history.
   * `immediate`: attach on open, so skip the first reconnect backoff.
   */
  const resumeRun = useCallback(async (lost: { lastSeq: number; runId: string }, immediate = false) => {
    if (!client) {
      runningRef.current = false;
      return;
    }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const untrack = trackStream(ctrl);
    const live = killableStream(ctrl.signal);
    liveRef.current = live;
    let lastSeq = lost.lastSeq;
    const coalescer = createDeltaCoalescer(
      (event) => {
        if (mounted.current) dispatch({ type: 'event', event });
      },
      { afterSeq: lost.lastSeq },
    );
    coalescerRef.current = coalescer;
    try {
      const outcome = await streamWithResume({
        start: async () => {},
        resumeOnly: true,
        afterSeq: lost.lastSeq,
        runId: lost.runId,
        ...(immediate ? { backoffMs: (n: number) => (n === 1 ? 0 : Math.min(1000 * 2 ** (n - 2), 8000)) } : {}),
        resume: (after, rid, s) => live.attempt((sink, signal) => client.resumeStream(sessionId, rid, after, sink, signal), s),
        onEvent: (event) => {
          if (event.kind !== 'end' && event.seq !== null && event.seq > lastSeq) lastSeq = event.seq;
          coalescer.push(event);
        },
        onReconnecting: (attempt) => {
          if (attempt !== null) coalescer.flush();
          if (mounted.current) dispatch({ type: 'reconnecting', attempt });
        },
        signal: ctrl.signal,
      });
      coalescer.close();
      lostRef.current = null;
      if (outcome === 'gone' && mounted.current) dispatch({ type: 'event', event: { kind: 'end' } });
      if (!ctrl.signal.aborted) await refresh();
    } catch (e) {
      coalescer.close();
      if (ctrl.signal.aborted) return;
      reportError(e);
      lostRef.current = { lastSeq, runId: lost.runId };
      const msg = e instanceof Error ? e.message : 'Connection lost.';
      if (mounted.current) dispatch({ type: 'streamFailed', error: msg, retryable: isInterrupted(e) });
    } finally {
      coalescer.close();
      if (coalescerRef.current === coalescer) coalescerRef.current = null;
      if (liveRef.current === live) liveRef.current = null;
      untrack();
      runningRef.current = false;
      endStopping();
      if (abortRef.current === ctrl) abortRef.current = null;
      releaseOutbox();
    }
  }, [client, sessionId, refresh, reportError, trackStream, releaseOutbox]);

  /**
   * "Tap to retry" on a reply whose stream dropped: reconnect to the same run
   * from where it left off. Never re-sends the user's message.
   */
  const retryStream = useCallback(async () => {
    const lost = lostRef.current;
    if (!client || runningRef.current || !lost) return;
    runningRef.current = true;
    await resumeRun(lost);
  }, [client, resumeRun]);

  /**
   * Attach on open: if this chat has a run in flight (left behind by a locked
   * phone, a push tap, the background strip), stream it from the bridge's
   * buffer instead of showing a stale history. Once per chat, when online.
   * Source of truth is GET /runs?active=1; the hint only skips that lookup.
   */
  const attachedFor = useRef<string | null>(null);
  const hintRef = useRef(hooks.attachHint ?? null);
  const online = conn === 'ok';
  /**
   * RD-A2 (C4): the attach-on-open check for this chat is over (a live run was
   * attached, or there was none). Until then a send would be taken for a steer, so
   * the screen's send-on-open waits for this.
   */
  const [opened, setOpened] = useState<string | null>(null);
  useEffect(() => {
    if (!client || !online || attachedFor.current === sessionId) return;
    attachedFor.current = sessionId;
    if (runningRef.current) {
      setOpened(sessionId);
      return; // a send already owns the stream
    }
    runningRef.current = true; // hold the outbox until we know
    const hint = hintRef.current;
    hintRef.current = null;
    void (async () => {
      let target: { lastSeq: number; runId: string } | null = hint ? { runId: hint.runId, lastSeq: hint.after } : null;
      if (!target) {
        try {
          const r = await activeRunFor(client, sessionId);
          if (r) target = { runId: r.runId, lastSeq: 0 };
        } catch (e) {
          if (!isUnsupported(e)) reportError(e);
        }
      }
      if (!target || !mounted.current) {
        runningRef.current = false;
        if (mounted.current) setOpened(sessionId);
        touchOutbox(); // re-run the outbox flush we held back
        return;
      }
      setOpened(sessionId);
      await resumeRun(target, true);
      touchOutbox();
    })();
  }, [client, online, sessionId, resumeRun, reportError, touchOutbox]);

  // Flush the outbox whenever we're connected and idle.
  useEffect(() => {
    if (conn !== 'ok' || state.busy || runningRef.current) return;
    const next = outbox.next(sessionId);
    if (next) void run(next.localId, next.text, true);
  }, [conn, state.busy, outbox, sessionId, run, outboxVersion]);

  return {
    state,
    send,
    sendWith,
    stop,
    retry,
    retryStream,
    refresh,
    retryLast,
    regenerate,
    editResend,
    instruct,
    /** RD-A2: the open-time run check is done for this chat (see `opened`). */
    opened: opened === sessionId,
  };
}

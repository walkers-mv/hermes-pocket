/**
 * V3 + V4 voice mode: the hands-free, half-duplex turn loop as a PURE state
 * machine (docs/SPIKE-voice.md §3 options A + B, Wave 3c VB).
 *
 *   checking ─ready─▶ listening ─heard──▶ thinking ─replyDone─▶ speaking ─spoken─▶ listening …
 *      │refused            ▲  │no_speech×N / error              │ tap (interrupt)
 *      ▼                   │  ▼                                 ▼
 *   refused             paused ◀─replyFailed─ thinking      listening
 *
 * Half-duplex: the mic is never open while Hermes speaks (no echo barge-in; the
 * speaker would transcribe itself). Tap is the only interrupt.
 *
 * Approvals (D13): an approval pending in ANY phase moves to `approval`: the
 * recognizer is aborted, TTS reads the card's text aloud, and the loop then
 * waits. Nothing in `approval` starts listening, and a transcript that arrives
 * late is dropped. This module has no way to answer an approval at all (no
 * effect does): only a tap on the card's own buttons can, outside the loop.
 * The loop resumes only when the card stops being pending.
 *
 * step() returns the next state plus effects; the controller performs them and
 * feeds results back as events tagged with the listen/speak id they belong to,
 * so a result from an aborted listen or a replaced utterance is ignored.
 */

/** Mirrors SttError in src/voice/stt.ts (lane VA's binding interface). */
export type SttErrorCode =
  | 'not_ready'
  | 'permission_denied'
  | 'no_speech'
  | 'network'
  | 'language_not_supported'
  | 'busy'
  | 'aborted'
  | 'unknown';

export type Phase = 'checking' | 'refused' | 'listening' | 'thinking' | 'speaking' | 'approval' | 'paused' | 'ended';

/** What to do once a pending approval is no longer pending. */
type AfterApproval = { kind: 'reply'; text: string } | { kind: 'failed'; message: string } | null;

export type LoopState = {
  phase: Phase;
  /** Id of the listen the loop is waiting on (0 = none). */
  listenId: number;
  /** Id of the utterance the loop is waiting on (0 = none). */
  speakId: number;
  /** Interim words of the current listen, for the screen only. */
  partial: string;
  /** Consecutive listens that heard nothing. */
  quiet: number;
  /** Shown in `paused` and `refused`. */
  message: string | null;
  /** The approval card being waited on, and every card already read aloud. */
  approvalId: string | null;
  announced: string[];
  /** A reply (or failure) that finished while the approval was up. */
  after: AfterApproval;
  /** The text the user's last turn sent, for the screen. */
  lastHeard: string | null;
};

export type LoopEvent =
  | { type: 'ready'; busy: boolean }
  | { type: 'refused'; message: string }
  | { type: 'partial'; listenId: number; text: string }
  | { type: 'heard'; listenId: number; text: string }
  | { type: 'listenFailed'; listenId: number; error: SttErrorCode }
  | { type: 'replyDone'; text: string }
  | { type: 'replyFailed'; message: string }
  | { type: 'spoken'; speakId: number }
  | { type: 'tap' }
  | { type: 'approvalPending'; cardId: string; text: string }
  | { type: 'approvalCleared'; busy: boolean }
  | { type: 'background' }
  | { type: 'stop' };

export type Effect =
  /** Open the mic for one utterance (after `delayMs`). */
  | { type: 'listen'; listenId: number; delayMs: number }
  /** Finish the current listen now and keep what was heard (stt.stop). */
  | { type: 'finishListen' }
  /** Discard the current listen (stt.abort). */
  | { type: 'abortListen' }
  | { type: 'speak'; speakId: number; text: string }
  | { type: 'stopSpeaking' }
  /** Send through the chat's normal send path. */
  | { type: 'send'; text: string }
  /** Voice mode is over: the screen closes. */
  | { type: 'close' };

/** Pause after TTS ends before the mic opens, so the tail of the reply isn't heard (§3 B). */
export const RELISTEN_DELAY_MS = 300;
/** Listens in a row that hear nothing before the loop pauses ("Tap to talk"). */
export const MAX_QUIET_LISTENS = 2;

export const initialLoop: LoopState = {
  phase: 'checking',
  listenId: 0,
  speakId: 0,
  partial: '',
  quiet: 0,
  message: null,
  approvalId: null,
  announced: [],
  after: null,
  lastHeard: null,
};

export const STT_MESSAGES: Record<SttErrorCode, string> = {
  not_ready: 'On-device speech recognition isn’t ready. See Settings → Voice check.',
  permission_denied: 'Hermes doesn’t have microphone access. Allow it in Android settings.',
  no_speech: 'Didn’t catch that.',
  network: 'Speech recognition needed the network. Voice mode only uses on-device recognition.',
  language_not_supported: 'This language isn’t available for on-device recognition.',
  busy: 'The microphone is busy with another app.',
  aborted: 'Listening was interrupted.',
  unknown: 'Speech recognition failed.',
};

export const TAP_TO_TALK = 'Tap anywhere to talk.';

type Out = { state: LoopState; effects: Effect[] };

const same = (state: LoopState): Out => ({ state, effects: [] });

function listen(s: LoopState, delayMs: number, extra: Partial<LoopState> = {}): Out {
  const listenId = s.listenId + 1;
  return {
    state: { ...s, ...extra, phase: 'listening', listenId, speakId: 0, partial: '', message: null },
    effects: [{ type: 'listen', listenId, delayMs }],
  };
}

function speakReply(s: LoopState, text: string): Out {
  if (!text.trim()) return listen(s, 0, { after: null });
  const speakId = s.speakId + 1;
  return { state: { ...s, phase: 'speaking', speakId, after: null }, effects: [{ type: 'speak', speakId, text }] };
}

const pause = (s: LoopState, message: string): Out => ({
  state: { ...s, phase: 'paused', listenId: 0, speakId: 0, partial: '', message, after: null },
  effects: [],
});

/** Effects that silence whatever the current phase has open. */
function silence(s: LoopState): Effect[] {
  if (s.phase === 'listening') return [{ type: 'abortListen' }];
  if (s.phase === 'speaking' || (s.phase === 'approval' && s.speakId !== 0)) return [{ type: 'stopSpeaking' }];
  return [];
}

export function step(s: LoopState, e: LoopEvent): Out {
  if (s.phase === 'ended') return same(s);

  switch (e.type) {
    case 'stop':
    case 'background':
      return {
        state: { ...s, phase: 'ended', listenId: 0, speakId: 0, partial: '' },
        effects: [{ type: 'abortListen' }, { type: 'stopSpeaking' }, { type: 'close' }],
      };

    case 'ready':
      if (s.phase !== 'checking') return same(s);
      // Opened while a reply is still streaming: wait for it and read it out.
      return e.busy ? same({ ...s, phase: 'thinking' }) : listen(s, 0);

    case 'refused':
      if (s.phase !== 'checking') return same(s);
      return same({ ...s, phase: 'refused', message: e.message });

    case 'partial':
      if (s.phase !== 'listening' || e.listenId !== s.listenId) return same(s);
      return same({ ...s, partial: e.text });

    case 'heard': {
      // Only the listen we're waiting on, and only while listening: never in `approval`.
      if (s.phase !== 'listening' || e.listenId !== s.listenId) return same(s);
      const text = e.text.trim();
      if (!text) {
        const quiet = s.quiet + 1;
        return quiet >= MAX_QUIET_LISTENS ? pause({ ...s, quiet: 0 }, `${STT_MESSAGES.no_speech} ${TAP_TO_TALK}`) : listen(s, 0, { quiet });
      }
      return {
        state: { ...s, phase: 'thinking', listenId: 0, partial: '', quiet: 0, lastHeard: text },
        effects: [{ type: 'send', text }],
      };
    }

    case 'listenFailed': {
      if (s.phase !== 'listening' || e.listenId !== s.listenId) return same(s);
      if (e.error === 'no_speech') {
        const quiet = s.quiet + 1;
        return quiet >= MAX_QUIET_LISTENS ? pause({ ...s, quiet: 0 }, `${STT_MESSAGES.no_speech} ${TAP_TO_TALK}`) : listen(s, 0, { quiet });
      }
      return pause({ ...s, quiet: 0 }, `${STT_MESSAGES[e.error]} ${TAP_TO_TALK}`);
    }

    case 'replyDone':
      if (s.phase === 'approval') return same({ ...s, after: { kind: 'reply', text: e.text } });
      if (s.phase !== 'thinking') return same(s);
      return speakReply(s, e.text);

    case 'replyFailed':
      if (s.phase === 'approval') return same({ ...s, after: { kind: 'failed', message: e.message } });
      if (s.phase !== 'thinking') return same(s);
      return pause(s, `${e.message} ${TAP_TO_TALK}`);

    case 'spoken':
      if (e.speakId !== s.speakId || s.speakId === 0) return same(s);
      // The approval read-out ended: keep waiting for a tap on the card. Never listen.
      if (s.phase === 'approval') return same({ ...s, speakId: 0 });
      if (s.phase !== 'speaking') return same(s);
      return listen(s, RELISTEN_DELAY_MS);

    case 'tap':
      switch (s.phase) {
        case 'speaking': {
          // Interrupt: stop TTS first, then listen.
          const next = listen(s, 0);
          return { state: next.state, effects: [{ type: 'stopSpeaking' }, ...next.effects] };
        }
        case 'listening': // done talking: finish now with what was heard
          return { state: s, effects: [{ type: 'finishListen' }] };
        case 'paused':
          return listen(s, 0, { quiet: 0 });
        default: // thinking, approval, checking, refused: a tap does nothing
          return same(s);
      }

    case 'approvalPending': {
      if (s.phase === 'checking' || s.phase === 'refused') return same(s);
      if (s.phase === 'approval' && s.approvalId === e.cardId) return same(s);
      const first = !s.announced.includes(e.cardId);
      const speakId = first ? s.speakId + 1 : 0;
      const keep: AfterApproval = s.phase === 'approval' ? s.after : null;
      return {
        state: {
          ...s,
          phase: 'approval',
          approvalId: e.cardId,
          announced: first ? [...s.announced, e.cardId] : s.announced,
          listenId: 0,
          speakId,
          partial: '',
          message: null,
          after: keep,
        },
        effects: [...silence(s), ...(first ? [{ type: 'speak', speakId, text: e.text } as Effect] : [])],
      };
    }

    case 'approvalCleared': {
      if (s.phase !== 'approval') return same(s);
      const stopRead: Effect[] = s.speakId !== 0 ? [{ type: 'stopSpeaking' }] : [];
      const base = { ...s, approvalId: null, speakId: 0 };
      let next: Out;
      if (s.after?.kind === 'reply') next = speakReply(base, s.after.text);
      else if (s.after?.kind === 'failed') next = pause(base, `${s.after.message} ${TAP_TO_TALK}`);
      else if (e.busy) next = same({ ...base, phase: 'thinking' });
      else next = listen(base, RELISTEN_DELAY_MS);
      return { state: next.state, effects: [...stopRead, ...next.effects] };
    }
  }
}

// ------------------------------------------------------------ chat-derived inputs

/** The minimum of a chat item the loop reads. */
export type TurnItem = { id: string; role: 'user' | 'assistant'; status: string; content: string };

/**
 * How the turn the loop is waiting on ended, from the chat's own state: once the
 * chat has been busy and is idle again, the newest assistant item is the reply.
 * `null` = still going (or queued offline and not started yet).
 */
export function turnOutcome(
  items: readonly TurnItem[],
  busy: boolean,
  sawBusy: boolean,
  sentLocalCount: number,
): { kind: 'reply'; text: string } | { kind: 'failed'; message: string } | null {
  // A send that failed before Hermes acknowledged it (the user bubble shows "tap to retry").
  const mine = items.slice(sentLocalCount).find((it) => it.role === 'user');
  if (mine && mine.status === 'error') return { kind: 'failed', message: 'The message didn’t send.' };
  if (busy || !sawBusy) return null;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.role === 'user') break;
    if (it.status === 'done' || it.status === 'stopped') return { kind: 'reply', text: it.content };
    return { kind: 'failed', message: 'Hermes couldn’t finish the reply.' };
  }
  return { kind: 'failed', message: 'Hermes didn’t reply.' };
}

/** What voice mode reads aloud for an approval: the card's own text (tool + preview). */
export function approvalSpeech(cardText: string): string {
  const body =
    cardText.replace(/\. Answer it in an app that supports approvals; unanswered means denied\.$/, '').trim() ||
    'Hermes wants to run a command.';
  const said = body.replace(/[.!?…]+$/, '');
  return `Approval needed. ${said}. Tap Approve once or Deny on the screen. I won’t take a spoken answer.`;
}

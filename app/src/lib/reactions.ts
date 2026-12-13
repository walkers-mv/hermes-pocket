/**
 * RX: reaction chips and reply-to-message (docs/plans/2026-12-07-reactions-and-reply.md).
 *
 * An ack is not an answer: `up`/`down` call react() only (no turn, no spinner);
 * `yes`/`no`/`too_long` send a real turn with fixed text, bound by `reply_to` to
 * the message they answer. Everything here is hidden unless the bridge's /health
 * advertises the capability (never gated on a version string).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { BridgeClient, SendExtras } from './api';
import type { ChatItem } from './chat';
import { serverMessageId } from './commands';
import type { Health, ReactionKind, ReactionMap, ReplyMap, ReplyTo } from './protocol';

export const CHIP_ORDER: readonly ReactionKind[] = ['up', 'down', 'yes', 'no', 'too_long'];

export const CHIP_LABELS: Record<ReactionKind, string> = {
  up: '👍',
  down: '👎',
  yes: 'Yes',
  no: 'No',
  too_long: 'Too long',
};

export const CHIP_A11Y: Record<ReactionKind, string> = {
  up: 'Thumbs up',
  down: 'Thumbs down',
  yes: 'Answer yes',
  no: 'Answer no',
  too_long: 'Too long, ask for a shorter answer',
};

/** The turn an answer chip sends. */
export const ANSWER_TEXT: Record<'yes' | 'no' | 'too_long', string> = {
  yes: 'Yes',
  no: 'No',
  too_long: 'Too long — be more concise',
};

export type AnswerKind = keyof typeof ANSWER_TEXT;
export const isAnswer = (k: ReactionKind): k is AnswerKind => k === 'yes' || k === 'no' || k === 'too_long';

export const reactionsOn = (health: Health | 'error' | null): boolean =>
  !!health && health !== 'error' && health.messageCaps?.reactions === true;
export const replyOn = (health: Health | 'error' | null): boolean =>
  !!health && health !== 'error' && health.messageCaps?.reply === true;

export const SNIPPET_MAX = 240;

/** Display-only quote text: whitespace collapsed, control chars gone, ≤ 240 chars with …. */
export function snippetOf(content: string, max = SNIPPET_MAX): string {
  const flat = content.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** The quote bar's state: what the next send replies to. */
export type Quote = { messageId: number; role: 'user' | 'assistant'; snippet: string };

/** A Quote for this item, or null when it has no Hermes id yet (can't be bound). */
export function quoteFor(item: ChatItem): Quote | null {
  const id = serverMessageId(item.id);
  return id === null ? null : { messageId: id, role: item.role, snippet: snippetOf(item.content) };
}

export const replyToOf = (q: Quote): ReplyTo => ({ messageId: q.messageId, snippet: q.snippet });

/** Chips show under a settled (done or stopped, never streaming) assistant reply with a Hermes id. */
export function chipsFor(item: ChatItem): boolean {
  return item.role === 'assistant' && (item.status === 'done' || item.status === 'stopped') && serverMessageId(item.id) !== null;
}

/**
 * Answer chips are recorded by the turn they sent, not by a reaction row: a sent
 * user message whose text is an answer's fixed text and that replies to X fills X's chip.
 */
export function answersFromReplies(items: ChatItem[], replies: ReplyMap): ReactionMap {
  const out: ReactionMap = {};
  for (const it of items) {
    if (it.role !== 'user') continue;
    const id = serverMessageId(it.id);
    if (id === null || replies[id] === undefined) continue;
    const text = it.content.trim();
    for (const k of ['yes', 'no', 'too_long'] as const) if (text === ANSWER_TEXT[k]) out[replies[id]] = k;
  }
  return out;
}

/** Optimistic next state for a silent chip: tapping the current one clears it. */
export function toggled(map: ReactionMap, messageId: number, kind: ReactionKind): ReactionMap {
  const next = { ...map };
  if (next[messageId] === kind) delete next[messageId];
  else next[messageId] = kind;
  return next;
}

type MetaClient = Pick<BridgeClient, 'react' | 'reactions' | 'replies'>;

/**
 * This chat's reactions and reply links. Refetched when `version` changes (the
 * screen bumps it when a run settles); `null` holds off while a run is in flight. A failed fetch leaves the last state; an
 * older bridge (404) simply shows nothing extra.
 */
export function useMessageMeta(
  client: MetaClient | null,
  sessionId: string,
  caps: { reactions: boolean; reply: boolean },
  version: unknown,
  onError?: (e: unknown) => void,
) {
  const [reactions, setReactions] = useState<ReactionMap>({});
  const [replies, setReplies] = useState<ReplyMap>({});
  const errRef = useRef(onError);
  useEffect(() => {
    errRef.current = onError;
  });

  useEffect(() => {
    if (!client || version === null) return; // null = hold (a run is in flight)
    let live = true;
    if (caps.reactions) {
      client.reactions(sessionId).then(
        (m) => live && setReactions(m),
        (e) => errRef.current?.(e),
      );
    }
    if (caps.reply || caps.reactions) {
      client.replies(sessionId).then(
        (m) => live && setReplies(m),
        (e) => errRef.current?.(e),
      );
    }
    return () => {
      live = false;
    };
  }, [client, sessionId, caps.reactions, caps.reply, version]);

  /** Silent ack: optimistic, then the bridge's answer; reverted on error. */
  const react = useCallback(
    async (messageId: number, kind: ReactionKind): Promise<boolean> => {
      if (!client) return false;
      let before: ReactionKind | undefined;
      setReactions((m) => {
        before = m[messageId];
        return toggled(m, messageId, kind);
      });
      try {
        const r = await client.react(sessionId, messageId, kind);
        setReactions((m) => {
          const next = { ...m };
          if (r.state === 'set') next[messageId] = r.reaction;
          else delete next[messageId];
          return next;
        });
        return true;
      } catch (e) {
        errRef.current?.(e);
        setReactions((m) => {
          const next = { ...m };
          if (before === undefined) delete next[messageId];
          else next[messageId] = before;
          return next;
        });
        return false;
      }
    },
    [client, sessionId],
  );

  return { reactions, replies, react };
}

/** A send that failed (or may not have gone): the binding the user made must not vanish silently. */
const failed = (it: ChatItem) => it.status === 'error' || it.status === 'uncertain';

/**
 * The quote bar. `sent(localId)` clears it when a quoted send is handed to the chat;
 * if that message then fails, the quote comes back (unless the user already picked
 * another). Once the message is sent, or replaced by history, the binding is done.
 */
export function useQuote(items: ChatItem[]) {
  const [quote, setQuote] = useState<Quote | null>(null);
  const quoteRef = useRef<Quote | null>(null);
  useEffect(() => {
    quoteRef.current = quote;
  }, [quote]);
  const pending = useRef<{ localId: string; quote: Quote } | null>(null);

  useEffect(() => {
    const p = pending.current;
    if (!p) return;
    const it = items.find((i) => i.id === p.localId);
    if (it && !failed(it) && it.status !== 'sent') return; // still queued or sending
    pending.current = null;
    if (it && failed(it)) setQuote((q) => q ?? p.quote);
  }, [items]);

  const sent = useCallback((localId: string) => {
    const q = quoteRef.current;
    if (q) pending.current = { localId, quote: q };
    setQuote(null);
  }, []);
  const cancel = useCallback(() => setQuote(null), []);

  return { quote, setQuote, sent, cancel };
}

/**
 * Answer chips (yes / no / too_long) waiting for the replies map: optimistic fill by
 * message id, dropped again if the answer's turn fails.
 */
export function usePendingAnswers(items: ChatItem[]) {
  const [answers, setAnswers] = useState<ReactionMap>({});
  const byLocal = useRef(new Map<string, number>());
  useEffect(() => {
    for (const [localId, messageId] of [...byLocal.current]) {
      const it = items.find((i) => i.id === localId);
      if (it && !failed(it)) continue;
      byLocal.current.delete(localId);
      if (it) {
        setAnswers((m) => {
          const next = { ...m };
          delete next[messageId];
          return next;
        });
      }
    }
  }, [items]);
  const add = useCallback((localId: string, messageId: number, kind: AnswerKind) => {
    byLocal.current.set(localId, messageId);
    setAnswers((m) => ({ ...m, [messageId]: kind }));
  }, []);
  return { answers, add };
}

/** The ↩ line of each mapped user bubble: the quoted message's text, or a stand-in when it isn't loaded. */
export function replyLines(items: ChatItem[], replies: ReplyMap): Record<string, string> {
  const byServerId = new Map<number, ChatItem>();
  for (const it of items) {
    const id = serverMessageId(it.id);
    if (id !== null) byServerId.set(id, it);
  }
  const out: Record<string, string> = {};
  for (const it of items) {
    if (it.role !== 'user') continue;
    const id = serverMessageId(it.id);
    if (id === null || replies[id] === undefined) continue;
    const target = byServerId.get(replies[id]);
    out[it.id] = target ? snippetOf(target.content, 80) || 'an earlier message' : 'an earlier message';
  }
  return out;
}

export type ChipDeps = {
  /** useChat().sendWith: the local id, or null if it can't send now. */
  sendWith: (text: string, extra: SendExtras) => string | null;
  /** useMessageMeta().react: optimistic, reverted on error; false when it failed. */
  react: (messageId: number, kind: ReactionKind) => Promise<boolean>;
  addPendingAnswer: (localId: string, messageId: number, kind: AnswerKind) => void;
  notice: (text: string) => void;
};

/**
 * A chip tap. An ack (up/down) is silent: react() only, no turn. An answer
 * (yes/no/too_long) is a real turn with fixed text bound by reply_to to this
 * reply, and never also a reaction row.
 */
export function onChip(item: ChatItem, kind: ReactionKind, deps: ChipDeps): void {
  const q = quoteFor(item);
  if (!q) return;
  if (isAnswer(kind)) {
    const localId = deps.sendWith(ANSWER_TEXT[kind], { replyTo: replyToOf(q) });
    if (!localId) deps.notice('Can’t answer while offline or while Hermes is replying.');
    else deps.addPendingAnswer(localId, q.messageId, kind);
    return;
  }
  void deps.react(q.messageId, kind).then((ok) => {
    if (!ok) deps.notice('Couldn’t save that reaction.');
  });
}

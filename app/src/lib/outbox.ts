import type { ReplyTo } from './protocol';

/**
 * Queued outgoing messages (N1). Pure list logic + a pluggable store so it is
 * testable; the app uses the sqlite-backed store from ./cache.
 */
export type OutboxEntry = {
  localId: string;
  sessionId: string;
  text: string;
  createdAt: number;
  attempts: number;
  /**
   * SEND (P1-A): sent as `turn_id` on every attempt, so a resend after a lost
   * acknowledgment attaches to the turn the bridge already started instead of
   * starting a second one. Entries saved by an older app get one on load.
   */
  turnId: string;
  /**
   * RX-FWD: the message this one replies to. A reply-to send made while a turn runs
   * (or behind other queued sends) waits here like any send, and carries its
   * `reply_to` when the flush sends it. Absent on plain sends and older entries.
   */
  replyTo?: ReplyTo;
};

let turnCounter = 0;
/** A fresh turn id: 8-64 of [A-Za-z0-9_-] (the bridge's TURN_ID_RE). Unique per user message. */
export function newTurnId(now = Date.now()): string {
  let rand = '';
  while (rand.length < 12) rand += Math.random().toString(36).slice(2);
  return `t_${now.toString(36)}_${(turnCounter++).toString(36)}_${rand.slice(0, 12)}`;
}

export interface OutboxStore {
  load(): OutboxEntry[];
  save(entries: OutboxEntry[]): void;
}

export const MAX_ATTEMPTS = 5;

export class Outbox {
  private entries: OutboxEntry[];
  constructor(private readonly store: OutboxStore) {
    const loaded = store.load();
    this.entries = loaded.map((e) => (e.turnId ? e : { ...e, turnId: newTurnId(e.createdAt) }));
    if (loaded.some((e) => !e.turnId)) store.save(this.entries);
  }

  /** `turnId`: keep the one an earlier attempt of this same message already sent. */
  enqueue(
    sessionId: string,
    text: string,
    localId: string,
    now = Date.now(),
    turnId = newTurnId(now),
    replyTo?: ReplyTo,
  ): OutboxEntry {
    const e: OutboxEntry = { localId, sessionId, text, createdAt: now, attempts: 0, turnId, ...(replyTo ? { replyTo } : {}) };
    this.entries = [...this.entries, e];
    this.store.save(this.entries);
    return e;
  }

  /** Queued entries for one session, oldest first. */
  forSession(sessionId: string): OutboxEntry[] {
    return this.entries.filter((e) => e.sessionId === sessionId).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Next entry to send for a session, skipping ones that have given up. */
  next(sessionId: string): OutboxEntry | null {
    return this.forSession(sessionId).find((e) => e.attempts < MAX_ATTEMPTS) ?? null;
  }

  /** True once an entry has used up its retries. */
  exhausted(localId: string): boolean {
    const e = this.entries.find((x) => x.localId === localId);
    return !!e && e.attempts >= MAX_ATTEMPTS;
  }

  /** The turn id of a queued entry, or null. */
  turnFor(localId: string): string | null {
    return this.entries.find((x) => x.localId === localId)?.turnId ?? null;
  }

  /** RX-FWD: the reply_to of a queued entry, or null. */
  replyToFor(localId: string): ReplyTo | null {
    return this.entries.find((x) => x.localId === localId)?.replyTo ?? null;
  }

  markAttempt(localId: string): void {
    this.entries = this.entries.map((e) => (e.localId === localId ? { ...e, attempts: e.attempts + 1 } : e));
    this.store.save(this.entries);
  }

  remove(localId: string): void {
    this.entries = this.entries.filter((e) => e.localId !== localId);
    this.store.save(this.entries);
  }

  dropSession(sessionId: string): void {
    this.entries = this.entries.filter((e) => e.sessionId !== sessionId);
    this.store.save(this.entries);
  }

  /** Drop everything, e.g. when the device is unpaired. */
  clear(): void {
    this.entries = [];
    this.store.save(this.entries);
  }

  get size(): number {
    return this.entries.length;
  }
}

export const memoryStore = (initial: OutboxEntry[] = []): OutboxStore => {
  let data = initial;
  return { load: () => data, save: (e) => (data = e) };
};

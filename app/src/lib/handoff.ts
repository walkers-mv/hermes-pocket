/**
 * C4 / F6: the "send this draft once on open" handoff from the home composer (and the
 * launcher) to the chat screen. The sender puts an opaque `handoff` id in the route
 * params next to `draft` and `send=1`; the chat consumes the id once. Only ids are
 * remembered (never message text), at most HANDOFF_MAX of them, and the set is cleared
 * on unpair (clearHandoffs). A param set without an id (an older sender) is keyed by
 * the session id: a home send always creates a fresh session.
 */
export const HANDOFF_MAX = 64;
const HANDOFF_RE = /^[A-Za-z0-9_-]{8,64}$/;

const seen: string[] = [];

/** A fresh opaque id for one handoff. Not a secret; only has to be unique per process. */
export function newHandoffId(): string {
  const r = () => Math.random().toString(36).slice(2, 10).padEnd(8, '0');
  return `h_${Date.now().toString(36)}_${r()}${r()}`;
}

/** The key one handoff is remembered by: its id when valid, else the session id. */
export function handoffKey(handoff: unknown, sessionId: string): string {
  return typeof handoff === 'string' && HANDOFF_RE.test(handoff) ? `h:${handoff}` : `s:${sessionId}`;
}

export function handoffSeen(key: string): boolean {
  return seen.includes(key);
}

/** Mark consumed. Returns false if it already was (send nothing). Oldest ids drop past HANDOFF_MAX. */
export function consumeHandoff(key: string): boolean {
  if (seen.includes(key)) return false;
  seen.push(key);
  if (seen.length > HANDOFF_MAX) seen.splice(0, seen.length - HANDOFF_MAX);
  return true;
}

/** Unpair / account teardown (and tests). */
export function clearHandoffs(): void {
  seen.length = 0;
}

/** Tests only. */
export const handoffCount = () => seen.length;

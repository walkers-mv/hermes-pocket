/**
 * Artifact action channel, app half (docs/design/artifact-actions-and-state.md §1).
 *
 * An artifact page asks for one of three verbs by navigating to
 * `hermes-action:<verb>#<base64url text>` (see navDecision / decodeActionPayload in
 * cards.ts). This module holds the pure rules the artifact screen applies, and the
 * one-shot handoff that carries a confirmed reply or a prefill back to the chat.
 *
 * reply and prefill need the originating chat: an artifact opened from a card gets
 * `?session=<id>`; one opened from the Library tab has none, so those two verbs are
 * disabled there with a visible hint (never silently dropped). copy always works.
 *
 * APP-05: the page is agent-written and its JS can navigate on a timer, with no
 * tap. So every verb asks first: reply ("Send…?"), prefill ("Put in the
 * composer…?") and copy ("Copy…?", so a page can't swap the clipboard behind the
 * user's back). The dialog shows the text in full.
 *
 * Never logs the text.
 */
import { decodeActionPayload, type ArtifactVerb } from './cards';

/** One-line hint shown (dimmed) when the artifact has no chat to answer into. */
export const NO_SESSION_HINT = 'Opened from Library: reply buttons are off here. Copy works.';

/** The `session` route param, cleaned: a non-empty string or null (never throws). */
export function sessionFromParam(raw: unknown): string | null {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

/** Whether a verb can run for an artifact opened with (or without) a session. */
export function verbAvailable(verb: ArtifactVerb, session: string | null): boolean {
  return verb === 'copy' || session !== null;
}

export type ArtifactActionPlan =
  /** Ask first ("Send to Hermes: …?"), then hand the text to the chat as the user's message. */
  | { kind: 'confirm_reply'; text: string; session: string }
  /** Ask first, then back to the chat with the text in the composer, not sent. */
  | { kind: 'confirm_prefill'; text: string; session: string }
  /** Ask first, then clipboard + toast; stays on the page. */
  | { kind: 'confirm_copy'; text: string }
  /** reply/prefill without a session: show the hint. */
  | { kind: 'disabled'; hint: string }
  /** Payload didn't decode (or was blank): do nothing. */
  | { kind: 'ignore' };

export function planArtifactAction(verb: ArtifactVerb, payload: string, session: string | null): ArtifactActionPlan {
  const text = decodeActionPayload(payload);
  if (text === null || text.trim() === '') return { kind: 'ignore' };
  if (verb === 'copy') return { kind: 'confirm_copy', text };
  if (session === null) return { kind: 'disabled', hint: NO_SESSION_HINT };
  switch (verb) {
    case 'reply':
      return { kind: 'confirm_reply', text, session };
    case 'prefill':
      return { kind: 'confirm_prefill', text, session };
  }
}

/** The confirm sheet's message. The text is agent-authored, so it is shown in full. */
export function replyConfirmMessage(text: string): string {
  return `Send to Hermes: “${text}”?`;
}

/** Confirm text for copy (APP-05): the page could otherwise overwrite the clipboard unasked. */
export function copyConfirmMessage(text: string): string {
  return `This page wants to copy to your clipboard:\n\n“${text}”`;
}

/** Confirm text for prefill (APP-05): nothing is sent; it goes into the chat's composer. */
export function prefillConfirmMessage(text: string): string {
  return `Put this in the chat’s message box (not sent)?\n\n“${text}”`;
}

/** Title, message and button for the confirm sheet of any planned verb that needs one. */
export function confirmSheet(plan: ArtifactActionPlan): { title: string; message: string; ok: string } | null {
  switch (plan.kind) {
    case 'confirm_reply':
      return { title: 'Reply from artifact', message: replyConfirmMessage(plan.text), ok: 'Send' };
    case 'confirm_prefill':
      return { title: 'Fill in a message', message: prefillConfirmMessage(plan.text), ok: 'Fill in' };
    case 'confirm_copy':
      return { title: 'Copy from artifact', message: copyConfirmMessage(plan.text), ok: 'Copy' };
    default:
      return null;
  }
}

// ---- Handoff to the chat screen -------------------------------------------------

export type ArtifactHandoff = { verb: 'reply' | 'prefill'; text: string };

/** A handoff not picked up within this window is dropped, so it can't fire later by surprise. */
export const HANDOFF_TTL_MS = 60_000;

const pending = new Map<string, ArtifactHandoff & { at: number }>();

/** Park a confirmed reply / a prefill for `session`; the chat takes it when it regains focus. */
export function putArtifactHandoff(session: string, h: ArtifactHandoff, now: number = Date.now()): void {
  pending.set(session, { ...h, at: now });
}

/** One-shot: returns and clears the pending handoff for `session`, if fresh. */
export function takeArtifactHandoff(session: string, now: number = Date.now()): ArtifactHandoff | null {
  const h = pending.get(session);
  if (!h) return null;
  pending.delete(session);
  if (now - h.at > HANDOFF_TTL_MS || now < h.at) return null;
  return { verb: h.verb, text: h.text };
}

/**
 * Slash commands (S3): what the composer palette shows and whether each command
 * can run. Pure: no React, no network. The bridge decides availability
 * (`/health` → `commands`, S2); the app never imitates a command the box can't do.
 */
import { ApiError } from './api';
import type { CommandName, CommandStatus, Health } from './protocol';

export type PaletteCommand = {
  name: CommandName;
  /** What the user types after "/". */
  label: string;
  hint: string;
};

/** Palette order (artboard 3). fork/branch are not typed commands: they live in the header menu and long-press. */
export const PALETTE_COMMANDS: PaletteCommand[] = [
  { name: 'new', label: 'new', hint: 'Start a new chat' },
  { name: 'retry', label: 'retry', hint: 'Replace the last reply with a fresh one' },
  { name: 'undo', label: 'undo', hint: 'Remove your last message and its reply' },
  { name: 'compress', label: 'compress', hint: 'Summarise older messages to free up context' },
  { name: 'model', label: 'model', hint: 'Choose the model for this chat' },
  { name: 'skills', label: 'skills', hint: 'What Hermes can do on this box' },
  { name: 'usage', label: 'usage', hint: 'Tokens and cost for this chat' },
  // STEER: Stop left the composer (sending while busy steers); cancelling is typed.
  { name: 'cancel', label: 'cancel', hint: 'Stop the running turn' },
];

export const NOT_CONNECTED = 'Not connected to the bridge';
export const OLD_BRIDGE = 'This bridge doesn’t support slash commands yet (needs the S2 update)';
/** STEER: a bridge without POST /sessions/{id}/steer; sending while busy queues instead. */
export const NO_STEER = 'This bridge can’t steer a running turn yet';


/**
 * Availability of one command, from the last /health result.
 * - no health / probe failed → unavailable, "not connected";
 * - a pre-S2 bridge (no `commands` map) → only /new (plain POST /sessions) and /cancel work;
 * - otherwise exactly what the bridge said, reason included.
 */
export function commandStatus(health: Health | 'error' | null, name: CommandName): CommandStatus {
  if (health === null || health === 'error') return { available: false, reason: NOT_CONNECTED };
  // STEER: /cancel is the bridge's M0 POST /sessions/{id}/cancel, on every bridge; only an
  // explicit "unavailable" from the bridge greys it out.
  const always = name === 'new' || name === 'cancel';
  if (!health.commands) return always ? { available: true, reason: null } : { available: false, reason: OLD_BRIDGE };
  const c = health.commands[name];
  if (!c) return always ? { available: true, reason: null } : { available: false, reason: name === 'steer' ? NO_STEER : OLD_BRIDGE };
  return c.available ? { available: true, reason: null } : { available: false, reason: c.reason ?? 'Not available on this box' };
}

/** Fork/branch are shown only when the bridge says they work (not greyed: hidden). */
export function showsAction(health: Health | 'error' | null, name: 'fork' | 'branch'): boolean {
  return commandStatus(health, name).available;
}

/**
 * The palette is open while the draft is a single "/word" being typed (no space
 * or newline yet). Returns the text after "/", lowercased, or null when closed.
 */
export function paletteQuery(draft: string): string | null {
  const m = /^\/([^\s]*)$/.exec(draft.trimStart());
  return m ? m[1].toLowerCase() : null;
}

export type SavedPrompt = { id: string; title: string; text: string };

export type PaletteEntry =
  | { kind: 'command'; command: PaletteCommand; status: CommandStatus }
  | { kind: 'prompt'; prompt: SavedPrompt }
  | { kind: 'manage-prompts' };

/**
 * What the palette lists for `query`: every command whose name starts with it
 * (unavailable ones included, so they can be shown greyed with their reason),
 * then saved prompts whose title contains it, then "Saved prompts…".
 */
export function paletteEntries(query: string, health: Health | 'error' | null, prompts: SavedPrompt[]): PaletteEntry[] {
  const q = query.toLowerCase();
  const out: PaletteEntry[] = [];
  for (const command of PALETTE_COMMANDS) {
    if (command.label.startsWith(q)) out.push({ kind: 'command', command, status: commandStatus(health, command.name) });
  }
  for (const prompt of prompts) {
    if (!q || prompt.title.toLowerCase().includes(q)) out.push({ kind: 'prompt', prompt });
  }
  if (!q || 'prompts'.startsWith(q) || 'saved'.startsWith(q)) out.push({ kind: 'manage-prompts' });
  return out;
}

/** If the draft is exactly "/<command>" (Send pressed on it), the command to run instead of sending text. */
export function exactCommand(draft: string): CommandName | null {
  const q = paletteQuery(draft);
  if (q === null) return null;
  return PALETTE_COMMANDS.find((c) => c.label === q)?.name ?? null;
}

/**
 * `409 session_rotated {session_id}`: /compress moved this chat to a new session
 * and the bridge refuses writes to the old id. Returns the id to switch to.
 */
export function rotatedTo(e: unknown): string | null {
  if (!(e instanceof ApiError) || e.status !== 409 || e.serverCode !== 'session_rotated') return null;
  return e.info.sessionId ?? null;
}

/** A user-facing line for a command error. Never includes message text. */
export function commandErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    switch (e.serverCode) {
      case 'stream_active':
        return 'Hermes is still replying (or another command is running). Try again when it’s done.';
      case 'nothing_to_undo':
        return 'There’s nothing to undo yet.';
      case 'nothing_to_retry':
        return 'There’s no message to retry yet.';
      case 'command_unavailable':
        return e.message || 'This command isn’t available on this box.';
      case 'unknown_model':
        return 'That model isn’t offered by this box any more. Reopen /model.';
      case 'session_rotated':
        return 'This chat moved to a new session after compression.';
    }
    if (e.code === 'network') return 'Can’t reach the bridge. Try again when connected.';
    return e.message;
  }
  return e instanceof Error ? e.message : 'Something went wrong';
}

/** The numeric Hermes row id of a history message, or null for local (unsent / streaming) items. */
export function serverMessageId(id: string): number | null {
  return /^[1-9]\d*$/.test(id) ? Number(id) : null;
}

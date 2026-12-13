/**
 * S4 per-message tool toggles (D7: a request may only NARROW the platform
 * toolsets, never widen them).
 *
 * - Shown only when /health commands.tool_toggles.available is true.
 * - Choices are the ENABLED toolsets from GET /toolsets ({data:[{name,label,description,enabled}]}).
 * - Default all on. The send body carries `toolsets: [names]` only when the user
 *   narrowed the set; otherwise the field is omitted.
 * - The narrowing resets after each send (no sticky surprises).
 * - At least one toolset stays on (an empty set is a 400 on the box).
 */
import type { BridgeClient } from './api';
import { commandStatus } from './commands';
import type { Health } from './protocol';

export type Toolset = { name: string; label: string; description: string | null };

export function parseToolsets(raw: unknown): Toolset[] {
  const data = raw && typeof raw === 'object' ? (raw as { data?: unknown }).data : null;
  if (!Array.isArray(data)) return [];
  const out: Toolset[] = [];
  const seen = new Set<string>();
  for (const t of data) {
    if (!t || typeof t !== 'object') continue;
    const o = t as Record<string, unknown>;
    if (typeof o.name !== 'string' || !o.name || o.enabled !== true || seen.has(o.name)) continue;
    seen.add(o.name);
    out.push({
      name: o.name,
      label: typeof o.label === 'string' && o.label ? o.label : o.name,
      description: typeof o.description === 'string' && o.description ? o.description : null,
    });
  }
  return out;
}

export async function fetchToolsets(client: Pick<BridgeClient, 'request'>): Promise<Toolset[]> {
  return parseToolsets(await client.request('/toolsets'));
}

export function toolTogglesVisible(health: Health | 'error' | null): boolean {
  return commandStatus(health, 'tool_toggles').available;
}

/** `off`: names the user switched off for the next message. Empty = all on (not narrowed). */
export type ToggleState = { off: string[] };
export const allOn: ToggleState = { off: [] };

export function isOn(s: ToggleState, name: string): boolean {
  return !s.off.includes(name);
}

/** Flip one toolset. Refuses to switch off the last one that is on. */
export function toggle(s: ToggleState, all: Toolset[], name: string): ToggleState {
  if (!all.some((t) => t.name === name)) return s;
  if (!isOn(s, name)) return { off: s.off.filter((n) => n !== name) };
  const onCount = all.filter((t) => isOn(s, t.name)).length;
  if (onCount <= 1) return s;
  return { off: [...s.off, name] };
}

export function narrowed(s: ToggleState, all: Toolset[]): boolean {
  return all.some((t) => !isOn(s, t.name));
}

/**
 * The `toolsets` field for the send body: the names still on, only when the set
 * was narrowed; undefined (omit the field) otherwise, or when the control is hidden.
 */
export function toolsetsForSend(s: ToggleState, all: Toolset[], visible: boolean): string[] | undefined {
  if (!visible || !narrowed(s, all)) return undefined;
  const on = all.filter((t) => isOn(s, t.name)).map((t) => t.name);
  return on.length ? on : undefined;
}

/** "Tools: 3 of 5" for the composer row; null while all are on. */
export function toggleSummary(s: ToggleState, all: Toolset[]): string | null {
  if (!narrowed(s, all)) return null;
  const on = all.filter((t) => isOn(s, t.name)).length;
  return `Tools: ${on} of ${all.length}`;
}

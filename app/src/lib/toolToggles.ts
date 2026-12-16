/**
 * S4 per-message tool toggles (D7: a request may only NARROW the platform
 * toolsets, never widen them).
 *
 * - Shown only when /health commands.tool_toggles.available is true.
 * - Choices are the ENABLED toolsets from GET /toolsets ({data:[{name,label,description,enabled}]}).
 * - Default all on. The send body carries `toolsets: [names]` only when the user
 *   narrowed the set; otherwise the field is omitted.
 * - RD (redesign A2, decision D4): the narrowing is sticky PER CHAT on this phone
 *   (stored by session id in the app's cache database, never on the box) and is
 *   still sent on every turn exactly as toolsetsForSend says. The control lives in
 *   the chat header's tools chip, not in the composer.
 * - At least one toolset stays on (an empty set is a 400 on the box).
 */
import type * as SQLite from 'expo-sqlite';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
/**
 * `off`: the deny-list (ordinary narrowing; a toolset the box adds later is allowed).
 * `unmatchedOn` (N1): an allowlist (C4) that named no toolset the box offered. While set,
 * the chat is an unresolved conflict whatever the inventory does; only the user's
 * explicit pick (flip) or "Use all tools" (reset) clears it.
 */
export type ToggleState = { off: string[]; unmatchedOn?: string[] };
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

/**
 * F4: the three states of a chat's tool scope.
 * - 'all': nothing restricted; sends omit `toolsets`.
 * - 'narrowed': a restriction resolved against the box's list; sent with every new turn.
 * - 'unresolved': a restriction is stored (or C4 asked for one) but the list or the
 *   capability isn't known yet (still loading, offline, failed, or the box lost
 *   tool_toggles), or (R3) it can't be represented against the box's current list. No new turn may go out in this state: it would run unrestricted.
 *   The user can wait, or reset to all tools explicitly.
 */
export type ToolScopeStatus = 'all' | 'narrowed' | 'unresolved';

export function toolScopeStatus(stored: ToggleState, enabled: Toolset[], visible: boolean, awaitingInitial = false): ToolScopeStatus {
  if (awaitingInitial) return 'unresolved';
  if (stored.unmatchedOn?.length) return 'unresolved'; // N1: survives any inventory
  if (stored.off.length === 0) return 'all';
  if (!visible || enabled.length === 0) return 'unresolved';
  if (toolScopeConflict(stored, enabled)) return 'unresolved';
  return narrowed(liveOff(stored, enabled), enabled) ? 'narrowed' : 'all';
}

/** Header chip text: "all tools" until narrowed, then "<n> tools" (n = on). Null hides the chip (no list yet). */
export function toolsChipLabel(s: ToggleState, all: Toolset[], visible: boolean): string | null {
  if (all.length === 0) return null;
  if (!visible || !narrowed(s, all)) return 'all tools';
  const on = all.filter((t) => isOn(s, t.name)).length;
  return `${on} tool${on === 1 ? '' : 's'}`;
}

/**
 * Only the names that still exist; drops a stale name the box no longer offers.
 * R3: it never turns a restriction into "all on". If what's left would switch every
 * known toolset off, that is a conflict (toolScopeConflict) the user resolves.
 */
export function liveOff(s: ToggleState, all: Toolset[]): ToggleState {
  const names = new Set(all.map((t) => t.name));
  const off = s.off.filter((n) => names.has(n));
  return off.length === s.off.length ? s : { off };
}

/**
 * R3: a stored restriction that can't be represented against this inventory: it would
 * switch off every toolset the box offers now (say the only tool left on was removed).
 * Kept as stored, and the chat stays unresolved until the user picks tools or resets.
 */
export function toolScopeConflict(stored: ToggleState, all: Toolset[]): boolean {
  if (all.length === 0) return false;
  if (stored.unmatchedOn?.length) return true;
  if (stored.off.length === 0) return false;
  const off = new Set(liveOff(stored, all).off);
  return all.every((t) => off.has(t.name));
}

/**
 * C4: the home composer's `toolsets` param names the toolsets that are ON. Turned
 * into this chat's sticky state once the list is known; null when it names nothing
 * known (R3: the hook then stores "all off", a conflict the user resolves, never all on).
 */
export function stateFromOn(on: string[], all: Toolset[]): ToggleState | null {
  const keep = new Set(on);
  if (!all.some((t) => keep.has(t.name))) return null;
  return { off: all.filter((t) => !keep.has(t.name)).map((t) => t.name) };
}

/** C4 `toolsets` param: comma-separated names; empty/garbage → null. */
export function parseToolsetsParam(raw: unknown): string[] | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const names = raw
    .split(',')
    .map((n) => n.trim())
    .filter((n) => /^[A-Za-z0-9_.:-]{1,64}$/.test(n));
  return names.length ? [...new Set(names)] : null;
}

// ------------------------------------------------------------ per-chat store

/**
 * The stored value under `tools-off:v1:<id>`. A plain deny-list stays a JSON array (as
 * before); N1's unmatched allowlist is the versioned object. Toolset names only.
 */
export type StoredToggles = string[] | { v: 2; off: string[]; unmatchedOn: string[] };

/** Where a chat's narrowing lives. Tests inject a fake with setToggleStore. */
export type ToggleStore = { load(sessionId: string): StoredToggles | null; save(sessionId: string, value: StoredToggles): void };

const names = (v: unknown): string[] | null => (Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string') : null);

/** Stored value → state; anything unreadable → null (no restriction stored). */
export function decodeToggles(v: unknown): ToggleState | null {
  const list = names(v);
  if (list) return { off: list };
  if (v && typeof v === 'object' && (v as { v?: unknown }).v === 2) {
    const o = v as { off?: unknown; unmatchedOn?: unknown };
    const unmatchedOn = names(o.unmatchedOn) ?? [];
    return unmatchedOn.length ? { off: names(o.off) ?? [], unmatchedOn } : { off: names(o.off) ?? [] };
  }
  return null;
}

export function encodeToggles(s: ToggleState): StoredToggles {
  return s.unmatchedOn?.length ? { v: 2, off: s.off, unmatchedOn: s.unmatchedOn } : s.off;
}

const isEmpty = (v: StoredToggles) => (Array.isArray(v) ? v.length === 0 : v.off.length === 0 && v.unmatchedOn.length === 0);

const memory = new Map<string, StoredToggles>();
const KEY = (id: string) => `tools-off:v1:${id}`;
let db: SQLite.SQLiteDatabase | null = null;

/**
 * The app cache's kv table (same database and table as lib/cache.ts, so an unpair's
 * cache.clear() wipes it too). Holds toolset names only, never message text.
 */
function kv(): SQLite.SQLiteDatabase | null {
  try {
    if (!db) {
      // Required lazily: screens and tests that never toggle don't load the native module.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { openDatabaseSync } = require('expo-sqlite') as typeof SQLite;
      db = openDatabaseSync('hermes-cache.db');
      db?.execSync('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL);');
    }
    return db ?? null;
  } catch {
    return null;
  }
}

const sqliteStore: ToggleStore = {
  load(sessionId) {
    if (memory.has(sessionId)) return memory.get(sessionId) ?? null;
    try {
      const row = kv()?.getFirstSync<{ v: string }>('SELECT v FROM kv WHERE k = ?', [KEY(sessionId)]);
      const v: unknown = row ? JSON.parse(row.v) : null;
      const state = decodeToggles(v);
      const value = state ? encodeToggles(state) : null;
      if (value) memory.set(sessionId, value);
      return value;
    } catch {
      return null;
    }
  },
  save(sessionId, value) {
    memory.set(sessionId, value);
    try {
      const d = kv();
      if (!d) return;
      if (isEmpty(value)) d.runSync('DELETE FROM kv WHERE k = ?', [KEY(sessionId)]);
      else d.runSync('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', [KEY(sessionId), JSON.stringify(value)]);
    } catch {
      // best-effort, like the rest of the cache
    }
  },
};

/** Drop a chat's stored narrowing (the chat was deleted). Best-effort. */
export function forgetToolToggles(sessionId: string): void {
  memory.delete(sessionId);
  try {
    kv()?.runSync('DELETE FROM kv WHERE k = ?', [KEY(sessionId)]);
  } catch {
    // best-effort
  }
}

let store: ToggleStore = sqliteStore;
/** Tests: swap the store (returns the previous one). */
export function setToggleStore(s: ToggleStore | null): ToggleStore {
  const prev = store;
  store = s ?? sqliteStore;
  return prev;
}
/** Forget the in-memory copies (unpair, via cache.clear(); tests). */
export function resetToggleMemory(): void {
  memory.clear();
}

/**
 * A chat's sticky tool narrowing. `all` = the box's toolsets (GET /toolsets; only
 * the enabled ones can be toggled). `initialOn` = C4's `toolsets` param, applied
 * once when the list arrives (and stored). Returns what the header chip, the tools
 * sheet and the send path need.
 */
export function useToolToggles(
  sessionId: string,
  all: { name: string; label: string; description: string | null; enabled?: boolean }[] | null,
  visible: boolean,
  initialOn: string[] | null = null,
) {
  const enabled: Toolset[] = useMemo(
    () => (all ?? []).filter((t) => t.enabled !== false).map((t) => ({ name: t.name, label: t.label, description: t.description })),
    [all],
  );
  const [raw, setRaw] = useState<ToggleState>(() => decodeToggles(store.load(sessionId)) ?? allOn);
  const loadedFor = useRef(sessionId);
  useEffect(() => {
    if (loadedFor.current === sessionId) return;
    loadedFor.current = sessionId;
    setRaw(decodeToggles(store.load(sessionId)) ?? allOn);
  }, [sessionId]);

  // C4's `toolsets` (names that are ON) waits for the list; until then the chat is unresolved.
  const [awaitingOn, setAwaitingOn] = useState<string[] | null>(() => (initialOn && initialOn.length ? initialOn : null));
  useEffect(() => {
    if (!awaitingOn || enabled.length === 0) return;
    // N1: an allowlist naming nothing known is stored AS an allowlist (a conflict that
    // outlives inventory changes and remounts), not as today's names switched off.
    const next: ToggleState = stateFromOn(awaitingOn, enabled) ?? { off: [], unmatchedOn: awaitingOn };
    // Resolving C4's request against the list just fetched, and storing it: a one-time sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAwaitingOn(null);
    store.save(sessionId, encodeToggles(next));
    setRaw(next);
  }, [awaitingOn, enabled, sessionId]);

  // What the switches show. N1 conflict: every current toolset off, so the user picks.
  const toggles = useMemo(
    () => (raw.unmatchedOn?.length ? { off: enabled.map((t) => t.name) } : enabled.length ? liveOff(raw, enabled) : raw),
    [raw, enabled],
  );
  const status = toolScopeStatus(raw, enabled, visible, awaitingOn !== null);
  const conflict = status === 'unresolved' && awaitingOn === null && visible && toolScopeConflict(raw, enabled);
  // Stable identity: screens pass send callbacks built on it to memoized cells.
  const narrowTo = useMemo(
    () => (status === 'narrowed' ? toolsetsForSend(toggles, enabled, visible) : undefined),
    [status, toggles, enabled, visible],
  );
  const set = useCallback(
    (next: ToggleState) => {
      store.save(sessionId, encodeToggles(next));
      setAwaitingOn(null);
      setRaw(next);
    },
    [sessionId],
  );
  const flip = useCallback((name: string) => set(toggle(toggles, enabled, name)), [set, toggles, enabled]);
  const reset = useCallback(() => set(allOn), [set]);
  return {
    toolsets: enabled,
    toggles,
    flip,
    reset,
    /** F4: 'all' | 'narrowed' | 'unresolved' (a restriction exists but can't be honoured yet). */
    status,
    /** The per-turn `toolsets` send field (undefined = omit). Only meaningful when status is not 'unresolved'. */
    narrowTo,
    /** R3: unresolved because the stored choice leaves no current tool on (not loading). */
    conflict,
    chipLabel: conflict ? 'pick tools' : status === 'unresolved' ? 'tools …' : toolsChipLabel(toggles, enabled, visible),
  };
}

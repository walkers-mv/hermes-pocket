/**
 * Appearance preference (You → Appearance): follow the phone, or always light / always dark.
 * Kept on the device in hermes-prefs.db (like the start screen), so it survives unpairing.
 * Also handed to React Native's Appearance, so native dialogs and the keyboard match.
 */
import type * as SQLite from 'expo-sqlite';
import { useCallback, useSyncExternalStore } from 'react';
import { Appearance } from 'react-native';

export type AppearancePref = 'system' | 'light' | 'dark';
export const DEFAULT_APPEARANCE: AppearancePref = 'system';
const PREF_KEY = 'appearance:v1';

export function parseAppearance(raw: unknown): AppearancePref {
  return raw === 'light' || raw === 'dark' ? raw : 'system';
}

let db: SQLite.SQLiteDatabase | null = null;
function conn(): SQLite.SQLiteDatabase {
  if (!db) {
    // Required lazily: useTheme() is everywhere, and tests that never set a preference
    // shouldn't load the native module.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { openDatabaseSync } = require('expo-sqlite') as typeof SQLite;
    db = openDatabaseSync('hermes-prefs.db');
    db.execSync('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL);');
  }
  return db;
}

let cached: AppearancePref | null = null;
const listeners = new Set<() => void>();

function load(): AppearancePref {
  try {
    const row = conn().getFirstSync<{ v: string }>('SELECT v FROM kv WHERE k = ?', [PREF_KEY]);
    return row ? parseAppearance(row.v) : DEFAULT_APPEARANCE;
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

function applyNative(pref: AppearancePref): void {
  try {
    Appearance.setColorScheme?.(pref === 'system' ? 'unspecified' : pref);
  } catch {
    // older runtimes: the app's own theme still follows the preference
  }
}

export function getAppearance(): AppearancePref {
  if (cached === null) {
    cached = load();
    if (cached !== 'system') applyNative(cached);
  }
  return cached;
}

export function setAppearance(next: AppearancePref): void {
  const value = parseAppearance(next);
  try {
    conn().runSync('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', [PREF_KEY, value]);
  } catch {
    // best-effort
  }
  if (cached === value) return;
  cached = value;
  applyNative(value);
  for (const fn of listeners) fn();
}

export function subscribeAppearance(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useAppearance(): [AppearancePref, (next: AppearancePref) => void] {
  const value = useSyncExternalStore(subscribeAppearance, getAppearance, () => DEFAULT_APPEARANCE);
  const update = useCallback((next: AppearancePref) => setAppearance(next), []);
  return [value, update];
}

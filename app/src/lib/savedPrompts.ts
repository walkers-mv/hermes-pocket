/**
 * Saved prompts for the slash palette: local to this phone, never sent to the
 * bridge until the user picks one (then it's just composer text).
 * Kept in their own SQLite file so unpairing (which wipes the chat cache) keeps them.
 */
import * as SQLite from 'expo-sqlite';
import { useCallback, useSyncExternalStore } from 'react';
import type { SavedPrompt } from './commands';

export const MAX_PROMPTS = 50;
export const MAX_PROMPT_CHARS = 4000;

let counter = 0;
const newId = () => `p_${Date.now().toString(36)}_${(counter++).toString(36)}`;

/** Title = the first line, trimmed and shortened. */
export function promptTitle(text: string): string {
  const first = text.trim().split('\n')[0].trim();
  return first.length > 48 ? `${first.slice(0, 47)}…` : first;
}

/** Newest first; an exact duplicate moves to the top instead of being added twice. */
export function addPrompt(list: SavedPrompt[], raw: string, id: string = newId()): SavedPrompt[] {
  const text = raw.trim().slice(0, MAX_PROMPT_CHARS);
  if (!text) return list;
  const rest = list.filter((p) => p.text !== text);
  return [{ id, title: promptTitle(text), text }, ...rest].slice(0, MAX_PROMPTS);
}

export function removePrompt(list: SavedPrompt[], id: string): SavedPrompt[] {
  return list.filter((p) => p.id !== id);
}

export function parsePrompts(raw: unknown): SavedPrompt[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedPrompt[] = [];
  for (const p of raw) {
    if (p && typeof p === 'object' && typeof p.id === 'string' && typeof p.text === 'string' && p.text.trim()) {
      out.push({ id: p.id, title: typeof p.title === 'string' && p.title ? p.title : promptTitle(p.text), text: p.text });
    }
  }
  return out.slice(0, MAX_PROMPTS);
}

let db: SQLite.SQLiteDatabase | null = null;
function conn(): SQLite.SQLiteDatabase {
  if (!db) {
    db = SQLite.openDatabaseSync('hermes-prompts.db');
    db.execSync('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL);');
  }
  return db;
}

const KEY = 'saved-prompts:v1';

function load(): SavedPrompt[] {
  try {
    const row = conn().getFirstSync<{ v: string }>('SELECT v FROM kv WHERE k = ?', [KEY]);
    return row ? parsePrompts(JSON.parse(row.v)) : [];
  } catch {
    return [];
  }
}

function save(list: SavedPrompt[]): void {
  try {
    conn().runSync('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', [KEY, JSON.stringify(list)]);
  } catch {
    // best-effort
  }
}

/**
 * One list per app run, shared by every screen that uses it (the Chats tab stays
 * mounted under a pushed chat, so a prompt saved or removed in /prompts must show
 * on the home chips at once).
 */
let current: SavedPrompt[] | null = null;
const listeners = new Set<() => void>();
const read = (): SavedPrompt[] => (current ??= load());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

function update(next: (l: SavedPrompt[]) => SavedPrompt[]): void {
  const n = next(read());
  current = n;
  save(n);
  for (const l of listeners) l();
}

/** Tests: forget the in-memory list so the next read goes to storage again. */
export function resetSavedPromptsForTests(): void {
  current = null;
}

export function useSavedPrompts() {
  const prompts = useSyncExternalStore(subscribe, read);
  const add = useCallback((text: string) => update((l) => addPrompt(l, text)), []);
  const remove = useCallback((id: string) => update((l) => removePrompt(l, id)), []);
  return { prompts, add, remove };
}

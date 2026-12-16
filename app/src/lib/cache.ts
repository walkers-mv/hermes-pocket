/**
 * Read-through cache for cold start and offline reading. The bridge is the
 * source of truth: screens overwrite cached values whenever a fetch succeeds,
 * and nothing is ever written back to the bridge from here.
 * Tokens are never stored here (see ./auth).
 */
import * as SQLite from 'expo-sqlite';
import type { Library } from './artifacts';
import type { LibraryItem, LibraryTab } from './library';
import type { Message, Session } from './protocol';
import { forgetToolToggles, resetToggleMemory } from './toolToggles';
import type { OutboxEntry, OutboxStore } from './outbox';

let db: SQLite.SQLiteDatabase | null = null;
/**
 * Set by an unpair. A fetch that was in flight when the user unpaired must not
 * write message text back into a cache we just wiped; writes are dropped until
 * the next successful pairing unseals it.
 */
let sealed = false;

function conn(): SQLite.SQLiteDatabase {
  if (!db) {
    db = SQLite.openDatabaseSync('hermes-cache.db');
    db.execSync('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL);');
  }
  return db;
}

function get<T>(k: string): T | null {
  try {
    const row = conn().getFirstSync<{ v: string }>('SELECT v FROM kv WHERE k = ?', [k]);
    return row ? (JSON.parse(row.v) as T) : null;
  } catch {
    return null;
  }
}

function put(k: string, v: unknown): void {
  if (sealed) return;
  try {
    conn().runSync('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', [k, JSON.stringify(v)]);
  } catch {
    // Cache is best-effort.
  }
}

function del(k: string): void {
  try {
    conn().runSync('DELETE FROM kv WHERE k = ?', [k]);
  } catch {
    // best-effort
  }
}

export const cache = {
  sessions: () => get<Session[]>('sessions') ?? [],
  setSessions: (s: Session[]) => put('sessions', s),
  messages: (id: string) => get<Message[]>(`messages:${id}`) ?? [],
  setMessages: (id: string, m: Message[]) => put(`messages:${id}`, m),
  /** A2: the last assembled artifact library (metadata only: names, sizes, chat titles). */
  artifactLibrary: () => get<Library>('artifact-library:v1'),
  setArtifactLibrary: (lib: Library) => put('artifact-library:v1', lib),
  /** W3b: first page of each Library tab (metadata only; signed thumb links expire and fall back to a glyph). */
  libraryTab: (tab: LibraryTab) => get<LibraryItem[]>(`library:${tab}:v1`),
  setLibraryTab: (tab: LibraryTab, items: LibraryItem[]) => put(`library:${tab}:v1`, items),
  /** W3-A: approval-rule suggestions dismissed on this phone (pattern keys; per box, so unpair wipes them). */
  dismissedSuggestions: () => get<string[]>('rules-dismissed:v1') ?? [],
  setDismissedSuggestions: (keys: string[]) => put('rules-dismissed:v1', keys),
  /** Notes & wiki (W1-A): offline read copies of roots, trees and opened pages (lib/wikiCache.ts). Unpair wipes them with the rest. */
  wiki: <T>(k: string) => get<T>(`wiki:${k}`),
  setWiki: (k: string, v: unknown) => put(`wiki:${k}`, v),
  forgetWiki: (k: string) => del(`wiki:${k}`),
  forgetSession: (id: string) => {
    del(`messages:${id}`);
    // lib/toolToggles.ts keeps this chat's narrowing in SQLite AND a memory copy: drop both (N3).
    forgetToolToggles(id);
    put(
      'sessions',
      (get<Session[]>('sessions') ?? []).filter((s) => s.id !== id),
    );
  },
  /** Wipe everything and refuse writes until unseal(): used by unpair. */
  clear: () => {
    sealed = true;
    resetToggleMemory(); // N3: tool narrowings' memory copies go with the account
    try {
      conn().execSync('DELETE FROM kv;');
    } catch {
      // best-effort
    }
  },
  /** Re-enable writes after a successful pairing. */
  unseal: () => {
    sealed = false;
  },
};

export const sqliteOutboxStore: OutboxStore = {
  load: () => get<OutboxEntry[]>('outbox') ?? [],
  save: (e: OutboxEntry[]) => put('outbox', e),
};

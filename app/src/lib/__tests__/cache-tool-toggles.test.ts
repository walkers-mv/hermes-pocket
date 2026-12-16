/**
 * N3: a chat's tool narrowing lives in SQLite AND a memory copy (lib/toolToggles.ts).
 * Deleting a chat (cache.forgetSession, every caller) and unpairing (cache.clear) must drop both,
 * or a later load returns the stale memory copy.
 */
const mockRows = new Map<string, string>();
const mockDb = {
  execSync: (sql: string) => {
    if (/DELETE FROM kv;/.test(sql)) mockRows.clear();
  },
  getFirstSync: (_sql: string, [k]: string[]) => (mockRows.has(k) ? { v: mockRows.get(k)! } : null),
  runSync: (sql: string, args: string[]) => {
    if (sql.startsWith('DELETE')) mockRows.delete(args[0]);
    else mockRows.set(args[0], args[1]);
  },
};
jest.mock('expo-sqlite', () => ({ openDatabaseSync: () => mockDb }));

import { cache } from '../cache';
import { resetToggleMemory, setToggleStore } from '../toolToggles';

// The default store is the SQLite one; setToggleStore hands it back.
const store = setToggleStore(null);
const conflict = { v: 2 as const, off: [], unmatchedOn: ['X'] };

beforeEach(() => {
  mockRows.clear();
  resetToggleMemory();
  cache.unseal();
});

it('cache.forgetSession drops the memory copy too (chat deleted from the list)', () => {
  store.save('s1', conflict);
  expect(store.load('s1')).toEqual(conflict);
  cache.forgetSession('s1');
  expect(mockRows.has('tools-off:v1:s1')).toBe(false);
  expect(store.load('s1')).toBeNull();
});

it('cache.clear (unpair) drops every memory copy', () => {
  store.save('s1', conflict);
  store.save('s2', ['web']);
  cache.clear();
  expect(store.load('s1')).toBeNull();
  expect(store.load('s2')).toBeNull();
});

it('another chat keeps its narrowing when one chat is forgotten', () => {
  store.save('s1', conflict);
  store.save('s2', ['web']);
  cache.forgetSession('s1');
  expect(store.load('s2')).toEqual(['web']);
});

import {
  artifactsFromMessages,
  collectArtifacts,
  formatBytes,
  kindLabel,
  loadLibrary,
  mapLimit,
  mergeArtifacts,
  type Library,
} from '../artifacts';
import { parseMessageList, parseSessionList, type Message, type Session } from '../protocol';

/** Raw payloads in the bridge's wire shape (Hermes passthrough + `artifacts` envelope). */
const art = (id: string, modified_at: number, extra: object = {}) => ({ id, name: id, kind: 'file', size: 2048, modified_at, ...extra });
const SESSIONS = {
  object: 'list',
  data: [
    { id: 's_multi', title: 'Energy report', last_active: 300 },
    { id: 's_dupe', title: 'Follow-up', last_active: 200 },
    { id: 's_none', title: 'Just chatting', last_active: 150 },
    { id: 's_broken', title: 'Flaky', last_active: 100 },
  ],
  has_more: false,
};
const MESSAGES: Record<string, unknown> = {
  s_multi: {
    object: 'list',
    data: [
      { id: 1, role: 'user', content: 'make two pages', timestamp: 290 },
      { id: 2, role: 'assistant', content: 'here', timestamp: 295, artifacts: [art('energy.html', 296), art('solar', 297, { kind: 'dir', size: 9000 })] },
    ],
  },
  s_dupe: {
    object: 'list',
    data: [
      // Same artifact linked twice in one chat, plus an older copy of energy.html.
      { id: 1, role: 'assistant', content: 'v1', timestamp: 180, artifacts: [art('energy.html', 181)] },
      { id: 2, role: 'assistant', content: 'again', timestamp: 190, artifacts: [art('energy.html', 181), art('notes.md', 191)] },
    ],
  },
  s_none: { object: 'list', data: [{ id: 1, role: 'assistant', content: 'no files here', timestamp: 140 }] },
};

function fakeClient() {
  const calls: string[] = [];
  return {
    calls,
    listSessions: async (limit = 50) => {
      calls.push(`list:${limit}`);
      return parseSessionList(SESSIONS);
    },
    messages: async (id: string): Promise<Message[]> => {
      calls.push(`messages:${id}`);
      if (id === 's_broken') throw new Error('Bridge error 502');
      return parseMessageList(MESSAGES[id]);
    },
  };
}

describe('artifact collector', () => {
  it('collects multiple artifacts, dedupes by id, sorts newest first, and survives an erroring session', async () => {
    const client = fakeClient();
    const lib = await loadLibrary(client, { now: () => 1_000 });
    expect(lib.artifacts.map((a) => a.id)).toEqual(['solar', 'energy.html', 'notes.md']);
    // energy.html is in two chats: the newer file time (296, s_multi) wins.
    expect(lib.artifacts[1]).toMatchObject({ sessionId: 's_multi', sessionTitle: 'Energy report', modifiedAt: 296, size: 2048 });
    expect(lib.artifacts[0]).toMatchObject({ kind: 'dir', size: 9000 });
    expect(lib.failed).toEqual([{ id: 's_broken', title: 'Flaky' }]);
    expect(lib.scanned).toBe(4);
    expect(lib.updatedAt).toBe(1_000);
    expect(client.calls[0]).toBe('list:20');
  });

  it('a session with no artifacts contributes nothing; all-empty gives an empty library, not an error', () => {
    const none = parseMessageList(MESSAGES.s_none);
    const s = parseSessionList(SESSIONS).sessions[2];
    expect(artifactsFromMessages(s, none)).toEqual([]);
    const lib = collectArtifacts([{ session: s, messages: none }]);
    expect(lib.artifacts).toEqual([]);
    expect(lib.failed).toEqual([]);
  });

  it('duplicates within one chat collapse to one row', () => {
    const s = parseSessionList(SESSIONS).sessions[1];
    const found = artifactsFromMessages(s, parseMessageList(MESSAGES.s_dupe));
    expect(found).toHaveLength(3);
    expect(mergeArtifacts([found]).map((a) => a.id)).toEqual(['notes.md', 'energy.html']);
  });

  it('falls back to the message time when the file time is missing', () => {
    const s: Session = { id: 'x', title: null, preview: null, source: null, messageCount: 0, startedAt: null, lastActive: 1 };
    const msgs = parseMessageList([
      { id: 1, role: 'assistant', content: '', timestamp: 50, artifacts: [{ id: 'old' }] },
      { id: 2, role: 'assistant', content: '', timestamp: 60, artifacts: [{ id: 'new' }] },
    ]);
    expect(mergeArtifacts([artifactsFromMessages(s, msgs)]).map((a) => a.id)).toEqual(['new', 'old']);
  });

  it('ignores malformed envelopes (no id, not a list)', () => {
    const msgs = parseMessageList([
      { id: 1, role: 'assistant', content: 'a', artifacts: [{ name: 'no-id' }, null, 'x', { id: 'ok.html', size: 'big' }] },
      { id: 2, role: 'assistant', content: 'b', artifacts: { id: 'not-a-list' } },
    ]);
    expect(msgs[0].artifacts).toEqual([{ id: 'ok.html', name: 'ok.html', kind: 'file', size: null, modifiedAt: null }]);
    expect(msgs[1].artifacts).toEqual([]);
  });

  it('an erroring session keeps its previous scan, marked stale so the next load retries it', async () => {
    const client = fakeClient();
    const previous: Library = {
      artifacts: [],
      scans: {
        s_broken: {
          sessionId: 's_broken',
          lastActive: 90, // the chat has moved on since (now 100), so it is refetched — and that fails
          artifacts: [{ id: 'kept.html', name: 'kept.html', kind: 'file', size: 1, modifiedAt: 99, sessionId: 's_broken', sessionTitle: 'Flaky', mentionedAt: 99 }],
        },
      },
      failed: [],
      scanned: 1,
      updatedAt: 0,
    };
    const lib = await loadLibrary(client, { previous });
    expect(lib.artifacts.map((a) => a.id)).toContain('kept.html');
    expect(lib.scans.s_broken.lastActive).toBeNull();
    expect(lib.failed).toHaveLength(1);
  });

  it('reuses unchanged sessions (same lastActive) and refetches all when forced', async () => {
    const first = await loadLibrary(fakeClient());
    const again = fakeClient();
    const second = await loadLibrary(again, { previous: first });
    // Only the session that failed last time is fetched again.
    expect(again.calls).toEqual(['list:20', 'messages:s_broken']);
    expect(second.artifacts.map((a) => a.id)).toEqual(first.artifacts.map((a) => a.id));
    const forced = fakeClient();
    await loadLibrary(forced, { previous: first, force: true });
    expect(forced.calls).toHaveLength(5);
  });

  it('a failing session list rejects (the screen keeps its cache)', async () => {
    const client = { listSessions: async () => Promise.reject(new Error('offline')), messages: async () => [] };
    await expect(loadLibrary(client)).rejects.toThrow('offline');
  });
});

describe('helpers', () => {
  it('mapLimit keeps order and caps concurrency', async () => {
    let active = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 1));
      active--;
      return n * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50, 60]);
    expect(peak).toBe(2);
  });

  it('kind and size labels', () => {
    expect(kindLabel({ kind: 'file', name: 'report.html' })).toBe('HTML');
    expect(kindLabel({ kind: 'dir', name: 'solar' })).toBe('Folder');
    expect(kindLabel({ kind: 'file', name: 'data.csv' })).toBe('CSV');
    expect(kindLabel({ kind: 'file', name: 'README' })).toBe('File');
    expect(formatBytes(812)).toBe('812 B');
    expect(formatBytes(4300)).toBe('4.1 KB');
    expect(formatBytes(12_800)).toBe('13 KB');
    expect(formatBytes(3_250_000)).toBe('3.0 MB');
    expect(formatBytes(null)).toBe('');
  });
});

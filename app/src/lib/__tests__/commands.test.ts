import { ApiError } from '../api';
import { chatReducer, initialChat, type ChatState } from '../chat';
import {
  commandStatus,
  exactCommand,
  NOT_CONNECTED,
  OLD_BRIDGE,
  paletteEntries,
  paletteQuery,
  PALETTE_COMMANDS,
  rotatedTo,
  serverMessageId,
  showsAction,
  type SavedPrompt,
} from '../commands';
import { parseHealth, type Health } from '../protocol';
import { addPrompt, parsePrompts, promptTitle, removePrompt, MAX_PROMPTS } from '../savedPrompts';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-sqlite', () => ({ openDatabaseSync: jest.fn() }));

const UNDO_REASON = 'Hermes has no session rewind route (S1 patch not applied)';

/** /health from an S2 bridge, shaped exactly like bridge commands.py's command_map. */
function s2Health(overrides: Record<string, { available: boolean; reason: string | null }> = {}): Health {
  const all = ['new', 'retry', 'undo', 'compress', 'model', 'skills', 'usage', 'fork', 'branch'];
  const commands = Object.fromEntries(all.map((c) => [c, overrides[c] ?? { available: true, reason: null }]));
  return parseHealth({ status: 'ok', api_version: 1, upstream: { reachable: true }, commands });
}

describe('command availability (from /health commands)', () => {
  it('parses the S2 commands map', () => {
    const h = s2Health({ undo: { available: false, reason: UNDO_REASON } });
    expect(h.commands?.undo).toEqual({ available: false, reason: UNDO_REASON });
    expect(h.commands?.new).toEqual({ available: true, reason: null });
  });

  it('greys out exactly what the bridge says, with its reason', () => {
    const h = s2Health({ undo: { available: false, reason: UNDO_REASON } });
    expect(commandStatus(h, 'undo')).toEqual({ available: false, reason: UNDO_REASON });
    expect(commandStatus(h, 'retry')).toEqual({ available: true, reason: null });
  });

  it('a missing reason still gives a reason', () => {
    const h = s2Health({ model: { available: false, reason: null } });
    expect(commandStatus(h, 'model').available).toBe(false);
    expect(commandStatus(h, 'model').reason).toBeTruthy();
  });

  it('nothing is available with no health or a failed probe', () => {
    for (const h of [null, 'error'] as const) {
      for (const c of PALETTE_COMMANDS) expect(commandStatus(h, c.name)).toEqual({ available: false, reason: NOT_CONNECTED });
    }
  });

  it('a pre-S2 bridge (no commands map) only offers /new, never fakes the rest', () => {
    const h = parseHealth({ status: 'ok', upstream: { reachable: true } });
    expect(h.commands).toBeNull();
    expect(commandStatus(h, 'new').available).toBe(true);
    for (const c of ['retry', 'undo', 'compress', 'model', 'skills', 'usage', 'fork', 'branch'] as const) {
      expect(commandStatus(h, c)).toEqual({ available: false, reason: OLD_BRIDGE });
    }
    expect(showsAction(h, 'fork')).toBe(false);
    expect(showsAction(h, 'branch')).toBe(false);
  });

  it('a command missing from the map is unavailable', () => {
    const h = parseHealth({ status: 'ok', commands: { new: { available: true, reason: null } } });
    expect(commandStatus(h, 'compress').available).toBe(false);
  });

  it('fork/branch show only when available', () => {
    const reason = 'Hermes fork without the S1 patch hides the source chat’s transcript (D3b)';
    const h = s2Health({ fork: { available: false, reason }, branch: { available: false, reason } });
    expect(showsAction(h, 'fork')).toBe(false);
    expect(showsAction(h, 'branch')).toBe(false);
    expect(showsAction(s2Health(), 'fork')).toBe(true);
    expect(showsAction(s2Health(), 'branch')).toBe(true);
    expect(showsAction('error', 'fork')).toBe(false);
  });
});

describe('palette state', () => {
  const prompts: SavedPrompt[] = [
    { id: 'a', title: 'Morning brief', text: 'Give me the morning brief' },
    { id: 'b', title: 'Check the garage camera', text: 'Check the garage camera' },
  ];

  it('opens on "/" and closes on a space, a newline or plain text', () => {
    expect(paletteQuery('/')).toBe('');
    expect(paletteQuery('/Mo')).toBe('mo');
    expect(paletteQuery('  /undo')).toBe('undo');
    expect(paletteQuery('/undo now')).toBeNull();
    expect(paletteQuery('/undo\n')).toBeNull();
    expect(paletteQuery('hello /undo')).toBeNull();
    expect(paletteQuery('')).toBeNull();
  });

  it('"/" lists every command, then saved prompts, then the prompts manager', () => {
    const e = paletteEntries('', s2Health(), prompts);
    const cmds = e.filter((x) => x.kind === 'command').map((x) => (x.kind === 'command' ? x.command.label : ''));
    expect(cmds).toEqual(['new', 'retry', 'undo', 'compress', 'model', 'skills', 'usage', 'cancel']);
    expect(e.filter((x) => x.kind === 'prompt')).toHaveLength(2);
    expect(e[e.length - 1]).toEqual({ kind: 'manage-prompts' });
  });

  it('filters commands by prefix and prompts by title', () => {
    const e = paletteEntries('u', s2Health(), prompts);
    expect(e.map((x) => (x.kind === 'command' ? x.command.label : x.kind))).toEqual(['undo', 'usage']);
    const g = paletteEntries('garage', s2Health(), prompts);
    expect(g).toEqual([{ kind: 'prompt', prompt: prompts[1] }]);
  });

  it('unavailable commands stay listed, with their status', () => {
    const e = paletteEntries('undo', s2Health({ undo: { available: false, reason: UNDO_REASON } }), []);
    expect(e).toEqual([
      { kind: 'command', command: PALETTE_COMMANDS.find((c) => c.name === 'undo'), status: { available: false, reason: UNDO_REASON } },
    ]);
  });

  it('offline: every command greyed out, prompts still usable', () => {
    const e = paletteEntries('', 'error', prompts);
    expect(e.filter((x) => x.kind === 'command').every((x) => x.kind === 'command' && !x.status.available)).toBe(true);
    expect(e.some((x) => x.kind === 'prompt')).toBe(true);
  });

  it('exactCommand: Send on "/undo" runs it; anything else is text', () => {
    expect(exactCommand('/undo')).toBe('undo');
    expect(exactCommand(' /Model ')).toBeNull(); // trailing space closes the palette
    expect(exactCommand('/Model')).toBe('model');
    expect(exactCommand('/und')).toBeNull();
    expect(exactCommand('/fork')).toBeNull(); // header menu, not a typed command
    expect(exactCommand('/undo that')).toBeNull();
  });

  it('serverMessageId: only Hermes row ids can be branched from', () => {
    expect(serverMessageId('42')).toBe(42);
    expect(serverMessageId('local_abc_1')).toBeNull();
    expect(serverMessageId('idx_3')).toBeNull();
    expect(serverMessageId('0')).toBeNull();
  });
});

describe('rotation (409 session_rotated)', () => {
  it('rotatedTo reads the new session id from the bridge error', () => {
    const e = new ApiError('compressed', 409, 'http', { code: 'session_rotated', sessionId: '20261127_200104_b9eba0' });
    expect(rotatedTo(e)).toBe('20261127_200104_b9eba0');
  });

  it('ignores other 409s and other errors', () => {
    expect(rotatedTo(new ApiError('busy', 409, 'http', { code: 'stream_active' }))).toBeNull();
    expect(rotatedTo(new ApiError('x', 500, 'http', { code: 'session_rotated', sessionId: 's' }))).toBeNull();
    expect(rotatedTo(new Error('x'))).toBeNull();
  });
});

describe('chat reducer: /retry', () => {
  const settled: ChatState = {
    ...initialChat,
    items: [
      { id: '1', role: 'user', content: 'first', status: 'sent', tools: [] },
      { id: '2', role: 'assistant', content: 'a1', status: 'done', tools: [] },
      { id: '3', role: 'user', content: 'second', status: 'sent', tools: [] },
      { id: '4', role: 'assistant', content: 'a2', status: 'done', tools: [] },
    ],
  };

  it('retrying drops the last exchange and re-shows its text as sending', () => {
    const s = chatReducer(settled, { type: 'retrying', localId: 'L', text: 'second' });
    expect(s.items.map((i) => [i.id, i.status])).toEqual([
      ['1', 'sent'],
      ['2', 'done'],
      ['L', 'sending'],
    ]);
  });

  it('discard removes the local item and clears busy', () => {
    const s = chatReducer({ ...chatReducer(settled, { type: 'retrying', localId: 'L', text: 'second' }), busy: true }, { type: 'discard', localId: 'L' });
    expect(s.busy).toBe(false);
    expect(s.items.map((i) => i.id)).toEqual(['1', '2']);
  });
});

describe('saved prompts', () => {
  it('adds newest first, dedupes, trims, caps', () => {
    let l = addPrompt([], '  hello there  ', 'a');
    l = addPrompt(l, 'second', 'b');
    l = addPrompt(l, 'hello there', 'c');
    expect(l.map((p) => [p.id, p.text])).toEqual([
      ['c', 'hello there'],
      ['b', 'second'],
    ]);
    expect(addPrompt(l, '   ')).toBe(l);
    let big: SavedPrompt[] = [];
    for (let i = 0; i < MAX_PROMPTS + 5; i++) big = addPrompt(big, `p${i}`, `id${i}`);
    expect(big).toHaveLength(MAX_PROMPTS);
  });

  it('removes and parses defensively', () => {
    const l = addPrompt(addPrompt([], 'a', '1'), 'b', '2');
    expect(removePrompt(l, '1').map((p) => p.id)).toEqual(['2']);
    expect(parsePrompts([{ id: 'x', text: 'ok' }, { id: 1, text: 'bad' }, null, { id: 'y', text: '  ' }])).toEqual([
      { id: 'x', title: 'ok', text: 'ok' },
    ]);
    expect(parsePrompts('nope')).toEqual([]);
    expect(promptTitle('line one\nline two')).toBe('line one');
    expect(promptTitle('x'.repeat(80))).toHaveLength(48);
  });
});

import {
  FRAME_TAP_DELAY_MS,
  appCapsHeader,
  heightFromNav,
  heightFromTitle,
  isTap,
  mergeCards,
  navDecision,
  decodeActionPayload,
  parseCard,
  parseCards,
} from '../cards';
import { chatReducer, initialChat } from '../chat';
import { parseMessage, parseStreamEvent } from '../protocol';

// Shape the bridge sends (cards/pipeline.py deliver()).
const wire = {
  v: 1,
  id: 'c_0123456789abcdef',
  kind: 'ha-device',
  author: 'agent',
  title: 'Kitchen light',
  body: [{ type: 'badge', text: 'On', tone: 'ok' }],
  actions: [
    { id: 'b0', label: 'Turn off', style: 'primary', action: { type: 'reply', text: 'Turn off the kitchen light' } },
    { id: 'b1', label: 'Copy', style: 'secondary', action: { type: 'copy', text: 'light.kitchen' } },
    { id: 'b2', label: 'Approve', style: 'danger', action: { type: 'approve', approval: 'x', choice: 'once' } },
  ],
  fallback: { text: 'Kitchen light: On' },
  text: 'Kitchen light: On',
  render: { url: '/c/eyJkIjoxfQ.abc_DEF-1/', expires_at: 1, height: 212 },
};

describe('parseCard', () => {
  it('reads the envelope and keeps only actions this build supports', () => {
    const c = parseCard(wire)!;
    expect(c.id).toBe('c_0123456789abcdef');
    expect(c.text).toBe('Kitchen light: On');
    expect(c.renderUrl).toBe('/c/eyJkIjoxfQ.abc_DEF-1/');
    expect(c.height).toBe(212);
    expect(c.buttons.map((b) => b.action.type)).toEqual(['reply', 'copy']); // approve only on bridge-authored approval cards
  });

  it('refuses render URLs that are not bridge-relative card pages', () => {
    for (const url of ['https://evil.example/c/x/', '//evil.example/c/x/', '/a/x/', '/c/../sessions/', 'javascript:alert(1)']) {
      expect(parseCard({ ...wire, render: { url, height: 100 } })!.renderUrl).toBeNull();
    }
  });

  it('falls back to fallback.text and clamps height', () => {
    const c = parseCard({ id: 'c1', fallback: { text: 'plain' }, render: { url: '/c/t/', height: 99999 } })!;
    expect(c.text).toBe('plain');
    expect(c.height).toBe(1600);
    expect(parseCards([{ nope: 1 }, wire, null])).toHaveLength(1);
  });
});

describe('heightFromTitle', () => {
  it('parses only the h:<px> report', () => {
    expect(heightFromTitle('h:348')).toBe(348);
    expect(heightFromTitle('h:5')).toBe(40);
    expect(heightFromTitle('Kitchen light')).toBeNull();
    expect(heightFromTitle(undefined)).toBeNull();
  });
});

describe('heightFromNav', () => {
  const page = 'https://box.ts.net:8443/c/tok/';
  it('prefers the title, falls back to the #h:<px> fragment, else nothing', () => {
    expect(heightFromNav('h:348', `${page}#h:500`)).toBe(348);
    expect(heightFromNav('', `${page}#h:500`)).toBe(500);
    expect(heightFromNav(page, `${page}#h:5`)).toBe(40); // clamped like the title
    expect(heightFromNav(undefined, page)).toBeNull();
    expect(heightFromNav(undefined, `${page}#h:500x`)).toBeNull();
    expect(heightFromNav(undefined, `${page}#h:999999`)).toBeNull();
  });

  it('the fragment navigation the page makes is allowed by the nav rule', () => {
    expect(navDecision(`${page}#h:520`, page)).toEqual({ kind: 'allow' });
  });
});

describe('artifact cards', () => {
  it('reads the artifact id from artifact.id or fallback.artifact', () => {
    expect(parseCard(wire)!.artifactId).toBeNull();
    expect(parseCard({ ...wire, artifact: { id: 'steps.html', url: '/artifacts/steps.html' } })!.artifactId).toBe('steps.html');
    expect(parseCard({ ...wire, fallback: { text: 'x', artifact: 'report' } })!.artifactId).toBe('report');
    expect(parseCard({ ...wire, artifact: { id: 7 } })!.artifactId).toBeNull();
  });

  it('a tap is short and still; a scroll or long press is not', () => {
    const s = { x: 100, y: 200, t: 1000 };
    expect(isTap(s, { x: 104, y: 207, t: 1200 })).toBe(true);
    expect(isTap(s, { x: 100, y: 240, t: 1100 })).toBe(false); // list scroll
    expect(isTap(s, { x: 100, y: 200, t: 1600 })).toBe(false); // long press
    expect(isTap(null, { x: 100, y: 200, t: 1100 })).toBe(false); // cancelled
    expect(FRAME_TAP_DELAY_MS).toBeGreaterThan(200); // room for a button's hermes-action to win
  });
});

describe('navDecision', () => {
  const page = 'https://box.ts.net:8443/c/tok/';
  it('allows only the page itself, maps action links, blocks everything else', () => {
    expect(navDecision(page, page)).toEqual({ kind: 'allow' });
    expect(navDecision('about:blank', page)).toEqual({ kind: 'allow' });
    expect(navDecision('hermes-action:b0', page)).toEqual({ kind: 'action', buttonId: 'b0' });
    expect(navDecision('hermes-action:../x', page)).toEqual({ kind: 'block' });
    expect(navDecision('https://evil.example/', page)).toEqual({ kind: 'block' });
    expect(navDecision('https://box.ts.net:8443/sessions', page)).toEqual({ kind: 'block' });
    expect(navDecision('https://box.ts.net:8443/c/tok/other', page)).toEqual({ kind: 'block' });
    expect(navDecision('intent://x#Intent;end', page)).toEqual({ kind: 'block' });
  });
  it('lets a multi-file artifact move within its own signed root only', () => {
    const art = 'https://box.ts.net:8443/a/tok/';
    expect(navDecision(`${art}page2.html`, art)).toEqual({ kind: 'allow' });
    expect(navDecision(`${art}../x`, art)).toEqual({ kind: 'block' });
    expect(navDecision('https://box.ts.net:8443/a/other/', art)).toEqual({ kind: 'block' });
  });
});

describe('stream + reducer', () => {
  it('parses a card event with no seq of its own', () => {
    const ev = parseStreamEvent('card', JSON.stringify({ run_id: 'r1', message_id: 'm1', after_seq: 7, card: wire }));
    expect(ev).toMatchObject({ kind: 'card', seq: null, messageId: 'm1', runId: 'r1' });
  });

  it('attaches cards to the streaming message and dedupes by id', () => {
    let s = chatReducer(initialChat, { type: 'event', event: { kind: 'run.started', runId: 'r1', seq: 1 } });
    s = chatReducer(s, { type: 'event', event: { kind: 'message.started', runId: 'r1', seq: 2, messageId: 'm1' } });
    s = chatReducer(s, { type: 'event', event: { kind: 'delta', runId: 'r1', seq: 3, messageId: 'm1', text: 'Kitchen is on.' } });
    const card = parseCard(wire)!;
    const cardEv = { kind: 'card' as const, runId: 'r1', seq: null, messageId: 'm1', card };
    s = chatReducer(s, { type: 'event', event: cardEv });
    s = chatReducer(s, { type: 'event', event: cardEv }); // replay
    const item = s.items.find((it) => it.id === 'm1')!;
    expect(item.content).toBe('Kitchen is on.');
    expect(item.cards?.map((c) => c.id)).toEqual([card.id]);
    expect(s.lastSeq).toBe(3); // a card never moves the seq cursor
  });

  it('keeps card-only replies from history and tolerates 1.1.0 cache entries', () => {
    const msgs = [
      parseMessage({ id: 1, role: 'assistant', content: '', cards: [wire] })!,
      { id: '2', role: 'assistant' as const, content: 'old cached text', toolName: null, timestamp: null }, // no cards field
    ];
    const s = chatReducer(initialChat, { type: 'history', messages: msgs });
    expect(s.items.map((it) => it.cards?.length)).toEqual([1, 0]);
  });

  it('mergeCards replaces by id (fresh signed URL) and appends new ones', () => {
    const a = parseCard(wire)!;
    const a2 = { ...a, renderUrl: '/c/new/' };
    const b = { ...a, id: 'c_other' };
    expect(mergeCards([a], [a2, b]).map((c) => [c.id, c.renderUrl])).toEqual([
      [a.id, '/c/new/'],
      ['c_other', a.renderUrl],
    ]);
  });
});

it('declares html rendering and the actions this build supports', () => {
  expect(appCapsHeader('1.2.0')).toBe('1.2.0; cards=1; render=html; actions=open_artifact,reply,prefill,copy,approve');
});

/** Test-side base64url (no padding) encoder, independent of the decoder under test. */
const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function rawB64(bytes: ArrayLike<number>): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = Math.min(4, Math.ceil(((bytes.length - i) * 8) / 6));
    for (let k = 0; k < chars; k++) out += A[(n >> (18 - 6 * k)) & 63];
  }
  return out;
}
const utf8b64 = (s: string) => rawB64(new TextEncoder().encode(s));

describe('navDecision: artifact action verbs', () => {
  const art = 'https://box.ts.net:8443/a/tok/';
  const b64 = utf8b64;

  it('maps hermes-action:<verb>#<payload> for reply, prefill and copy', () => {
    for (const verb of ['reply', 'prefill', 'copy'] as const) {
      const payload = b64('Bags are packed');
      expect(navDecision(`hermes-action:${verb}#${payload}`, art)).toEqual({ kind: 'artifact_action', verb, payload });
    }
  });

  it('leaves the bare card-button path exactly as before', () => {
    expect(navDecision('hermes-action:b0', art)).toEqual({ kind: 'action', buttonId: 'b0' });
    // A button id that happens to be a verb name is still a card button.
    expect(navDecision('hermes-action:reply', art)).toEqual({ kind: 'action', buttonId: 'reply' });
    expect(navDecision('hermes-action:copy', art)).toEqual({ kind: 'action', buttonId: 'copy' });
  });

  it('blocks unknown verbs, bad payload characters, empty and oversize payloads', () => {
    const ok = b64('hi');
    expect(navDecision(`hermes-action:approve#${ok}`, art)).toEqual({ kind: 'block' });
    expect(navDecision(`hermes-action:open_artifact#${ok}`, art)).toEqual({ kind: 'block' });
    expect(navDecision(`hermes-action:REPLY#${ok}`, art)).toEqual({ kind: 'block' });
    expect(navDecision('hermes-action:reply#', art)).toEqual({ kind: 'block' });
    expect(navDecision('hermes-action:reply#aGk=', art)).toEqual({ kind: 'block' }); // padding is not base64url
    expect(navDecision('hermes-action:reply#aG+k', art)).toEqual({ kind: 'block' }); // standard alphabet
    expect(navDecision('hermes-action:reply#aGk#x', art)).toEqual({ kind: 'block' });
    expect(navDecision(`hermes-action:reply#${'A'.repeat(700)}`, art).kind).toBe('artifact_action');
    expect(navDecision(`hermes-action:reply#${'A'.repeat(701)}`, art)).toEqual({ kind: 'block' });
  });
});

describe('decodeActionPayload', () => {
  const b64 = utf8b64;

  it('round-trips ASCII and non-ASCII text', () => {
    for (const s of ['Bags are packed', 'Café ☕ — ok', 'Ünïcödé 日本語', 'emoji 🧳🧦 done', 'a', 'ab', 'abc']) {
      expect(decodeActionPayload(b64(s))).toBe(s);
    }
  });

  it('accepts exactly 512 decoded bytes and rejects 513', () => {
    expect(decodeActionPayload(b64('x'.repeat(512)))).toBe('x'.repeat(512));
    expect(decodeActionPayload(b64('x'.repeat(513)))).toBeNull();
    // 171 three-byte chars = 513 bytes: the byte cap, not the char count, decides.
    expect(decodeActionPayload(b64('€'.repeat(170)))).toBe('€'.repeat(170));
    expect(decodeActionPayload(b64('€'.repeat(171)))).toBeNull();
  });

  it('returns null, never throws, on bad base64', () => {
    for (const bad of ['', 'a', 'aGk=', 'aG+k', 'aG/k', 'a b', 'éé', 'aGl', 'A'.repeat(701)]) {
      expect(() => decodeActionPayload(bad)).not.toThrow();
    }
    expect(decodeActionPayload('')).toBeNull();
    expect(decodeActionPayload('a')).toBeNull(); // length % 4 == 1
    expect(decodeActionPayload('aGk=')).toBeNull();
    expect(decodeActionPayload('aG+k')).toBeNull();
    expect(decodeActionPayload('aGl')).toBeNull(); // non-canonical trailing bits
    expect(decodeActionPayload(undefined)).toBeNull();
    expect(decodeActionPayload(42)).toBeNull();
  });

  it('returns null on invalid UTF-8', () => {
    const raw = rawB64;
    expect(decodeActionPayload(raw([0xff]))).toBeNull(); // never valid
    expect(decodeActionPayload(raw([0xc3]))).toBeNull(); // truncated 2-byte
    expect(decodeActionPayload(raw([0xe2, 0x82]))).toBeNull(); // truncated 3-byte
    expect(decodeActionPayload(raw([0x80, 0x41]))).toBeNull(); // stray continuation
    expect(decodeActionPayload(raw([0xc0, 0xaf]))).toBeNull(); // overlong '/'
    expect(decodeActionPayload(raw([0xe0, 0x80, 0xaf]))).toBeNull(); // overlong 3-byte
    expect(decodeActionPayload(raw([0xed, 0xa0, 0x80]))).toBeNull(); // UTF-16 surrogate
    expect(decodeActionPayload(raw([0xf4, 0x90, 0x80, 0x80]))).toBeNull(); // > U+10FFFF
    expect(decodeActionPayload(raw([0x41, 0xe2, 0x82, 0xac]))).toBe('A€');
  });
});

describe('N2: bound approval from the structured fields alone', () => {
  const AID = '0123456789abcdef0123456789abcdef';
  const base = { v: 1, id: 'c_ap_n2', kind: 'approval', author: 'bridge', text: 'Approval needed.' };
  it('no actions, structured run_id + approval_id → bound, with its fields', () => {
    const c = parseCard({ ...base, actions: [], expires_at: 100, approval: { run_id: 'run_1', approval_id: AID, command: 'ls', command_complete: true, description: 'List' } })!;
    expect(c.approval).toEqual({ runId: 'run_1', approvalId: AID, expiresAt: 100, command: 'ls', description: 'List', commandComplete: true, trigger: null });
    expect(c.buttons).toEqual([]);
  });
  it('missing actions works the same', () => {
    expect(parseCard({ ...base, approval: { run_id: 'run_1', approval_id: AID } })!.approval).toMatchObject({ runId: 'run_1', approvalId: AID });
  });
  it.each([
    ['no approval_id', { run_id: 'run_1' }],
    ['bad approval_id', { run_id: 'run_1', approval_id: 'short' }],
    ['bad run_id', { run_id: 'bad id/..', approval_id: AID }],
    ['no run_id', { approval_id: AID }],
  ])('%s → not bound', (_n, approval) => {
    expect(parseCard({ ...base, actions: [], approval })!.approval).toBeNull();
  });
  it('an agent-authored card never becomes an approval', () => {
    expect(parseCard({ ...base, author: 'agent', actions: [], approval: { run_id: 'run_1', approval_id: AID } })!.approval).toBeNull();
  });
  it('a non-approval bridge card never becomes an approval', () => {
    expect(parseCard({ ...base, kind: 'custom', actions: [], approval: { run_id: 'run_1', approval_id: AID } })!.approval).toBeNull();
  });
});

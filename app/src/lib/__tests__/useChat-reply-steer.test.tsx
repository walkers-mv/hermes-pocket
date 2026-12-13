/**
 * RX-FWD: reply_to vs steer (1.15.x steer + rx reply-to-message, merged).
 *
 * The real hook drives a real BridgeClient over a fake bridge (fetch), so every
 * assertion is on the request the bridge RECEIVES, not on what the hook meant.
 *
 * - A reply-to send while a turn runs is never steered (steer carries plain text
 *   only; the quote must never enter the user's text): it is queued with its
 *   reply_to and the flush sends it bound (body.reply_to.message_id).
 * - Outbox order (5b27185): with anything queued, a reply-to send is queued too,
 *   behind it, and a plain send after it is queued behind it — steer never jumps.
 * - The reply_to survives the outbox (persisted entry) and a give-up + Resend.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { BridgeClient } from '../api';
import { MAX_ATTEMPTS, memoryStore, Outbox, type OutboxEntry } from '../outbox';
import { parseHealth, type Health } from '../protocol';
import { ANSWER_TEXT } from '../reactions';
import { useChat } from '../useChat';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../cache', () => ({ cache: { messages: () => [], setMessages: () => {} } }));

type Body = Record<string, any>;
type Seen = { method: string; path: string; body: Body | null };

const enc = new TextEncoder();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** A fake bridge. Each POST /messages streams a turn that runs until `finishTurn()`. */
function fakeBridge() {
  const seen: Seen[] = [];
  const open: ReadableStreamDefaultController<Uint8Array>[] = [];
  let runN = 0;
  let failSends = 0;
  const fn = jest.fn(async (url: string, init: any = {}) => {
    const path = url.replace('https://b', '');
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Body) : null;
    seen.push({ method, path, body });
    if (method === 'POST' && path === '/sessions/s1/messages') {
      if (failSends > 0) {
        failSends -= 1;
        throw new TypeError('Network request failed');
      }
      const run = `r${++runN}`;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          open.push(c);
          c.enqueue(enc.encode(`event: run.started\ndata: {"run_id":"${run}","seq":1}\n\n`));
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (method === 'POST' && path === '/sessions/s1/steer') return json({ steered: true, session_id: 's1', run_id: `r${runN}` });
    if (path.startsWith('/runs')) return json({ data: [] });
    if (path === '/sessions/s1/messages') return json({ data: [] });
    return json({});
  });
  return {
    fn: fn as any,
    seen,
    /** End the oldest running turn (done + close). */
    finishTurn() {
      const c = open.shift();
      if (!c) throw new Error('no running turn');
      c.enqueue(enc.encode('event: done\ndata: {}\n\n'));
      c.close();
    },
    failNextSends(n: number) {
      failSends = n;
    },
    sends: () => seen.filter((s) => s.method === 'POST' && s.path === '/sessions/s1/messages').map((s) => s.body as Body),
    steers: () => seen.filter((s) => s.path === '/sessions/s1/steer').map((s) => s.body as Body),
  };
}

const health = (): Health =>
  parseHealth({
    status: 'ok',
    commands: { steer: { available: true, reason: null }, reactions: { available: true }, reply: { available: true } },
  });

let bridge = fakeBridge();
const mockApp = {
  client: null as BridgeClient | null,
  conn: 'ok',
  health: health() as Health | null,
  outbox: new Outbox(memoryStore()),
  touchOutbox: jest.fn(),
  reportError: jest.fn(),
  outboxVersion: 0,
  trackStream: () => () => {},
};
jest.mock('../AppContext', () => ({ useApp: () => mockApp }));

const REPLY = { messageId: 1234, snippet: 'Deploy now?' };

beforeEach(() => {
  jest.clearAllMocks();
  bridge = fakeBridge();
  mockApp.client = new BridgeClient('https://b', 'tok', bridge.fn);
  mockApp.conn = 'ok';
  mockApp.health = health();
  mockApp.outbox = new Outbox(memoryStore());
  mockApp.outboxVersion = 0;
  // touchOutbox bumps outboxVersion, like AppContext does, so the flush effect re-runs.
  mockApp.touchOutbox.mockImplementation(() => {
    mockApp.outboxVersion += 1;
  });
});

/** Mounted, idle, then a plain turn started and still running. */
async function running() {
  const r = await renderHook(() => useChat('s1'));
  await waitFor(() => expect(bridge.seen.some((s) => s.path.startsWith('/runs'))).toBe(true));
  await act(async () => r.result.current.send('turn the heater on'));
  await waitFor(() => expect(r.result.current.state.busy).toBe(true));
  await waitFor(() => expect(bridge.sends()).toHaveLength(1));
  return r;
}

/** Finish the running turn and let the outbox flush the next one. */
async function finishTurn(r: Awaited<ReturnType<typeof running>>) {
  await act(async () => bridge.finishTurn());
  await act(async () => r.rerender({}));
}

const userTexts = (r: Awaited<ReturnType<typeof running>>) =>
  r.result.current.state.items.filter((it) => it.role === 'user').map((it) => it.content);

describe('a reply-to send while a turn runs', () => {
  it('is never steered: queued with its reply_to, then sent bound to the quoted message', async () => {
    const r = await running();
    let id: string | null = null;
    await act(async () => {
      id = r.result.current.sendWith('  ship it after the tests  ', { replyTo: REPLY });
    });
    expect(id).toEqual(expect.any(String));
    expect(bridge.steers()).toEqual([]);
    const queued = mockApp.outbox.forSession('s1');
    expect(queued.map((e) => [e.text, e.replyTo])).toEqual([['ship it after the tests', REPLY]]);
    expect(r.result.current.state.items.find((it) => it.id === id)?.status).toBe('queued');

    await finishTurn(r);
    await waitFor(() => expect(bridge.sends()).toHaveLength(2));
    const sent = bridge.sends()[1];
    expect(sent.message).toBe('ship it after the tests'); // byte-identical, no quote in the text
    expect(sent.reply_to).toEqual({ message_id: 1234, snippet: 'Deploy now?' });
    expect(sent.turn_id).toBe(queued[0].turnId);
    expect(bridge.steers()).toEqual([]);
  });

  it('a Yes / No / Too long chip answer (the same sendWith) is queued, not steered, and carries reply_to', async () => {
    const r = await running();
    await act(async () => {
      r.result.current.sendWith(ANSWER_TEXT.too_long, { replyTo: REPLY });
    });
    expect(bridge.steers()).toEqual([]);
    await finishTurn(r);
    await waitFor(() => expect(bridge.sends()).toHaveLength(2));
    expect(bridge.sends()[1]).toMatchObject({ message: 'Too long — be more concise', reply_to: { message_id: 1234 } });
  });

  it('a plain send while busy with nothing queued still steers (1.15.0 unchanged)', async () => {
    const r = await running();
    await act(async () => r.result.current.send('only the bedroom'));
    expect(bridge.steers()).toEqual([{ text: 'only the bedroom' }]);
    expect(mockApp.outbox.forSession('s1')).toEqual([]);
  });
});

describe('outbox order (5b27185) with reply-to sends', () => {
  it('queue non-empty + reply-to send: queued behind it; a plain send after it is queued too; flushed in order', async () => {
    const r = await running();
    // The link drops mid-turn: what is typed now waits in the outbox.
    mockApp.conn = 'offline';
    await act(async () => r.rerender({}));
    await act(async () => r.result.current.send('first, typed offline'));
    mockApp.conn = 'ok';
    await act(async () => r.rerender({}));

    await act(async () => {
      r.result.current.sendWith('Yes', { replyTo: REPLY });
    });
    await act(async () => r.result.current.send('and then this'));
    expect(bridge.steers()).toEqual([]);
    expect(mockApp.outbox.forSession('s1').map((e) => [e.text, e.replyTo ?? null])).toEqual([
      ['first, typed offline', null],
      ['Yes', REPLY],
      ['and then this', null],
    ]);
    expect(userTexts(r)).toEqual(['turn the heater on', 'first, typed offline', 'Yes', 'and then this']);

    await finishTurn(r);
    await waitFor(() => expect(bridge.sends()).toHaveLength(2));
    await finishTurn(r);
    await waitFor(() => expect(bridge.sends()).toHaveLength(3));
    await finishTurn(r);
    await waitFor(() => expect(bridge.sends()).toHaveLength(4));
    expect(bridge.sends().map((b) => [b.message, b.reply_to?.message_id ?? null])).toEqual([
      ['turn the heater on', null],
      ['first, typed offline', null],
      ['Yes', 1234],
      ['and then this', null],
    ]);
    expect(bridge.steers()).toEqual([]);
  });

  it('idle with something queued: a reply-to send waits behind it (never sent ahead)', async () => {
    // A persisted entry from before (e.g. an app restart), not yet flushed.
    const earlier: OutboxEntry = { localId: 'q0', sessionId: 's1', text: 'earlier', createdAt: 1, attempts: 0, turnId: 't_earlier_000000' };
    mockApp.conn = 'offline';
    mockApp.outbox = new Outbox(memoryStore([earlier]));
    const r = await renderHook(() => useChat('s1'));
    await act(async () => {
      r.result.current.sendWith('Yes', { replyTo: REPLY }); // offline: refused, composer keeps it
    });
    expect(mockApp.outbox.forSession('s1').map((e) => e.text)).toEqual(['earlier']);
  });
});

describe('reply_to survives the queue', () => {
  it('persisted with the entry: a fresh Outbox over the same store still has it, and the flush sends it', async () => {
    const store = memoryStore();
    mockApp.outbox = new Outbox(store);
    const r = await running();
    await act(async () => {
      r.result.current.sendWith('Yes', { replyTo: REPLY });
    });
    expect(new Outbox(store).forSession('s1')[0].replyTo).toEqual(REPLY);
  });

  it('a queued reply that gives up shows as failed, and Resend re-queues it WITH its reply_to', async () => {
    const r = await running();
    let id: string | null = null;
    await act(async () => {
      id = r.result.current.sendWith('Hold on', { replyTo: REPLY });
    });
    bridge.failNextSends(MAX_ATTEMPTS);
    await finishTurn(r);
    await waitFor(() => expect(r.result.current.state.items.find((it) => it.id === id)?.status).toBe('error'), { timeout: 5000 });
    // Every attempt that left the phone carried the binding.
    expect(bridge.sends().slice(1).map((b) => b.reply_to?.message_id)).toEqual(Array(MAX_ATTEMPTS).fill(1234));
    expect(mockApp.outbox.forSession('s1')).toEqual([]);

    await act(async () => r.result.current.retry(id as unknown as string));
    expect(mockApp.outbox.forSession('s1').map((e) => e.replyTo)).toEqual([REPLY]);
    await act(async () => r.rerender({}));
    await waitFor(() => expect(bridge.sends().filter((b) => b?.message === 'Hold on').length).toBeGreaterThan(MAX_ATTEMPTS));
    const last = bridge.sends().filter((b) => b?.message === 'Hold on').at(-1) as Body;
    expect(last.reply_to).toEqual({ message_id: 1234, snippet: 'Deploy now?' });
  });
});

/**
 * "Stream interrupted" must not be a dead end: a dropped reply reconnects to the
 * same run with Last-Event-ID and keeps appending. End to end through the real
 * BridgeClient (fake bridge at the HTTP level) → streamWithResume → coalescer →
 * chatReducer.
 */
import { ApiError, BridgeClient } from '../api';
import { chatReducer, initialChat, type ChatState } from '../chat';
import { createDeltaCoalescer } from '../coalesce';
import type { ChatEvent } from '../protocol';
import { killableStream, streamWithResume } from '../resume';
import { SSEParser } from '../sse';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

const enc = new TextEncoder();
const R = '"session_id":"s","run_id":"r1"';
const sse = (name: string, seq: number, extra = '') =>
  `id: ${seq}\nevent: ${name}\ndata: {${R},"seq":${seq}${extra ? ',' + extra : ''}}\n\n`;
const delta = (seq: number) => sse('assistant.delta', seq, `"message_id":"m1","delta":"d${seq} "`);
const text = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `d${from + i} `).join('');

/** A body that yields chunks one read() at a time and then either ends or resets. */
function body(chunks: string[], end: 'close' | 'reset') {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(enc.encode(chunks[i++]));
      else if (end === 'close') controller.close();
      else controller.error(new TypeError('connection reset'));
    },
  });
}
const sseRes = (chunks: string[], end: 'close' | 'reset') =>
  new Response(body(chunks, end), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

type Call = { method: string; url: string; headers: Record<string, string> };
function fakeBridge(routes: { post: () => Response; resume: (afterSeq: string, n: number) => Response | Promise<Response> }) {
  const calls: Call[] = [];
  let resumes = 0;
  const fn = jest.fn(async (url: string, init: any) => {
    calls.push({ method: init.method, url, headers: init.headers });
    if (init.method === 'POST') return routes.post();
    resumes++;
    return routes.resume(init.headers['Last-Event-ID'], resumes);
  });
  return { client: new BridgeClient('https://b', 'tok', fn as any), calls, posts: () => calls.filter((c) => c.method === 'POST').length };
}

/** The app pipeline minus React: sink → coalescer → reducer (as useChat wires it). */
function pipeline() {
  let state: ChatState = chatReducer(initialChat, { type: 'send', localId: 'u1', text: 'go', queued: false });
  state = chatReducer(state, { type: 'sending', localId: 'u1' });
  const reconnecting: (number | null)[] = [];
  const co = createDeltaCoalescer((event) => (state = chatReducer(state, { type: 'event', event })), {
    scheduler: { set: () => 1, clear: () => {} }, // flush only on non-delta events / close
  });
  return {
    get state() {
      return state;
    },
    reconnecting,
    sink: (e: ChatEvent) => co.push(e),
    onReconnecting: (a: number | null) => {
      if (a !== null) co.flush();
      reconnecting.push(a);
      state = chatReducer(state, { type: 'reconnecting', attempt: a });
    },
    close: () => co.close(),
    fail: (e: unknown) => {
      co.close();
      state = chatReducer(state, { type: 'streamFailed', error: (e as Error).message, retryable: true });
    },
    assistant: () => state.items.find((i) => i.role === 'assistant')!,
  };
}

const run = (client: BridgeClient, p: ReturnType<typeof pipeline>, attempts = 4) =>
  streamWithResume({
    start: (s) => client.sendMessage('s', 'go', s, new AbortController().signal),
    resume: (after, runId, s) => client.resumeStream('s', runId, after, s, new AbortController().signal),
    onEvent: p.sink,
    onReconnecting: p.onReconnecting,
    signal: new AbortController().signal,
    attempts,
    sleep: async () => {},
  });

describe('resume after a dropped stream', () => {
  it('(a) resumes at lastSeq and appends the remaining deltas exactly once — no duplication, no gap', async () => {
    const bridge = fakeBridge({
      // Original stream: deltas 3..10, then the socket resets mid-reply.
      post: () =>
        sseRes(
          [sse('run.started', 1), sse('message.started', 2, '"message":{"id":"m1"}'), ...Array.from({ length: 8 }, (_, i) => delta(3 + i))],
          'reset',
        ),
      // The bridge replays an overlap (9, 10) before the new events: the app must drop it.
      // assistant.completed carries NO content, so the final text is exactly what streamed
      // (an authoritative `content` would overwrite and hide a duplication bug).
      resume: () =>
        sseRes(
          [delta(9), delta(10), ...Array.from({ length: 5 }, (_, i) => delta(11 + i)), sse('assistant.completed', 16, '"message_id":"m1"'), sse('run.completed', 17), 'event: done\ndata: {}\n\n'],
          'close',
        ),
    });
    const p = pipeline();
    const outcome = await run(bridge.client, p);
    p.close();

    expect(outcome).toBe('complete');
    expect(p.assistant().content).toBe(text(3, 15)); // d3 … d15, each once, in order
    expect(p.assistant().status).toBe('done');
    expect(p.state.busy).toBe(false);
    // Reconnected once, from seq 10, via the resume route — never re-POSTed the message.
    const resumes = bridge.calls.filter((c) => c.method === 'GET');
    expect(resumes).toHaveLength(1);
    expect(resumes[0].headers['Last-Event-ID']).toBe('10');
    expect(resumes[0].url).toBe('https://b/sessions/s/runs/r1/events?after=10');
    expect(bridge.posts()).toBe(1);
    expect(p.reconnecting).toEqual([1, null]);
    // Mid-way the UI showed "Reconnecting…" on the reply, then cleared it.
    expect(p.assistant().reconnecting).toBeUndefined();
  });

  it('(b) no successful resume after N attempts → retryable error, partial text preserved', async () => {
    const N = 3;
    const bridge = fakeBridge({
      post: () => sseRes([sse('run.started', 1), sse('message.started', 2, '"message":{"id":"m1"}'), delta(3), delta(4), delta(5)], 'reset'),
      resume: () => {
        throw new TypeError('Network request failed'); // phone still offline
      },
    });
    const p = pipeline();
    const err = await run(bridge.client, p, N).catch((e) => e);
    p.fail(err);

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('interrupted');
    expect(bridge.calls.filter((c) => c.method === 'GET')).toHaveLength(N);
    expect(bridge.posts()).toBe(1);
    expect(p.reconnecting).toEqual([1, 2, 3, null]);
    const a = p.assistant();
    expect(a.status).toBe('error');
    expect(a.retryable).toBe(true);
    expect(a.content).toBe(text(3, 5)); // partial reply kept
    expect(p.state.busy).toBe(false);

    // Tapping retry revives the same reply (reducer side) without touching its text.
    const revived = chatReducer(p.state, { type: 'reconnecting', attempt: 1 });
    expect(revived.items.find((i) => i.role === 'assistant')).toMatchObject({ status: 'streaming', content: text(3, 5), reconnecting: 1 });
  });

  it('(b′) a bridge without a resume route fails fast (one attempt), still retryable', async () => {
    const bridge = fakeBridge({
      post: () => sseRes([sse('run.started', 1), sse('message.started', 2, '"message":{"id":"m1"}'), delta(3)], 'reset'),
      resume: () => new Response(JSON.stringify({ detail: 'Not Found' }), { status: 404 }),
    });
    const p = pipeline();
    const err = await run(bridge.client, p, 4).catch((e) => e);
    p.fail(err);
    expect(err.code).toBe('interrupted');
    expect(err.message).toMatch(/can’t resume/);
    expect(bridge.calls.filter((c) => c.method === 'GET')).toHaveLength(1);
    expect(p.assistant()).toMatchObject({ status: 'error', retryable: true, content: text(3, 3) });
  });

  it('(b″) the run ended while disconnected (410) → settles as gone, for a history refetch', async () => {
    const bridge = fakeBridge({
      post: () => sseRes([sse('run.started', 1), delta(2)], 'reset'),
      resume: () => new Response(null, { status: 410 }),
    });
    const p = pipeline();
    expect(await run(bridge.client, p)).toBe('gone');
  });

  it('(b‴) 404 run_not_available (run gone or pruned) → gone, one attempt', async () => {
    const bridge = fakeBridge({
      post: () => sseRes([sse('run.started', 1), sse('message.started', 2, '"message":{"id":"m1"}'), delta(3)], 'reset'),
      resume: () =>
        new Response(JSON.stringify({ error: { code: 'run_not_available', message: 'run not available' } }), { status: 404 }),
    });
    const p = pipeline();
    expect(await run(bridge.client, p)).toBe('gone');
    const gets = bridge.calls.filter((c) => c.method === 'GET');
    expect(gets).toHaveLength(1);
    expect(gets[0].url).toBe('https://b/sessions/s/runs/r1/events?after=3');
    expect(bridge.posts()).toBe(1);
  });

  it('(b⁗) 409 (buffer trimmed past after) → gone, one attempt', async () => {
    const bridge = fakeBridge({
      post: () => sseRes([sse('run.started', 1), delta(2)], 'reset'),
      resume: () => new Response(JSON.stringify({ error: { code: 'buffer_trimmed', message: 'too old' } }), { status: 409 }),
    });
    const p = pipeline();
    expect(await run(bridge.client, p)).toBe('gone');
    expect(bridge.calls.filter((c) => c.method === 'GET')).toHaveLength(1);
  });

  it('(b⁵) a plain 404 with an error code other than run_not_available is still unsupported (one attempt)', async () => {
    const bridge = fakeBridge({
      post: () => sseRes([sse('run.started', 1), delta(2)], 'reset'),
      resume: () => new Response(JSON.stringify({ error: { code: 'not_found', message: 'Not Found' } }), { status: 404 }),
    });
    const p = pipeline();
    const err = await run(bridge.client, p).catch((e) => e);
    expect(err.code).toBe('interrupted');
    expect(err.message).toMatch(/can’t resume/);
    expect(bridge.calls.filter((c) => c.method === 'GET')).toHaveLength(1);
  });

  it('(b⁶) no run id on any event → the original error goes back to the send path, no resume GET', async () => {
    const noRun = (name: string, seq: number, extra = '') =>
      `id: ${seq}\nevent: ${name}\ndata: {"session_id":"s","seq":${seq}${extra ? ',' + extra : ''}}\n\n`;
    const bridge = fakeBridge({
      post: () => sseRes([noRun('assistant.delta', 1, '"message_id":"m1","delta":"x"')], 'reset'),
      resume: () => new Response(null, { status: 500 }),
    });
    const p = pipeline();
    const err = await run(bridge.client, p).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('interrupted');
    expect(bridge.calls.filter((c) => c.method === 'GET')).toHaveLength(0);
    expect(p.reconnecting).toEqual([]);
  });

  it('(c) keepalive comments carry no id and do not advance lastSeq', async () => {
    const keepalive = ': keepalive\n\n';
    const bridge = fakeBridge({
      post: () =>
        sseRes(
          [sse('run.started', 1), keepalive, sse('message.started', 2, '"message":{"id":"m1"}'), keepalive, delta(3), keepalive, keepalive, ': ping 99\n\n'],
          'reset',
        ),
      resume: () => sseRes([delta(4), sse('run.completed', 5), 'event: done\ndata: {}\n\n'], 'close'),
    });
    const p = pipeline();
    await run(bridge.client, p);
    p.close();
    const resume = bridge.calls.find((c) => c.method === 'GET')!;
    expect(resume.headers['Last-Event-ID']).toBe('3'); // not bumped by the comments after seq 3
    expect(p.assistant().content).toBe(text(3, 4));
    expect(p.state.lastSeq).toBe(5);

    // At the parser level too: comments emit nothing and leave lastEventId alone.
    const parser = new SSEParser();
    expect(parser.push(sse('assistant.delta', 7, '"delta":"x"'))).toHaveLength(1);
    expect(parser.lastEventId).toBe('7');
    expect(parser.push(keepalive + keepalive + ': id: 99\n\n')).toEqual([]);
    expect(parser.lastEventId).toBe('7');
  });
});

/**
 * fix-stuck-busy: a stream the app can declare dead (409 no_active_run while we
 * still wait on its stream). The kicked attempt fails as 'interrupted', so
 * streamWithResume resumes; it must not depend on the request ever settling.
 */
describe('killableStream', () => {
  const ev = (seq: number) => ({ kind: 'delta', runId: 'r1', seq, messageId: 'm1', text: `d${seq}` }) as ChatEvent;

  it('kick: the attempt in flight fails at once as interrupted, its request is aborted, late events are dropped', async () => {
    const live = killableStream(new AbortController().signal);
    const got: ChatEvent[] = [];
    let emit: (e: ChatEvent) => void = () => {};
    let reqSignal: AbortSignal | undefined;
    const p = live.attempt((sink, signal) => {
      emit = sink;
      reqSignal = signal;
      sink(ev(1));
      return new Promise<void>(() => {}); // a half-open socket: never settles
    }, (e) => got.push(e));
    live.kick();
    await expect(p).rejects.toMatchObject({ code: 'interrupted' });
    expect(reqSignal?.aborted).toBe(true);
    emit(ev(2)); // anything the dead request still delivers
    expect(got.map((e) => (e.kind === 'end' ? null : e.seq))).toEqual([1]);
  });

  it('with nothing in flight, kick does nothing', async () => {
    const live = killableStream(new AbortController().signal);
    live.kick();
    await expect(live.attempt(async (sink) => sink(ev(1)), () => {})).resolves.toBeUndefined();
    live.kick(); // the attempt is over
  });

  it('the caller’s abort still reaches the request', async () => {
    const outer = new AbortController();
    const live = killableStream(outer.signal);
    let reqSignal: AbortSignal | undefined;
    const p = live.attempt(
      (_sink, signal) =>
        new Promise<void>((resolve) => {
          reqSignal = signal;
          signal.addEventListener('abort', () => resolve());
        }),
      () => {},
    );
    outer.abort();
    await expect(p).resolves.toBeUndefined();
    expect(reqSignal?.aborted).toBe(true);
  });

  it('a kicked first attempt resumes the same run from the last seq', async () => {
    const outer = new AbortController();
    const live = killableStream(outer.signal);
    const got: ChatEvent[] = [];
    const resumes: number[] = [];
    const outcome = streamWithResume({
      start: (s) =>
        live.attempt((sink) => {
          sink(ev(1));
          sink(ev(2));
          queueMicrotask(() => live.kick()); // the bridge said no_active_run
          return new Promise<void>(() => {});
        }, s),
      resume: (after, _rid, s) =>
        live.attempt(async (sink) => {
          resumes.push(after);
          sink({ kind: 'run.done', runId: 'r1', seq: 3 } as ChatEvent);
          sink({ kind: 'end' });
        }, s),
      onEvent: (e) => got.push(e),
      onReconnecting: () => {},
      signal: outer.signal,
      sleep: async () => {},
    });
    await expect(outcome).resolves.toBe('complete');
    expect(resumes).toEqual([2]);
    expect(got.map((e) => e.kind)).toEqual(['delta', 'delta', 'run.done', 'end']);
  });
});

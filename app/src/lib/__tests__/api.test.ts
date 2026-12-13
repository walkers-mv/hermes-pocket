import { ApiError, BRIDGE_KEEPALIVE_MS, BridgeClient, HTTP_ONLY_IN_DEV, normalizeBaseUrl, STREAM_IDLE_MS, validateBridgeUrl } from '../api';
import type { ChatEvent } from '../protocol';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

type Call = { url: string; init: any };

function fakeFetch(handler: (url: string, init: any) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = jest.fn(async (url: string, init: any) => {
    calls.push({ url, init });
    return handler(url, init);
  });
  return { fn: fn as any, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function sseResponse(chunks: string[], { hang = false } = {}) {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      if (!hang) controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('BridgeClient', () => {
  it('normalizes base URLs', () => {
    expect(normalizeBaseUrl('box.tail1234.ts.net:8443/')).toBe('https://box.tail1234.ts.net:8443');
    expect(normalizeBaseUrl(' http://100.1.2.3:8000 ')).toBe('http://100.1.2.3:8000');
  });

  it('validates bridge URLs typed in Settings', () => {
    expect(validateBridgeUrl('https://box.tail1234.ts.net:8443/')).toEqual({ ok: true, url: 'https://box.tail1234.ts.net:8443' });
    expect(validateBridgeUrl(' HTTP://100.1.2.3:8000// ', { allowHttp: true })).toEqual({ ok: true, url: 'http://100.1.2.3:8000' });
    expect(validateBridgeUrl('my-box.ts.net:8443')).toEqual({ ok: true, url: 'https://my-box.ts.net:8443' });
    expect(validateBridgeUrl('https://box/bridge/')).toEqual({ ok: true, url: 'https://box/bridge' });
    for (const bad of ['', '   ', 'ftp://box', 'ws://box', 'https://', 'https://box?x=1', 'https://box#a', 'https://u@box', 'https://bo x', 'https://box:0', 'https://box:70000', 'https://..']) {
      expect(validateBridgeUrl(bad).ok).toBe(false);
    }
  });

  it('accepts http:// only where cleartext works (development builds), with a clear message otherwise', () => {
    expect(validateBridgeUrl('http://100.64.0.1:8000', { allowHttp: false })).toEqual({ ok: false, error: HTTP_ONLY_IN_DEV });
    expect(validateBridgeUrl('http://localhost:8000', { allowHttp: false })).toEqual({ ok: false, error: HTTP_ONLY_IN_DEV });
    expect(validateBridgeUrl('https://box.tail1234.ts.net', { allowHttp: false })).toEqual({ ok: true, url: 'https://box.tail1234.ts.net' });
    expect(validateBridgeUrl('box:8443', { allowHttp: false })).toEqual({ ok: true, url: 'https://box:8443' });
    expect(validateBridgeUrl('http://100.64.0.1:8000', { allowHttp: true })).toEqual({ ok: true, url: 'http://100.64.0.1:8000' });
  });

  it('revokeSelf: DELETE /devices/me with the bearer token; best-effort outcomes', async () => {
    const calls: { url: string; method: string; auth: string | undefined }[] = [];
    const reply = (status: number) => async (url: string, init: { method: string; headers: Record<string, string> }) => {
      calls.push({ url, method: init.method, auth: init.headers.Authorization });
      return new Response(status === 204 ? null : JSON.stringify(status < 300 ? { revoked: true } : { error: { code: 'x', message: 'x' } }), { status });
    };
    const mk = (f: unknown) => new BridgeClient('https://box', 'tok-1', f as never);
    expect(await mk(reply(200)).revokeSelf()).toBe('revoked');
    expect(calls[0]).toEqual({ url: 'https://box/devices/me', method: 'DELETE', auth: 'Bearer tok-1' });
    expect(await mk(reply(204)).revokeSelf()).toBe('revoked');
    expect(await mk(reply(401)).revokeSelf()).toBe('revoked');
    expect(await mk(reply(404)).revokeSelf()).toBe('unsupported');
    expect(await mk(reply(405)).revokeSelf()).toBe('unsupported');
    expect(await mk(reply(502)).revokeSelf()).toBe('failed');
    expect(
      await mk(async () => {
        throw new TypeError('Network request failed');
      }).revokeSelf(),
    ).toBe('failed');
  });

  it('sends the device token and parses sessions', async () => {
    const f = fakeFetch(() => json({ data: [{ id: 's1', title: 't' }], has_more: false }));
    const c = new BridgeClient('https://b', 'tok', f.fn);
    const { sessions } = await c.listSessions();
    expect(sessions[0].id).toBe('s1');
    expect(f.calls[0].url).toBe('https://b/sessions?limit=50&offset=0');
    expect(f.calls[0].init.headers.Authorization).toBe('Bearer tok');
  });

  it('pair posts the code without auth', async () => {
    const f = fakeFetch(() => json({ token: 'devtok', device_id: 3, user: 'alice' }));
    const c = new BridgeClient('https://b', null, f.fn);
    expect(await c.pair(' 123456 ', 'Pixel')).toEqual({ token: 'devtok', user: 'alice', deviceId: '3' });
    expect(f.calls[0].init.headers.Authorization).toBeUndefined();
    expect(JSON.parse(f.calls[0].init.body)).toEqual({ code: '123456', device_name: 'Pixel' });
  });

  it('maps 401 to an auth error', async () => {
    const f = fakeFetch(() => json({ detail: 'revoked' }, 401));
    const c = new BridgeClient('https://b', 'tok', f.fn);
    await expect(c.listSessions()).rejects.toMatchObject({ code: 'unauthorized', message: 'revoked' });
  });

  it('maps fetch failure to a network error', async () => {
    const f = fakeFetch(() => {
      throw new TypeError('Network request failed');
    });
    const c = new BridgeClient('https://b', 'tok', f.fn);
    const err = await c.health().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('network');
  });

  it('streams SSE events split across chunks, then ends', async () => {
    const wire =
      'event: run.started\ndata: {"run_id":"r","seq":1}\n\n' +
      'event: assistant.delta\ndata: {"run_id":"r","seq":2,"message_id":"m","delta":"Hi"}\n\n' +
      ': keepalive\n\n' +
      'event: done\ndata: {}\n\n';
    const f = fakeFetch(() => sseResponse([wire.slice(0, 30), wire.slice(30, 77), wire.slice(77)]));
    const c = new BridgeClient('https://b', 'tok', f.fn);
    const events: ChatEvent[] = [];
    await c.sendMessage('s 1', 'hello', (e) => events.push(e), new AbortController().signal);
    expect(events.map((e) => e.kind)).toEqual(['run.started', 'delta', 'end']);
    expect(f.calls[0].url).toBe('https://b/sessions/s%201/messages');
    expect(JSON.parse(f.calls[0].init.body)).toEqual({ message: 'hello' });
    expect(f.calls[0].init.headers.Accept).toBe('text/event-stream');
  });

  it('W2-A2/S4: attachments and toolsets go in the body only when non-empty', async () => {
    const wire = 'event: done\ndata: {}\n\n';
    const f = fakeFetch(() => sseResponse([wire]));
    const c = new BridgeClient('https://b', 'tok', f.fn);
    const sig = new AbortController().signal;
    await c.sendMessage('s', '', () => {}, sig, { attachments: ['u1', 'u2'] });
    await c.sendMessage('s', 'hi', () => {}, sig, { toolsets: ['web'] });
    await c.sendMessage('s', 'hi', () => {}, sig, { attachments: [], toolsets: [] });
    expect(f.calls.map((x) => JSON.parse(x.init.body))).toEqual([
      { message: '', attachments: ['u1', 'u2'] },
      { message: 'hi', toolsets: ['web'] },
      { message: 'hi' },
    ]);
    expect(c.authHeaders()).toMatchObject({ Authorization: 'Bearer tok' });
  });

  it('a stream that closes mid-reply (no terminal event) is an interruption, not a silent done', async () => {
    const f = fakeFetch(() => sseResponse(['event: assistant.delta\ndata: {"delta":"x"}\n\n']));
    const c = new BridgeClient('https://b', 'tok', f.fn);
    const kinds: string[] = [];
    const err = await c.sendMessage('s', 'x', (e) => kinds.push(e.kind), new AbortController().signal).catch((e) => e);
    expect(kinds).toEqual(['delta']);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('interrupted');
  });

  it('still synthesizes end when the run completed but `done` never came', async () => {
    const f = fakeFetch(() => sseResponse(['event: assistant.delta\ndata: {"delta":"x"}\n\n', 'event: run.completed\ndata: {"seq":2}\n\n']));
    const c = new BridgeClient('https://b', 'tok', f.fn);
    const kinds: string[] = [];
    await c.sendMessage('s', 'x', (e) => kinds.push(e.kind), new AbortController().signal);
    expect(kinds).toEqual(['delta', 'run.done', 'end']);
  });

  it('returns quietly when aborted mid-stream', async () => {
    const ctrl = new AbortController();
    // The fake fetch does nothing on abort; the client must unblock itself.
    const f = fakeFetch(() => sseResponse(['event: assistant.delta\ndata: {"delta":"x"}\n\n'], { hang: true }));
    const c = new BridgeClient('https://b', 'tok', f.fn);
    const kinds: string[] = [];
    const p = c.sendMessage('s', 'x', (e) => {
      kinds.push(e.kind);
      ctrl.abort();
    }, ctrl.signal);
    await expect(p).resolves.toBeUndefined();
    expect(kinds).toEqual(['delta']);
  });
});

/**
 * Read watchdog (fix-stuck-busy). The bridge writes `: keepalive` after
 * BRIDGE_KEEPALIVE_MS of silence, so a reply stream that delivers no bytes at all
 * for STREAM_IDLE_MS is a half-open socket: read() would never resolve and never
 * throw, and the chat stayed busy forever. It must surface 'interrupted' (which
 * resumes), never return quietly as if aborted.
 */
describe('read watchdog', () => {
  /** A body whose read() never settles, not even on cancel(): the worst half-open socket. */
  function silentBody() {
    const seen = { cancelled: false, reads: 0 };
    const reader = {
      read: () => {
        seen.reads++;
        return new Promise<never>(() => {});
      },
      cancel: async () => {
        seen.cancelled = true;
      },
      releaseLock: () => {},
    };
    const res = {
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream' },
      body: { getReader: () => reader },
    } as unknown as Response;
    return { res, seen };
  }

  /** The outcome of `p` so far, without awaiting it: pending, resolved, or the error's code. */
  function track(p: Promise<unknown>) {
    const out: { state: 'pending' | 'resolved' | 'rejected'; code?: string } = { state: 'pending' };
    p.then(
      () => (out.state = 'resolved'),
      (e) => {
        out.state = 'rejected';
        out.code = e instanceof ApiError ? e.code : String(e);
      },
    );
    return out;
  }

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('the window is three bridge keepalive intervals', () => {
    expect(BRIDGE_KEEPALIVE_MS).toBe(10_000);
    expect(STREAM_IDLE_MS).toBe(3 * BRIDGE_KEEPALIVE_MS);
  });

  it('a body that sends no bytes at all for STREAM_IDLE_MS surfaces interrupted, and the request is aborted', async () => {
    const { res, seen } = silentBody();
    let fetchSignal: AbortSignal | undefined;
    const f = fakeFetch((_url, init) => {
      fetchSignal = init.signal;
      return res;
    });
    const c = new BridgeClient('https://b', 'tok', f.fn);
    const caller = new AbortController();
    const out = track(c.sendMessage('s', 'x', () => {}, caller.signal));
    await jest.advanceTimersByTimeAsync(STREAM_IDLE_MS - 1);
    expect(out.state).toBe('pending');
    await jest.advanceTimersByTimeAsync(1);
    expect(out).toEqual({ state: 'rejected', code: 'interrupted' });
    // The dead request is torn down, without looking like the caller aborted it.
    expect(fetchSignal?.aborted).toBe(true);
    expect(seen.cancelled).toBe(true);
    expect(caller.signal.aborted).toBe(false);
  });

  it('the same on a resume stream', async () => {
    const { res } = silentBody();
    const c = new BridgeClient('https://b', 'tok', fakeFetch(() => res).fn);
    const out = track(c.resumeStream('s', 'r1', 4, () => {}, new AbortController().signal));
    await jest.advanceTimersByTimeAsync(STREAM_IDLE_MS);
    expect(out).toEqual({ state: 'rejected', code: 'interrupted' });
  });

  it('a healthy slow turn that only sends keepalives every 10 s for 60 s is not killed', async () => {
    const enc = new TextEncoder();
    // Bytes the parser throws away (`: keepalive`) still prove the socket is alive.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('event: run.started\ndata: {"run_id":"r","seq":1}\n\n'));
        for (let t = BRIDGE_KEEPALIVE_MS; t <= 60_000; t += BRIDGE_KEEPALIVE_MS) {
          setTimeout(() => controller.enqueue(enc.encode(': keepalive\n\n')), t);
        }
        setTimeout(() => {
          controller.enqueue(enc.encode('event: assistant.delta\ndata: {"run_id":"r","seq":2,"message_id":"m","delta":"done"}\n\n'));
          controller.enqueue(enc.encode('event: done\ndata: {}\n\n'));
          controller.close();
        }, 65_000);
      },
    });
    const res = new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    const c = new BridgeClient('https://b', 'tok', fakeFetch(() => res).fn);
    const kinds: string[] = [];
    const out = track(c.sendMessage('s', 'x', (e) => kinds.push(e.kind), new AbortController().signal));
    await jest.advanceTimersByTimeAsync(64_000);
    expect(out.state).toBe('pending'); // 64 s in, no event since 0 s, still reading
    await jest.advanceTimersByTimeAsync(1_000);
    expect(out.state).toBe('resolved');
    expect(kinds).toEqual(['run.started', 'delta', 'end']);
  });

  it('a caller abort during the silence still returns quietly (not interrupted)', async () => {
    const { res } = silentBody();
    const c = new BridgeClient('https://b', 'tok', fakeFetch(() => res).fn);
    const caller = new AbortController();
    const out = track(c.sendMessage('s', 'x', () => {}, caller.signal));
    await jest.advanceTimersByTimeAsync(5_000);
    caller.abort();
    await jest.advanceTimersByTimeAsync(0); // at once: not after the watchdog window
    expect(out.state).toBe('resolved');
  });
});

/**
 * P2-3 (external review): a JSON request's deadline must cover the body, not end
 * when the response headers arrive. A server (or proxy) that sends headers and
 * then stalls the body used to leave /health and every other JSON call pending
 * forever. Covered for every JSON helper: BridgeClient.request, JobsApi, InboxClient.
 *
 * Two fake bodies: one that rejects when the request's signal aborts (what a
 * conforming fetch does) and one that ignores the signal entirely (the worst case;
 * how expo/fetch on Android behaves here is unproven until a device run).
 */
import { ApiError, BridgeClient } from '../api';
import { InboxClient } from '../inbox';
import { JobsApi } from '../jobs';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../AppContext', () => ({ useApp: () => ({ creds: null }) }));

type BodyMode = 'honours-abort' | 'ignores-abort';

/** Headers arrive at once (200, JSON); the body never finishes. */
function stalledBodyFetch(mode: BodyMode, status = 200) {
  const state = { textCalls: 0 };
  const fn = jest.fn(async (_url: string, init: { signal?: AbortSignal }) => {
    const pending = () =>
      new Promise<string>((_resolve, reject) => {
        state.textCalls += 1;
        if (mode === 'honours-abort') {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }
      });
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      text: pending,
      json: () => pending().then((t) => JSON.parse(t)),
    };
  });
  return { fn: fn as any, state };
}

async function settle<T>(p: Promise<T>, ms: number): Promise<{ value?: T; error?: unknown; pending: boolean }> {
  const out: { value?: T; error?: unknown; pending: boolean } = { pending: true };
  p.then(
    (v) => Object.assign(out, { value: v, pending: false }),
    (e) => Object.assign(out, { error: e, pending: false }),
  );
  await jest.advanceTimersByTimeAsync(ms);
  return out;
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe.each<BodyMode>(['honours-abort', 'ignores-abort'])('stalled JSON body (%s)', (mode) => {
  it('BridgeClient.health() times out at 5 s even though headers arrived', async () => {
    const f = stalledBodyFetch(mode);
    const c = new BridgeClient('https://b', 't', f.fn);
    const early = await settle(c.health(), 4_900);
    expect(early.pending).toBe(true);
    await jest.advanceTimersByTimeAsync(200);
    const r = early;
    expect(f.state.textCalls).toBe(1);
    expect(r.pending).toBe(false);
    expect(r.error).toBeInstanceOf(ApiError);
    expect((r.error as ApiError).code).toBe('network');
    expect((r.error as ApiError).message).toBe('Request timed out');
  });

  it('BridgeClient.request() honours a custom timeoutMs through the body', async () => {
    const f = stalledBodyFetch(mode);
    const c = new BridgeClient('https://b', 't', f.fn);
    const r = await settle(c.request('/sessions', { timeoutMs: 1_000 }), 1_001);
    expect(r.pending).toBe(false);
    expect((r.error as ApiError).message).toBe('Request timed out');
  });

  it('a stalled ERROR body (500) also ends at the deadline, keeping the status', async () => {
    const f = stalledBodyFetch(mode, 500);
    const c = new BridgeClient('https://b', 't', f.fn);
    const r = await settle(c.request('/sessions', { timeoutMs: 1_000 }), 1_001);
    expect(r.pending).toBe(false);
    expect(r.error).toBeInstanceOf(ApiError);
    expect((r.error as ApiError).status).toBe(500);
  });

  it('JobsApi times out at 15 s through the body', async () => {
    const f = stalledBodyFetch(mode);
    const api = new JobsApi('https://b', 't', f.fn);
    const early = await settle(api.list(), 14_900);
    expect(early.pending).toBe(true);
    await jest.advanceTimersByTimeAsync(200);
    expect(early.pending).toBe(false);
    expect((early.error as ApiError).message).toBe('Request timed out');
  });

  it('InboxClient times out at 15 s through the body', async () => {
    const f = stalledBodyFetch(mode);
    const inbox = new InboxClient('https://b', 't', f.fn);
    const early = await settle(inbox.list(), 14_900);
    expect(early.pending).toBe(true);
    await jest.advanceTimersByTimeAsync(200);
    expect(early.pending).toBe(false);
    expect((early.error as ApiError).message).toBe('Request timed out');
  });
});

describe('body deadline does not break normal replies', () => {
  it('a body that arrives just before the deadline is returned, and the timer is cleared', async () => {
    const fn = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      text: () => new Promise<string>((resolve) => setTimeout(() => resolve('{"ok":true}'), 900)),
    }));
    const c = new BridgeClient('https://b', 't', fn as any);
    const r = await settle(c.request('/x', { timeoutMs: 1_000 }), 950);
    expect(r).toEqual({ value: { ok: true }, pending: false });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('JobsApi: a caller abort during the body still rejects', async () => {
    const f = stalledBodyFetch('ignores-abort');
    const api = new JobsApi('https://b', 't', f.fn);
    const outer = new AbortController();
    const p = (api as any).request('/jobs', { signal: outer.signal }) as Promise<unknown>;
    const early = await settle(p, 10);
    expect(early.pending).toBe(true);
    outer.abort();
    await jest.advanceTimersByTimeAsync(1);
    expect(early.pending).toBe(false);
    expect(early.error).toBeInstanceOf(ApiError);
  });
});

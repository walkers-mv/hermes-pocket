import { ApiError, BridgeClient } from '../api';
import type { ChatEvent } from '../protocol';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

type Call = { url: string; init: any };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function client(handler: (url: string, init: any) => Response) {
  const calls: Call[] = [];
  const fn = jest.fn(async (url: string, init: any) => {
    calls.push({ url, init });
    return handler(url, init);
  });
  return { c: new BridgeClient('https://box', 'tok', fn as any), calls };
}

const path = (c: Call) => c.url.replace('https://box', '');

describe('S2 command calls', () => {
  it('GET /skills, /models and /sessions/{id}/model|usage parse the bridge shapes', async () => {
    const { c, calls } = client((url) => {
      if (url.endsWith('/skills')) return json({ object: 'list', data: [{ name: 'weather', description: 'Forecast', category: 'home' }, { bad: 1 }] });
      if (url.endsWith('/models'))
        return json({
          object: 'list',
          data: [
            { id: 'hermes-agent', root: 'deepseek-v4.1-flash', default: true },
            { id: 'glm-5.3-flash', root: null, default: false },
          ],
          selectable: { available: true, reason: null },
        });
      if (url.endsWith('/model')) return json({ session_id: 's1', model: 'glm-5.3-flash' });
      return json({
        session_id: 's1',
        session: { model: 'deepseek', input_tokens: 1200, estimated_cost_usd: 0.0123, junk: { nested: 1 } },
        model_choice: 'glm-5.3-flash',
        last_run: { run_id: 'run_1', status: 'completed', usage: { input_tokens: 10, output_tokens: 5, note: 'x' } },
      });
    });
    expect(await c.skills()).toEqual([{ name: 'weather', description: 'Forecast', category: 'home' }]);
    const m = await c.models();
    expect(m.models).toEqual([
      { id: 'hermes-agent', root: 'deepseek-v4.1-flash', isDefault: true, provider: null, price: null, priceStatus: 'unknown', priceNote: null },
      { id: 'glm-5.3-flash', root: null, isDefault: false, provider: null, price: null, priceStatus: 'unknown', priceNote: null },
    ]);
    expect(m.pricing).toBeNull();
    expect(m.selectable).toEqual({ available: true, reason: null });
    expect(await c.sessionModel('s1')).toBe('glm-5.3-flash');
    const u = await c.usage('s1');
    expect(u.session).toEqual({ model: 'deepseek', input_tokens: 1200, estimated_cost_usd: 0.0123 });
    expect(u.lastRun).toEqual({ runId: 'run_1', status: 'completed', usage: { input_tokens: 10, output_tokens: 5 } });
    expect(calls.map(path)).toEqual(['/skills', '/models', '/sessions/s1/model', '/sessions/s1/usage']);
  });

  it('POST /sessions/{id}/model sends {model}, null clears', async () => {
    const { c, calls } = client((_u, init) => json({ session_id: 's1', model: JSON.parse(init.body).model }));
    expect(await c.setSessionModel('s1', 'glm-5.2')).toBe('glm-5.2');
    expect(await c.setSessionModel('s1', null)).toBeNull();
    expect(calls.map((x) => [x.init.method, JSON.parse(x.init.body)])).toEqual([
      ['POST', { model: 'glm-5.2' }],
      ['POST', { model: null }],
    ]);
  });

  it('undo, fork and branch hit the S2 routes and parse their replies', async () => {
    const { c, calls } = client((url) => {
      if (url.endsWith('/undo')) return json({ object: 'hermes.session.rewind', session_id: 's1', rewound_count: 2 });
      if (url.endsWith('/fork')) return json({ object: 'hermes.session', session: { id: 'fork1', title: 'Copy' } }, 201);
      return json(
        {
          object: 'hermes.session',
          session: { id: 'fork2', title: null },
          branched_from: { session_id: 's1', message_id: 7 },
          rewind: { rewound_count: 2, target_message: { id: 12, role: 'user', content: 'what about tuesday' } },
        },
        201,
      );
    });
    expect(await c.undo('s1')).toEqual({ rewoundCount: 2 });
    expect((await c.fork('s1')).id).toBe('fork1');
    const b = await c.branch('s1', 7);
    expect(b.session.id).toBe('fork2');
    expect(b.cutText).toBe('what about tuesday');
    expect(calls.map(path)).toEqual(['/sessions/s1/undo', '/sessions/s1/fork', '/sessions/s1/branch']);
    expect(JSON.parse(calls[2].init.body)).toEqual({ message_id: 7 });
  });

  it('compress: in place keeps the id; a rotation reports the new one', async () => {
    let rotate = false;
    const { c } = client(() =>
      json(
        rotate
          ? { compressed: true, session_id: 's1_c', previous_session_id: 's1', rotated: true, in_place: false, messages_before: 30, messages_after: 16 }
          : { compressed: true, session_id: 's1', previous_session_id: 's1', rotated: false, in_place: true, messages_before: 4, messages_after: 1 },
      ),
    );
    expect(await c.compress('s1')).toEqual({ compressed: true, sessionId: 's1', rotated: false, messagesBefore: 4, messagesAfter: 1 });
    rotate = true;
    expect(await c.compress('s1')).toEqual({ compressed: true, sessionId: 's1_c', rotated: true, messagesBefore: 30, messagesAfter: 16 });
  });

  it('errors carry the bridge code: 409 session_rotated has the session to follow', async () => {
    const { c } = client(() =>
      json({ error: { code: 'session_rotated', session_id: 's1_c', message: 'this chat was compressed into a new session; use session_id' } }, 409),
    );
    const e = await c.undo('s1').catch((x) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e.status).toBe(409);
    expect(e.serverCode).toBe('session_rotated');
    expect(e.info.sessionId).toBe('s1_c');
    expect(e.isAuth).toBe(false);
  });

  it('501 command_unavailable keeps the reason as the message', async () => {
    const reason = 'Hermes has no session rewind route (S1 patch not applied)';
    const { c } = client(() => json({ error: { code: 'command_unavailable', command: 'undo', message: reason } }, 501));
    const e = await c.undo('s1').catch((x) => x);
    expect(e.serverCode).toBe('command_unavailable');
    expect(e.message).toBe(reason);
  });

  it('/retry streams like a send, from POST /sessions/{id}/retry', async () => {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(enc.encode('event: run.started\ndata: {"run_id":"r1","seq":1}\n\n'));
        ctl.enqueue(enc.encode('event: assistant.delta\ndata: {"run_id":"r1","seq":2,"message_id":"m","delta":"hi"}\n\n'));
        ctl.enqueue(enc.encode('event: done\ndata: {}\n\n'));
        ctl.close();
      },
    });
    const { c, calls } = client(() => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    const events: ChatEvent[] = [];
    await c.retryTurn('s1', (e) => events.push(e), new AbortController().signal);
    expect(path(calls[0])).toBe('/sessions/s1/retry');
    expect(calls[0].init.method).toBe('POST');
    expect(events.map((e) => e.kind)).toEqual(['run.started', 'delta', 'end']);
  });

  it('/retry failing after the rewind returns the text for the composer', async () => {
    const { c } = client(() =>
      json({ error: { code: 'upstream_unreachable', message: 'x', rewound: true, message_text: 'my question' } }, 502),
    );
    const e = await c.retryTurn('s1', () => {}, new AbortController().signal).catch((x) => x);
    expect(e.info).toEqual({ code: 'upstream_unreachable', rewound: true, messageText: 'my question' });
  });
});

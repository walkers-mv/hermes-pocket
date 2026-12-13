import { ApiError } from '../../api';
import { _resetForTests, KEEP, MAX_AGE_S, toBody, uploadPending } from '../upload';

const NOW = 1_800_000_000;

function report(i: number, over: Record<string, unknown> = {}) {
  return {
    name: `crash-${String(i).padStart(13, '0')}-AAAAAAAAAAAAAAA${i % 10}.json`,
    json: JSON.stringify({
      v: 1, id: `id${String(i).padStart(14, '0')}`, kind: 'native', occurred_at: NOW - 1000 + i, app_version: '1.11.3',
      version_code: 16, thread: 'pool-6-thread-1', exception: 'java.lang.IllegalStateException', message: 'm', stack: 'at a(F.kt:1)', ...over,
    }),
  };
}

function nativeWith(files: { name: string; json: string }[]) {
  const disk = new Map(files.map((f) => [f.name, f.json]));
  return {
    disk,
    list: jest.fn(async () => [...disk.entries()].sort().map(([name, json]) => ({ name, json }))),
    remove: jest.fn(async (n: string) => disk.delete(n)),
  };
}

function client(handler: (body: unknown) => unknown = () => ({ stored: true })) {
  return { request: jest.fn(async (_p: string, init?: { body?: unknown }) => handler(init?.body)) };
}

beforeEach(() => _resetForTests());

it('uploads each report and deletes it on 2xx', async () => {
  const n = nativeWith([report(1), report(2)]);
  const c = client();
  expect(await uploadPending(c, n, NOW)).toEqual({ sent: 2, dropped: 0, kept: 0 });
  expect(n.disk.size).toBe(0);
  expect(c.request).toHaveBeenCalledWith('/diagnostics/crash', expect.objectContaining({ method: 'POST' }));
  const body = c.request.mock.calls[0][1]!.body as Record<string, unknown>;
  expect(body).toEqual({
    id: 'id00000000000001', kind: 'native', app_version: '1.11.3', version_code: 16, thread: 'pool-6-thread-1',
    exception: 'java.lang.IllegalStateException', message: 'm', stack: 'at a(F.kt:1)', occurred_at: NOW - 999,
  });
});

it('offline / 5xx: keeps every file and stops (retried on the next start or foreground)', async () => {
  const n = nativeWith([report(1), report(2), report(3)]);
  let calls = 0;
  const c = client(() => {
    calls++;
    if (calls === 2) throw new ApiError('down', null, 'network');
    return {};
  });
  expect(await uploadPending(c, n, NOW)).toEqual({ sent: 1, dropped: 0, kept: 2 });
  expect(n.disk.size).toBe(2);
  expect(c.request).toHaveBeenCalledTimes(2);
  // next time it goes through
  expect(await uploadPending(client(), n, NOW)).toEqual({ sent: 2, dropped: 0, kept: 0 });
  expect(n.disk.size).toBe(0);
});

it('an old bridge (404) and 401 keep the files too', async () => {
  for (const err of [new ApiError('nf', 404, 'not_found'), new ApiError('auth', 401, 'unauthorized')]) {
    _resetForTests();
    const n = nativeWith([report(1)]);
    expect(await uploadPending(client(() => { throw err; }), n, NOW)).toEqual({ sent: 0, dropped: 0, kept: 1 });
    expect(n.disk.size).toBe(1);
  }
});

it('a permanent refusal (400, 413) drops that file and goes on', async () => {
  const n = nativeWith([report(1), report(2)]);
  let calls = 0;
  const c = client(() => {
    if (++calls === 1) throw new ApiError('big', 413, 'http');
    return {};
  });
  expect(await uploadPending(c, n, NOW)).toEqual({ sent: 1, dropped: 1, kept: 0 });
  expect(n.disk.size).toBe(0);
});

it('drops reports older than 14 days and unreadable files without sending them', async () => {
  const n = nativeWith([report(1, { occurred_at: NOW - MAX_AGE_S - 1 }), { name: 'crash-0000000000009-BBBBBBBBBBBBBBBB.json', json: '{half' }, report(3)]);
  const c = client();
  expect(await uploadPending(c, n, NOW)).toEqual({ sent: 1, dropped: 2, kept: 0 });
  expect(c.request).toHaveBeenCalledTimes(1);
});

it('keeps at most 20: the oldest beyond that are dropped, not sent', async () => {
  const n = nativeWith(Array.from({ length: KEEP + 5 }, (_, i) => report(i + 1)));
  const c = client();
  expect(await uploadPending(c, n, NOW)).toEqual({ sent: KEEP, dropped: 5, kept: 0 });
  const sentIds = c.request.mock.calls.map((call) => (call[1]!.body as { id: string }).id);
  expect(sentIds[0]).toBe('id00000000000006');
});

it('single-flight: overlapping calls share one pass', async () => {
  const n = nativeWith([report(1)]);
  const c = client();
  const [a, b] = await Promise.all([uploadPending(c, n, NOW), uploadPending(c, n, NOW)]);
  expect(a).toBe(b);
  expect(c.request).toHaveBeenCalledTimes(1);
});

it('without the native module it does nothing', async () => {
  const c = client();
  expect(await uploadPending(c, null, NOW)).toEqual({ sent: 0, dropped: 0, kept: 0 });
  expect(c.request).not.toHaveBeenCalled();
});

it('toBody rejects non-reports', () => {
  expect(toBody('[]')).toBeNull();
  expect(toBody(JSON.stringify({ kind: 'anr', occurred_at: 1, exception: 'E' }))).toBeNull();
  expect(toBody(JSON.stringify({ kind: 'js', exception: 'E' }))).toBeNull();
  expect(toBody(JSON.stringify({ kind: 'js', occurred_at: 5, exception: 'E' }))).toEqual({
    kind: 'js', app_version: 'unknown', exception: 'E', message: '', stack: '', occurred_at: 5,
  });
});

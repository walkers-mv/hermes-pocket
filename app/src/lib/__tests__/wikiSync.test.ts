/**
 * Wave 2 reconcile loop: fetch → persist → arm() on the hermes-alarms module (mocked here
 * at its native lookup, exactly the contract's TS interface), the D21 explainer trigger,
 * offline / 503 leave the armed set alone, coalescing, unpair cancels, the background job.
 * No task text in console.* (spy).
 */
import { ApiError } from '../api';
import type { Alarms, ArmItem } from '../alarms';
import * as bg from '../wikiBackground';
import { tasksPath } from '../wikiReconcile';
import { alarmsLate, resetWikiSyncForTesting, wikiSync } from '../wikiSync';

const SECRET = 'SECRET_TODO_text';
type MockAlarms = jest.Mocked<Alarms>;
let mockAlarms: MockAlarms | null;
// lib/alarms.ts comes from lane wiki-alarms (virtual until merged; relative path: see AGENTS memory).
// Factories run at (hoisted) import time, so they hold their own state; tests read it via jest.requireMock.
jest.mock('../alarms', () => ({ alarms: { supported: true, arm: jest.fn(async () => ({ armed: 0, exact: true })) } }), { virtual: true });
const mockStore = new Map<string, unknown>();
jest.mock('../cache', () => ({
  cache: {
    wiki: (k: string) => (mockStore.has(k) ? JSON.parse(JSON.stringify(mockStore.get(k))) : null),
    setWiki: (k: string, v: unknown) => mockStore.set(k, JSON.parse(JSON.stringify(v))),
    forgetWiki: (k: string) => mockStore.delete(k),
  },
}));
const mockCreds = { current: null as unknown };
jest.mock('../auth', () => ({ loadCredentials: async () => mockCreds.current }));
// 28 Nov 2026 15:00 UTC; every date below is well clear of any zone's midnight edge.
const NOW = Date.UTC(2026, 10, 28, 15);
const key = (n: number) => `tk_${n.toString(16).padStart(16, '0')}`;
const wire = (n: number, extra: Record<string, unknown> = {}) => ({
  key: key(n),
  page_id: 'pg_house',
  page_title: 'House',
  root: 'notes',
  scope: 'personal',
  text: `${SECRET} ${n}`,
  done: false,
  date: null,
  time: null,
  alarm: false,
  every: null,
  indent: 0,
  ...extra,
});

function fakeAlarms(exact: boolean, notif: boolean = true) {
  const m = {
    supported: true,
    arm: jest.fn(async (items: ArmItem[]) => ({ armed: items.length, exact })),
    cancelAll: jest.fn(async () => undefined),
    armedKeys: jest.fn(async () => []),
    canScheduleExact: jest.fn(async () => exact),
    openExactAlarmSettings: jest.fn(async () => undefined),
    startupError: jest.fn(async () => null),
    notificationsEnabled: jest.fn(async () => notif),
    notShown: jest.fn(async () => ({ count: 0, lastAt: null })),
    clearNotShown: jest.fn(async () => undefined),
    openNotificationSettings: jest.fn(async () => undefined),
  };
  return m as unknown as MockAlarms;
}
/** The wrapper wikiSync arms through (wikiBackground injects the real one at app start). */
function setAlarms(a: MockAlarms | null) {
  mockAlarms = a;
  resetWikiSyncForTesting(() => NOW, a);
}
const client = (items: unknown[] | (() => Promise<unknown>)) => ({
  request: jest.fn(typeof items === 'function' ? items : async () => ({ items, count: items.length, warnings: 0 })),
});

let spies: jest.SpyInstance[] = [];
beforeEach(() => {
  mockStore.clear();
  setAlarms(fakeAlarms(true));
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => jest.spyOn(console, k));
});
afterEach(() => {
  expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain(SECRET);
  jest.restoreAllMocks();
});

it('fetches the shared list, persists it, and arms the whole set via the module', async () => {
  const c = client([wire(1, { date: '2026-12-02', time: '09:00', alarm: true }), wire(2, { date: '2026-12-02' }), wire(3)]);
  await wikiSync.reconcile(c);
  expect(c.request).toHaveBeenCalledWith(tasksPath(NOW));
  expect(mockAlarms!.arm).toHaveBeenCalledTimes(1);
  const set = mockAlarms!.arm.mock.calls[0][0] as ArmItem[];
  expect(set.map((i) => [i.kind, i.key])).toEqual([
    ['digest', 'dg_2026-12-02'],
    ['alarm', key(1)],
  ]);
  const s = wikiSync.state();
  expect(s.tasks?.value).toHaveLength(3); // undated stays in the list for the agenda
  expect(s.tasks?.syncedAt).toBe(NOW / 1000);
  expect(s.exact).toBe(true);
  expect(s.timed).toBe(true);
  expect(s.explainer).toBe(false);
  expect(mockStore.get('tasks:v1')).toEqual(s.tasks);
});

it('D21 explainer: first timed todo with exact off → shown once; the banner stays', async () => {
  setAlarms(fakeAlarms(false));
  await wikiSync.reconcile(client([wire(1, { date: '2026-12-02', time: '09:00' })]));
  expect(wikiSync.state().explainer).toBe(true);
  expect(alarmsLate(wikiSync.state())).toBe(true);
  wikiSync.dismissExplainer();
  expect(wikiSync.state().explainer).toBe(false);
  // A later reconcile (even after a restart) doesn't show it again; the banner state persists.
  resetWikiSyncForTesting(() => NOW, mockAlarms);
  expect(alarmsLate(wikiSync.state())).toBe(true);
  await wikiSync.reconcile(client([wire(1, { date: '2026-12-02', time: '09:00' })]));
  expect(wikiSync.state().explainer).toBe(false);
  expect(alarmsLate(wikiSync.state())).toBe(true);
});

it('no explainer for date-only todos (digests need no exact alarm) or when exact is on', async () => {
  setAlarms(fakeAlarms(false));
  await wikiSync.reconcile(client([wire(1, { date: '2026-12-02' }), wire(2)]));
  expect(wikiSync.state().explainer).toBe(false);
  expect(alarmsLate(wikiSync.state())).toBe(false);
  setAlarms(fakeAlarms(true));
  await wikiSync.reconcile(client([wire(1, { date: '2026-12-02', time: '10:00' })]));
  expect(wikiSync.state().explainer).toBe(false);
});

it('refreshExact: granting in Settings clears the banner without a refetch', async () => {
  setAlarms(fakeAlarms(false));
  await wikiSync.reconcile(client([wire(1, { date: '2026-12-02', time: '09:00' })]));
  expect(alarmsLate(wikiSync.state())).toBe(true);
  mockAlarms!.canScheduleExact.mockResolvedValue(true);
  await wikiSync.refreshExact();
  expect(alarmsLate(wikiSync.state())).toBe(false);
});

it('offline / network error: nothing armed or cancelled, the old list kept, error is status text', async () => {
  await wikiSync.reconcile(client([wire(1, { date: '2026-12-02', time: '09:00' })]));
  const before = wikiSync.state().tasks;
  const failing = client(async () => {
    throw new ApiError('Network request failed', null, 'network');
  });
  await expect(wikiSync.reconcile(failing)).rejects.toBeInstanceOf(ApiError);
  expect(mockAlarms!.arm).toHaveBeenCalledTimes(1);
  expect(mockAlarms!.cancelAll).not.toHaveBeenCalled();
  expect(wikiSync.state().tasks).toEqual(before);
  expect(wikiSync.state().error).toBe('Network request failed');
});

it('503 (wiki off on this bridge): marked unavailable, armed set left alone', async () => {
  const c = client(async () => {
    throw new ApiError('Service Unavailable', 503, 'http');
  });
  await wikiSync.reconcile(c);
  expect(wikiSync.state().unavailable).toBe(true);
  expect(mockAlarms!.arm).not.toHaveBeenCalled();
});

it('no module on this build (wrapper.supported false): the list is still persisted for the agenda', async () => {
  setAlarms({ supported: false, arm: jest.fn() } as unknown as MockAlarms);
  await wikiSync.reconcile(client([wire(1, { date: '2026-12-02', time: '09:00' })]));
  expect(wikiSync.state().tasks?.value).toHaveLength(1);
  expect(wikiSync.state().exact).toBeNull();
  expect(wikiSync.state().explainer).toBe(false);
});

it('coalesces: calls during a run share it and cause exactly one more run', async () => {
  let release!: () => void;
  let n = 0;
  const c = client(async () => {
    n++;
    if (n === 1) await new Promise<void>((r) => (release = r));
    return { items: [] };
  });
  const a = wikiSync.reconcile(c);
  const b = wikiSync.reconcile(c);
  const d = wikiSync.reconcile(c);
  expect(wikiSync.state().running).toBe(true);
  await Promise.resolve();
  release();
  await Promise.all([a, b, d]);
  expect(n).toBe(2);
  expect(wikiSync.state().running).toBe(false);
});

it('afterSave: one reconcile 1.5 s after a burst of saves, with the registered client', async () => {
  jest.useFakeTimers();
  try {
    const c = client([]);
    wikiSync.setClient(c);
    wikiSync.afterSave();
    jest.advanceTimersByTime(1_000);
    wikiSync.afterSave();
    jest.advanceTimersByTime(1_000);
    expect(c.request).not.toHaveBeenCalled();
    jest.advanceTimersByTime(600);
    expect(c.request).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

it('markDone drops the ticked item from the persisted list', async () => {
  await wikiSync.reconcile(client([wire(1), wire(2)]));
  wikiSync.markDone(key(1));
  expect(wikiSync.state().tasks?.value.map((t) => t.key)).toEqual([key(2)]);
  expect((mockStore.get('tasks:v1') as { value: unknown[] }).value).toHaveLength(1);
});

it('forget (unpair): cancels every alarm and clears the state', async () => {
  await wikiSync.reconcile(client([wire(1, { date: '2026-12-02', time: '09:00' })]));
  await wikiSync.forget();
  expect(mockAlarms!.cancelAll).toHaveBeenCalledTimes(1);
  expect(wikiSync.state().tasks).toBeNull();
});

describe('1.11.1: background job removed', () => {
  it('wikiBackground hands wikiSync the alarms wrapper at import (app start)', async () => {
    let sync!: typeof import('../wikiSync');
    let arm!: jest.Mock;
    jest.isolateModules(() => {
      /* eslint-disable @typescript-eslint/no-require-imports */
      sync = require('../wikiSync');
      require('../wikiBackground');
      arm = require('../alarms').alarms.arm;
      /* eslint-enable @typescript-eslint/no-require-imports */
    });
    await sync.wikiSync.reconcile(client([wire(1, { date: '2026-12-02', time: '09:00' })]));
    expect(arm).toHaveBeenCalledTimes(1);
  });

  it('setBackgroundSync is a no-op that never throws', async () => {
    await expect(bg.setBackgroundSync(true)).resolves.toBeUndefined();
    await expect(bg.setBackgroundSync(false)).resolves.toBeUndefined();
  });
});

describe('P2-1: unpair while a reconcile is in flight', () => {
  /** A client whose /wiki/tasks reply waits until release(). */
  function pendingClient(items: unknown[]) {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const c = client(async () => {
      await gate;
      return { items, count: items.length, warnings: 0 };
    });
    return { c, release };
  }
  const armedKeys = () => mockAlarms!.arm.mock.calls.flatMap(([items]) => (items as ArmItem[]).map((i) => i.key));

  it('unpair then re-pair while the old /wiki/tasks reply is pending: old tasks never armed, new ones are', async () => {
    const order: string[] = [];
    mockAlarms!.arm.mockImplementation(async (items: ArmItem[]) => {
      order.push(`arm:${items.map((i) => i.key).join(',')}`);
      return { armed: items.length, exact: true };
    });
    mockAlarms!.cancelAll.mockImplementation(async () => {
      order.push('cancelAll');
    });
    const old = pendingClient([wire(1, { date: '2026-12-02', time: '09:00' })]);
    wikiSync.setClient(old.c);
    const oldRun = wikiSync.reconcile(old.c);
    await Promise.resolve();

    await wikiSync.forget(); // unpair
    const fresh = client([wire(2, { date: '2026-12-03', time: '10:00' })]);
    wikiSync.setClient(fresh); // re-pair
    const newRun = wikiSync.reconcile(fresh);

    old.release(); // the old pairing's reply lands late
    await Promise.allSettled([oldRun, newRun]);
    await new Promise((r) => setTimeout(r, 0));

    expect(armedKeys()).not.toContain(key(1));
    expect(armedKeys()).toContain(key(2));
    expect(order).toEqual(['cancelAll', `arm:${key(2)}`]);
    expect(old.c.request).toHaveBeenCalledTimes(1); // never re-run with the old client
    expect(fresh.request).toHaveBeenCalledTimes(1);
    expect(wikiSync.state().tasks?.value.map((t) => t.key)).toEqual([key(2)]);
    expect((mockStore.get('tasks:v1') as { value: { key: string }[] }).value.map((t) => t.key)).toEqual([key(2)]);
    expect(wikiSync.state().running).toBe(false);
  });

  it('unpair with no re-pair: the late reply writes nothing and arms nothing', async () => {
    const old = pendingClient([wire(1, { date: '2026-12-02', time: '09:00' })]);
    const run = wikiSync.reconcile(old.c);
    await Promise.resolve();
    await wikiSync.forget();
    mockStore.clear(); // what unpair's cache.clear() leaves
    old.release();
    await run.catch(() => undefined);
    expect(mockAlarms!.arm).not.toHaveBeenCalled();
    expect(wikiSync.state().tasks).toBeNull();
    expect(wikiSync.state().timed).toBe(false);
    expect(mockStore.has('tasks:v1')).toBe(false);
    expect(mockStore.has('alarm-state:v1')).toBe(false);
  });

  it('unpair while arm() is still running: cancelAll waits for it (the real wrapper queue), and the state is not re-set after', async () => {
    let finishArm!: () => void;
    const order: string[] = [];
    const native = {
      arm: jest.fn(async () => {
        order.push('arm:start');
        await new Promise<void>((r) => (finishArm = r));
        order.push('arm:end');
        return { armed: 1, exact: true };
      }),
      cancelAll: jest.fn(async () => {
        order.push('cancelAll');
      }),
      armedKeys: jest.fn(async () => []),
      canScheduleExact: jest.fn(async () => true),
      openExactAlarmSettings: jest.fn(async () => undefined),
    };
    const { makeAlarms } = jest.requireActual<typeof import('../alarms')>('../alarms');
    setAlarms(makeAlarms(native) as MockAlarms);
    const run = wikiSync.reconcile(client([wire(1, { date: '2026-12-02', time: '09:00' })]));
    for (let i = 0; i < 10 && !order.length; i++) await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['arm:start']);
    const gone = wikiSync.forget();
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['arm:start']); // cancelAll queued behind the in-progress arm
    finishArm();
    await Promise.all([run, gone]);
    expect(order).toEqual(['arm:start', 'arm:end', 'cancelAll']);
    expect(wikiSync.state().timed).toBe(false);
    expect(wikiSync.state().exact).toBeNull();
  });
});

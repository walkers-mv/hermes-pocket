/**
 * JS wrapper for modules/hermes-alarms: validation, the plain-object hand-off, the no-op
 * fallback (no native module in Jest), and the Alarm check items.
 */
import { alarms, ALARM_CAP, CHECK_KEYS, checkItems, isArmItem, makeAlarms, type ArmItem } from '../alarms';
import type { HermesAlarmsNative } from '../../../modules/hermes-alarms';

function fakeNative(): jest.Mocked<HermesAlarmsNative> {
  return {
    arm: jest.fn(async (items: ArmItem[]) => ({ armed: items.length, exact: true })),
    cancelAll: jest.fn(async () => {}),
    armedKeys: jest.fn(async () => ['tk_a']),
    canScheduleExact: jest.fn(async () => true),
    openExactAlarmSettings: jest.fn(async () => {}),
  };
}

const item: ArmItem = { key: 'tk_0123456789abcdef', title: 't', body: 'b', at: 1_800_000_000_000, kind: 'alarm', pageId: 'ph_x' };

test('the cap matches Plan.kt', () => {
  expect(ALARM_CAP).toBe(200);
});

test('isArmItem accepts the contract shape and rejects the rest', () => {
  expect(isArmItem(item)).toBe(true);
  expect(isArmItem({ ...item, pageId: undefined })).toBe(true);
  expect(isArmItem({ ...item, kind: 'digest' })).toBe(true);
  for (const bad of [
    null,
    'x',
    { ...item, key: '' },
    { ...item, key: 'has space' },
    { ...item, key: 'k'.repeat(129) },
    { ...item, title: 3 },
    { ...item, body: undefined },
    { ...item, at: Number.NaN },
    { ...item, at: Infinity },
    { ...item, at: -1 },
    { ...item, at: '1' },
    { ...item, kind: 'ring' },
    { ...item, pageId: 5 },
  ]) {
    expect(isArmItem(bad)).toBe(false);
  }
});

test('arm passes plain objects through, without an absent pageId or extra fields', async () => {
  const n = fakeNative();
  const a = makeAlarms(n);
  const extra = { ...item, extra: 'x' } as ArmItem;
  const { pageId: _drop, ...noPage } = item;
  await expect(a.arm([extra, { ...noPage, key: 'k2' }])).resolves.toEqual({ armed: 2, exact: true });
  expect(n.arm).toHaveBeenCalledWith([item, { ...noPage, key: 'k2' }]);
  expect(Object.keys(n.arm.mock.calls[0][0][1])).not.toContain('pageId');
});

test('arm rejects an invalid item without calling native', async () => {
  const n = fakeNative();
  await expect(makeAlarms(n).arm([item, { ...item, kind: 'nope' } as unknown as ArmItem])).rejects.toThrow('item 1');
  expect(n.arm).not.toHaveBeenCalled();
});

test('the other calls go straight through', async () => {
  const n = fakeNative();
  const a = makeAlarms(n);
  expect(a.supported).toBe(true);
  await a.cancelAll();
  await expect(a.armedKeys()).resolves.toEqual(['tk_a']);
  await expect(a.canScheduleExact()).resolves.toBe(true);
  await a.openExactAlarmSettings();
  expect(n.cancelAll).toHaveBeenCalledTimes(1);
  expect(n.openExactAlarmSettings).toHaveBeenCalledTimes(1);
});

test('without the native module everything is a safe no-op', async () => {
  expect(alarms.supported).toBe(false); // Jest has no native module
  await expect(alarms.arm([item])).resolves.toEqual({ armed: 0, exact: false });
  await expect(alarms.armedKeys()).resolves.toEqual([]);
  await expect(alarms.canScheduleExact()).resolves.toBe(false);
  await expect(alarms.cancelAll()).resolves.toBeUndefined();
  await expect(alarms.openExactAlarmSettings()).resolves.toBeUndefined();
});

test('checkItems: a reminder +2 min and an alarm +3 min, valid, no page', () => {
  const now = new Date(2026, 10, 28, 9, 58, 30).getTime();
  const [r, a] = checkItems(now);
  expect(r).toMatchObject({ key: CHECK_KEYS.reminder, kind: 'reminder', at: now + 120_000 });
  expect(a).toMatchObject({ key: CHECK_KEYS.alarm, kind: 'alarm', at: now + 180_000 });
  expect(r.body).toContain('Due 10:00');
  expect(a.body).toContain('Due 10:01');
  expect(r.body).toContain('armed 09:58');
  expect(r.pageId).toBeUndefined();
  expect([r, a].every(isArmItem)).toBe(true);
});

test('R3: notification calls go through; an older module (no functions) or a failure is safe', async () => {
  const n = {
    ...fakeNative(),
    notificationsEnabled: jest.fn(async () => false),
    notShown: jest.fn(async () => ({ count: 3, lastAt: 5 })),
    clearNotShown: jest.fn(async () => {}),
    openNotificationSettings: jest.fn(async () => {}),
  };
  const a = makeAlarms(n);
  await expect(a.notificationsEnabled()).resolves.toBe(false);
  await expect(a.notShown()).resolves.toEqual({ count: 3, lastAt: 5 });
  await a.clearNotShown();
  await a.openNotificationSettings();
  expect(n.clearNotShown).toHaveBeenCalledTimes(1);
  expect(n.openNotificationSettings).toHaveBeenCalledTimes(1);

  const old = makeAlarms(fakeNative());
  await expect(old.notificationsEnabled()).resolves.toBeNull();
  await expect(old.notShown()).resolves.toEqual({ count: 0, lastAt: null });
  await expect(old.clearNotShown()).resolves.toBeUndefined();

  const broken = makeAlarms({ ...fakeNative(), notificationsEnabled: jest.fn(async () => Promise.reject(new Error('x'))), notShown: jest.fn(async () => Promise.reject(new Error('x'))) });
  await expect(broken.notificationsEnabled()).resolves.toBeNull();
  await expect(broken.notShown()).resolves.toEqual({ count: 0, lastAt: null });

  await expect(alarms.notificationsEnabled()).resolves.toBeNull(); // no module in Jest
});

test('P2-1: native writes are serialized: cancelAll never interleaves with an arm in progress', async () => {
  const n = fakeNative();
  const order: string[] = [];
  let finish!: () => void;
  n.arm.mockImplementation(async (items: ArmItem[]) => {
    order.push('arm:start');
    await new Promise<void>((r) => (finish = r));
    order.push('arm:end');
    return { armed: items.length, exact: true };
  });
  n.cancelAll.mockImplementation(async () => {
    order.push('cancelAll');
  });
  const a = makeAlarms(n);
  const p1 = a.arm([item]);
  const p2 = a.cancelAll();
  const p3 = a.arm([item]);
  await new Promise((r) => setTimeout(r, 0));
  expect(order).toEqual(['arm:start']);
  finish();
  await p1;
  await new Promise((r) => setTimeout(r, 0));
  expect(order.slice(0, 4)).toEqual(['arm:start', 'arm:end', 'cancelAll', 'arm:start']);
  finish();
  await Promise.all([p2, p3]);
  // a failed write doesn't jam the queue
  n.arm.mockRejectedValueOnce(new Error('native'));
  await expect(a.arm([item])).rejects.toThrow('native');
  await expect(a.cancelAll()).resolves.toBeUndefined();
});

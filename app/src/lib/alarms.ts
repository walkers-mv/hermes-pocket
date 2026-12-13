/**
 * Local reminders and alarms (K16/K17): the JS half of modules/hermes-alarms. The native
 * module persists the armed set and re-arms it with no network; this file only validates
 * what goes in and gives a no-op fallback where the module doesn't exist (iOS, web, Jest).
 *
 * Item text is content: never logged.
 */
import { HermesAlarms, type ArmItem, type ArmKind, type HermesAlarmsNative } from '../../modules/hermes-alarms';

export type { ArmItem, ArmKind };

/** Must match Plan.kt. */
export const ALARM_CAP = 200;
const KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const KINDS: readonly ArmKind[] = ['reminder', 'alarm', 'digest'];

export function isArmItem(v: unknown): v is ArmItem {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.key === 'string' &&
    KEY_RE.test(o.key) &&
    typeof o.title === 'string' &&
    typeof o.body === 'string' &&
    typeof o.at === 'number' &&
    Number.isFinite(o.at) &&
    o.at >= 0 &&
    KINDS.includes(o.kind as ArmKind) &&
    (o.pageId === undefined || typeof o.pageId === 'string')
  );
}

export type Alarms = {
  supported: boolean;
  arm(items: ArmItem[]): Promise<{ armed: number; exact: boolean }>;
  cancelAll(): Promise<void>;
  armedKeys(): Promise<string[]>;
  canScheduleExact(): Promise<boolean>;
  openExactAlarmSettings(): Promise<void>;
  /** 1.11.1 diagnostics: what the module's start-up caught, or null. */
  startupError(): Promise<string | null>;
  /** R3: can reminders show? null = unknown (module call failed or an older module). */
  notificationsEnabled(): Promise<boolean | null>;
  /** R3: items that fired but could not show. Never throws. */
  notShown(): Promise<NotShown>;
  clearNotShown(): Promise<void>;
  openNotificationSettings(): Promise<void>;
};

export type NotShown = { count: number; lastAt: number | null };
const NONE: NotShown = { count: 0, lastAt: null };

export function makeAlarms(native: HermesAlarmsNative | null): Alarms {
  if (!native) {
    return {
      supported: false,
      arm: async () => ({ armed: 0, exact: false }),
      cancelAll: async () => {},
      armedKeys: async () => [],
      canScheduleExact: async () => false,
      openExactAlarmSettings: async () => {},
      startupError: async () => null,
      notificationsEnabled: async () => null,
      notShown: async () => NONE,
      clearNotShown: async () => {},
      openNotificationSettings: async () => {},
    };
  }
  // P2-1: the armed set's writes (arm replaces it, cancelAll empties it) run one at a time,
  // in call order, so unpair's cancelAll can't interleave with an arm still in progress.
  let writes: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writes.then(fn, fn);
    writes = run.catch(() => undefined);
    return run;
  };
  return {
    supported: true,
    arm: async (items) => {
      const bad = items.findIndex((i) => !isArmItem(i));
      if (bad >= 0) throw new Error(`arm: item ${bad} is not a valid ArmItem`);
      // Plain objects only: the bridge to Kotlin takes a list of maps, and an absent pageId stays absent.
      const plain = items.map(({ key, title, body, at, kind, pageId }) =>
        pageId === undefined ? { key, title, body, at, kind } : { key, title, body, at, kind, pageId },
      );
      return serial(() => native.arm(plain));
    },
    cancelAll: () => serial(() => native.cancelAll()),
    armedKeys: () => native.armedKeys(),
    canScheduleExact: () => native.canScheduleExact(),
    openExactAlarmSettings: () => native.openExactAlarmSettings(),
    startupError: async () => {
      try {
        return native.startupError ? await native.startupError() : null;
      } catch {
        return null;
      }
    },
    notificationsEnabled: async () => {
      try {
        return native.notificationsEnabled ? await native.notificationsEnabled() : null;
      } catch {
        return null;
      }
    },
    notShown: async () => {
      try {
        const n = native.notShown ? await native.notShown() : NONE;
        return { count: Number.isFinite(n?.count) ? n.count : 0, lastAt: typeof n?.lastAt === 'number' ? n.lastAt : null };
      } catch {
        return NONE;
      }
    },
    clearNotShown: async () => {
      await native.clearNotShown?.();
    },
    openNotificationSettings: async () => {
      await native.openNotificationSettings?.();
    },
  };
}

export const alarms: Alarms = makeAlarms(HermesAlarms);

// ---- Settings → Alarm check (the D21 spike on the real phone) ----

export const CHECK_KEYS = { reminder: 'check_reminder', alarm: 'check_alarm' } as const;

function hhmm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** A reminder 2 min out and an alarm 3 min out; the body says when each was due, so lateness shows. */
export function checkItems(now: number): ArmItem[] {
  const r = now + 2 * 60_000;
  const a = now + 3 * 60_000;
  return [
    {
      key: CHECK_KEYS.reminder,
      title: 'Alarm check: reminder',
      body: `Due ${hhmm(r)} (armed ${hhmm(now)}). Compare with the time it arrived.`,
      at: r,
      kind: 'reminder',
    },
    {
      key: CHECK_KEYS.alarm,
      title: 'Alarm check: alarm',
      body: `Due ${hhmm(a)} (armed ${hhmm(now)}). Compare with the time it rang.`,
      at: a,
      kind: 'alarm',
    },
  ];
}

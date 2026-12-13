/**
 * JS face of the native hermes-alarms module (Android AlarmManager). BINDING contract:
 * this file plus Plan.kt (validation). On iOS, web, Jest and any
 * build without the module, `HermesAlarms` is null; src/lib/alarms.ts is the safe wrapper.
 *
 * No network code: once armed, an item fires with no bridge, Tailscale or ntfy.
 */
import { requireOptionalNativeModule } from 'expo';

export type ArmKind = 'reminder' | 'alarm' | 'digest';

export type ArmItem = {
  /** tk_… task key, or any [A-Za-z0-9_.:-]{1,128} id. Unique within one arm() call. */
  key: string;
  title: string;
  body: string;
  /** Epoch ms: the floating wall-clock time resolved on the phone. Kept on a zone change. */
  at: number;
  kind: ArmKind;
  /** Tapping opens hermes://wiki/{pageId} (hermes://wiki when absent or invalid). */
  pageId?: string;
};

export type HermesAlarmsNative = {
  /** REPLACES the whole armed set (diff inside). Past items are not armed. */
  arm(items: ArmItem[]): Promise<{ armed: number; exact: boolean }>;
  cancelAll(): Promise<void>;
  /** Keys of the persisted armed set, nearest first. */
  armedKeys(): Promise<string[]>;
  canScheduleExact(): Promise<boolean>;
  /** 1.11.1: the start-up error recorded by OnCreate (type + message only), or null. */
  startupError?(): Promise<string | null>;
  /** R3: notifications are on for the app and none of our channels is blocked. */
  notificationsEnabled?(): Promise<boolean>;
  /** R3: items that fired while notifications were off (held, reported missed later). */
  notShown?(): Promise<{ count: number; lastAt: number | null }>;
  clearNotShown?(): Promise<void>;
  /** R3: Settings › Apps › Hermes › Notifications. */
  openNotificationSettings?(): Promise<void>;
  /** ACTION_REQUEST_SCHEDULE_EXACT_ALARM (Settings › Apps › Hermes › Alarms & reminders). */
  openExactAlarmSettings(): Promise<void>;
};

export const HermesAlarms = requireOptionalNativeModule<HermesAlarmsNative>('HermesAlarms');

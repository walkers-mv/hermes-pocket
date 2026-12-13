/**
 * Wave 2: the reconcile loop's state + runner (the pure half is ./wikiReconcile).
 *
 * One reconcile = GET /wiki/tasks (open, undated, up to +30 d) → persist the list (the
 * agenda reads it offline, "last synced …") → arm(toArmItems(list)) on the native
 * module, which replaces its armed set. Triggers: app foreground and start-up
 * (WikiSyncHost), after each wiki save (`afterSave`), and the periodic background
 * job (./wikiBackground). Runs coalesce: a request while one is in flight runs once
 * more after it, never in parallel.
 *
 * With no network, or a bridge without the wiki, nothing is re-armed or cancelled:
 * the module's own persisted copy keeps firing (offline rule). Unpair cancels all.
 * Task text is content: this file never logs, and error strings are status text only.
 */
import { useSyncExternalStore } from 'react';
import { ApiError, type BridgeClient } from './api';
import type { Alarms } from './alarms';
import { cache } from './cache';
import { errorText } from './wiki';
import { hasTimed, parseTaskItems, tasksPath, toArmItems, type TaskItem } from './wikiReconcile';
import type { Synced } from './wikiCache';

type Client = Pick<BridgeClient, 'request'>;

export type SyncState = {
  /** The last fetched todo list (epoch s), or null before the first sync on this phone. */
  tasks: Synced<TaskItem[]> | null;
  /** From the last arm()/canScheduleExact(); null = no module on this build or not asked yet. */
  exact: boolean | null;
  /** The armed set holds a reminder or an alarm (not just digests). */
  timed: boolean;
  running: boolean;
  /** Status text of the last failed sync, or null. */
  error: string | null;
  /** The wiki routes are off on this bridge (503). */
  unavailable: boolean;
  /** Show the D21 explainer now (first timed todo with exact alarms off). */
  explainer: boolean;
  /** R3: reminders can show (POST_NOTIFICATIONS + channels); null = unknown / no module. */
  notifications: boolean | null;
  /** R3: ask for notifications now (first timed todo armed while they're off). */
  notifAsk: boolean;
};

const K_TASKS = 'tasks:v1';
const K_ALARM = 'alarm-state:v1';
const K_EXPLAINED = 'alarms-explained:v1';
const K_NOTIF_ASKED = 'notif-asked:v1';

type AlarmState = { exact: boolean | null; timed: boolean };

function initial(): SyncState {
  const a = cache.wiki<AlarmState>(K_ALARM);
  return { tasks: cache.wiki<Synced<TaskItem[]>>(K_TASKS), exact: a?.exact ?? null, timed: a?.timed ?? false, running: false, error: null, unavailable: false, explainer: false, notifications: null, notifAsk: false };
}

let state: SyncState | null = null;
const listeners = new Set<() => void>();
let client: Client | null = null;
let inFlight: Promise<void> | null = null;
let again = false;
/**
 * P2-1: the pairing generation. forget() (unpair) bumps it; a reconcile started under an
 * older one never writes state or the cache, and never calls arm(), once it resumes after
 * an await. arm() is checked and queued synchronously (lib/alarms.ts serializes native
 * writes), so an arm already queued before unpair runs before its cancelAll, never after.
 */
let epoch = 0;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let now = () => Date.now();
/** The hermes-alarms wrapper (lib/alarms.ts, lane wiki-alarms), injected by ./wikiBackground; null = nothing to arm. */
let mod: Alarms | null = null;

const get = (): SyncState => (state ??= initial());
function set(patch: Partial<SyncState>) {
  state = { ...get(), ...patch };
  for (const l of listeners) l();
}

/** "Alarms may be late": a reminder/alarm is armed and exact alarms are off. */
export const alarmsLate = (s: Pick<SyncState, 'exact' | 'timed'>) => s.timed && s.exact === false;

/** R3 "Reminders can't show": a reminder/alarm is armed and notifications are off. */
export const remindersHidden = (s: Pick<SyncState, 'notifications' | 'timed'>) => s.timed && s.notifications === false;

/** Never throws: a failed read must not fail the reconcile that already armed. */
async function readNotifications(): Promise<boolean | null> {
  try {
    return mod ? await mod.notificationsEnabled() : null;
  } catch {
    return null;
  }
}

/** Android's answer to the runtime request; injected so tests don't need PermissionsAndroid. */
export type NotifRequest = () => Promise<'granted' | 'denied' | 'never_ask_again' | 'unavailable'>;
let requestNotif: NotifRequest = async () => 'unavailable';

async function armFrom(items: TaskItem[], ep: number): Promise<void> {
  const list = toArmItems(items, now());
  const timed = hasTimed(list);
  let exact: boolean | null = null;
  if (ep !== epoch) return;
  if (mod) exact = (await mod.arm(list)).exact;
  if (ep !== epoch) return;
  cache.setWiki(K_ALARM, { exact, timed } satisfies AlarmState);
  const explainer = timed && exact === false && cache.wiki<boolean>(K_EXPLAINED) !== true;
  const notifications = timed ? await readNotifications() : get().notifications;
  if (ep !== epoch) return;
  const notifAsk = timed && notifications === false && cache.wiki<boolean>(K_NOTIF_ASKED) !== true;
  set({ exact, timed, explainer: get().explainer || explainer, notifications, notifAsk: get().notifAsk || notifAsk });
}

async function runOnce(c: Client, ep: number): Promise<void> {
  const at = now();
  let items: TaskItem[];
  try {
    items = parseTaskItems(await c.request(tasksPath(at)));
  } catch (e) {
    if (ep !== epoch) return; // unpaired meanwhile: the old pairing's error is nobody's
    if (e instanceof ApiError && e.status === 503) {
      set({ unavailable: true, error: null });
      return;
    }
    set({ error: errorText(e) });
    throw e;
  }
  if (ep !== epoch) return;
  const tasks = { value: items, syncedAt: Math.floor(at / 1000) };
  cache.setWiki(K_TASKS, tasks);
  set({ tasks, unavailable: false, error: null });
  await armFrom(items, ep);
}

export const wikiSync = {
  state: get,
  subscribe(l: () => void) {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
  /** Wire the native module in (./wikiBackground does, at app start and in headless runs). */
  useAlarms(a: Alarms | null) {
    mod = a && a.supported ? a : null;
  },
  /** The paired client (WikiSyncHost keeps it current); null after unpair. */
  setClient(c: Client | null) {
    client = c;
  },
  /**
   * Fetch + arm with `c` (default: the registered client). Coalesces; rejects with the
   * fetch error so callers can reportError (the 401 path), state.error has its text.
   */
  async reconcile(c: Client | null = client): Promise<void> {
    if (!c) return;
    if (inFlight) {
      again = true;
      return inFlight;
    }
    const ep = epoch;
    set({ running: true });
    const run: Promise<void> = (async () => {
      try {
        do {
          again = false;
          await runOnce(c, ep);
        } while (again && ep === epoch);
      } finally {
        // After unpair this run is orphaned: forget() already reset the loop for the next pairing.
        if (ep === epoch) {
          inFlight = null;
          set({ running: false });
        }
      }
    })();
    inFlight = run;
    return run;
  },
  /** After a wiki save: one reconcile, 1.5 s after the last of a burst (autosave). */
  afterSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      wikiSync.reconcile().catch(() => undefined);
    }, 1_500);
  },
  /** Re-read the exact-alarm permission (it can change in Settings while we're away). */
  async refreshExact(): Promise<void> {
    if (!mod) return;
    const exact = await mod.canScheduleExact().catch(() => null);
    if (exact === null || exact === get().exact) return;
    cache.setWiki(K_ALARM, { exact, timed: get().timed } satisfies AlarmState);
    set({ exact });
  },
  /** R3: re-read whether reminders can show (foreground, the Agenda opening). */
  async refreshNotifications(): Promise<void> {
    if (!mod) return;
    const notifications = await readNotifications();
    if (notifications === get().notifications) return;
    set({ notifications, notifAsk: notifications === false ? get().notifAsk : false });
  },
  /** R3: the Agenda is open with a timed todo and notifications off → ask once (same rule as arming). */
  async checkNotificationsOnAgenda(): Promise<void> {
    await wikiSync.refreshNotifications();
    const s = get();
    if (remindersHidden(s) && cache.wiki<boolean>(K_NOTIF_ASKED) !== true && !s.notifAsk) set({ notifAsk: true });
  },
  /** The runtime-permission request (WikiSyncHost wires PermissionsAndroid in). */
  useNotificationRequest(r: NotifRequest) {
    requestNotif = r;
  },
  /** The notifications sheet was seen (either button): not shown again on this pairing. The banner stays. */
  dismissNotifAsk() {
    cache.setWiki(K_NOTIF_ASKED, true);
    set({ notifAsk: false });
  },
  /**
   * R3 "Allow notifications": the runtime request where Android still offers it; when it
   * can't (denied twice, below Android 13, or a channel switched off) → the app's
   * notification settings. The banner re-reads on return to the foreground.
   */
  async allowNotifications(): Promise<void> {
    wikiSync.dismissNotifAsk();
    if (!mod) return;
    const r = await requestNotif().catch(() => 'unavailable' as const);
    if (r === 'denied') return wikiSync.refreshNotifications(); // asked and said no: don't push further
    await wikiSync.refreshNotifications();
    if (get().notifications === false) await mod.openNotificationSettings();
  },
  /** A tick went through: drop the item from the persisted list (the next reconcile confirms). */
  markDone(key: string) {
    const t = get().tasks;
    if (!t) return;
    const tasks = { ...t, value: t.value.filter((i) => i.key !== key) };
    cache.setWiki(K_TASKS, tasks);
    set({ tasks });
  },
  /** The explainer was seen (either button): never shown again on this pairing. */
  dismissExplainer() {
    cache.setWiki(K_EXPLAINED, true);
    set({ explainer: false });
  },
  async openExactSettings(): Promise<void> {
    await mod?.openExactAlarmSettings();
  },
  /** Unpair: cancel every armed alarm (their text is content) and forget the state. */
  async forget(): Promise<void> {
    epoch++; // first, synchronously: in-flight reconciles stop writing from here on
    inFlight = null;
    again = false;
    client = null;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    state = { tasks: null, exact: null, timed: false, running: false, error: null, unavailable: false, explainer: false, notifications: null, notifAsk: false };
    for (const l of listeners) l();
    await mod?.cancelAll();
  },
};

export function useWikiSync(): SyncState {
  return useSyncExternalStore(wikiSync.subscribe, wikiSync.state, wikiSync.state);
}

/** Tests only: fresh state from the (mocked) cache, a fixed clock, and the alarms wrapper. */
export function resetWikiSyncForTesting(clock?: () => number, alarms: Alarms | null = null): void {
  state = null;
  mod = alarms && alarms.supported ? alarms : null;
  client = null;
  inFlight = null;
  again = false;
  epoch++;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  now = clock ?? (() => Date.now());
  requestNotif = async () => 'unavailable';
  listeners.clear();
}

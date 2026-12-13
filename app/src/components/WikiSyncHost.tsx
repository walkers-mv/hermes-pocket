/**
 * Wave 2: the reconcile triggers that live in the React tree. Mounted once, in the root layout:
 *   - keeps wikiSync's client current; on unpair cancels every armed alarm;
 *   - reconciles on start-up / reconnect and whenever the app comes to the foreground
 *     (at most once per FOREGROUND_GAP_MS), and re-reads the exact-alarm permission then;
 *   - registers the 6 h background job while paired (lib/wikiBackground);
 *   - renders the D21 explainer and the R3 notifications sheet (and wires the runtime
 *     POST_NOTIFICATIONS request into wikiSync); re-reads notifications on foreground.
 * "After each wiki save" is wikiSync.afterSave(), called by the wiki screens.
 * Never logs: task text is content.
 */
import { useEffect, useRef } from 'react';
import { AppState, PermissionsAndroid, Platform } from 'react-native';
import { useApp } from '@/lib/AppContext';
import { setBackgroundSync } from '@/lib/wikiBackground';
import { wikiSync, type NotifRequest } from '@/lib/wikiSync';
import { AlarmsExplainer, NotificationsExplainer } from './WikiSync';

export const FOREGROUND_GAP_MS = 60_000;

/** Android 13+ asks at runtime; below that there is nothing to ask (settings only). */
export const requestPostNotifications: NotifRequest = async () => {
  if (Platform.OS !== 'android' || Number(Platform.Version) < 33) return 'unavailable';
  const r = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  if (r === PermissionsAndroid.RESULTS.GRANTED) return 'granted';
  if (r === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) return 'never_ask_again';
  return 'denied';
};

export function WikiSyncHost() {
  const { client, conn, creds, reportError } = useApp();
  const paired = !!creds;
  const online = conn === 'ok';
  const last = useRef(0);
  const wasPaired = useRef(paired);

  useEffect(() => {
    wikiSync.setClient(client ?? null);
  }, [client]);

  useEffect(() => {
    wikiSync.useNotificationRequest(requestPostNotifications);
  }, []);

  useEffect(() => {
    void setBackgroundSync(paired);
    if (wasPaired.current && !paired) void wikiSync.forget().catch(() => undefined);
    wasPaired.current = paired;
  }, [paired]);

  useEffect(() => {
    if (!client || !online) return;
    const run = (force: boolean) => {
      const t = Date.now();
      if (!force && t - last.current < FOREGROUND_GAP_MS) return;
      last.current = t;
      wikiSync.reconcile(client).catch((e) => reportError?.(e));
    };
    run(true);
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') return;
      void wikiSync.refreshExact();
      void wikiSync.refreshNotifications();
      run(false);
    });
    return () => sub.remove();
  }, [client, online, reportError]);

  return (
    <>
      <AlarmsExplainer />
      <NotificationsExplainer />
    </>
  );
}


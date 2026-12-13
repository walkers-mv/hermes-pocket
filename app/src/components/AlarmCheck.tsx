/**
 * Settings → Alarm check (Wave 2 spike, D21). Arms a reminder 2 min out and an alarm 3 min
 * out through modules/hermes-alarms so the Android 17 behaviour can be tested on the real
 * phone: locked + Doze, a reboot, and the exact-alarm permission revoked and re-granted.
 *
 * Shows what the module reports (exact allowed, armed keys); never logs or sends anything.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AppState, PermissionsAndroid, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTheme, type Theme } from '@/components/theme';
import { checkItems, type Alarms, type NotShown } from '@/lib/alarms';

type Facts = { exact: boolean; keys: string[]; notifications: boolean | null; startup: string | null; notShown: NotShown };
type LastArm = { at: number; armed: number; exact: boolean } | null;

export const ALARMS_LATE = 'Alarms may be late';

async function notificationsAllowed(): Promise<boolean | null> {
  if (Platform.OS !== 'android' || Number(Platform.Version) < 33) return null;
  try {
    return await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  } catch {
    return null;
  }
}

/** Read-only; never throws (null = the module call failed). */
async function readFacts(alarms: Alarms): Promise<Facts | null> {
  try {
    const [exact, keys, permission, startup, notShown, canPost] = await Promise.all([
      alarms.canScheduleExact(),
      alarms.armedKeys(),
      notificationsAllowed(),
      alarms.startupError(),
      alarms.notShown(),
      alarms.notificationsEnabled(),
    ]);
    // R3: the module's answer also covers a blocked channel and Android < 13.
    const notifications = canPost === false ? false : permission;
    return { exact, keys, notifications, startup, notShown };
  } catch {
    return null;
  }
}

function hhmmss(ms: number): string {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

export function AlarmCheck({ alarms }: { alarms: Alarms }) {
  const theme = useTheme();
  const [facts, setFacts] = useState<Facts | null>(null);
  const [last, setLast] = useState<LastArm>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const apply = useCallback((f: Facts | null) => {
    if (!mounted.current) return;
    if (f) setFacts(f);
    else setError('Could not read the alarm state.');
  }, []);
  const refresh = useCallback(async () => apply(await readFacts(alarms)), [alarms, apply]);

  useEffect(() => {
    mounted.current = true;
    void readFacts(alarms).then(apply);
    // Coming back from Android settings (permission toggled) → re-read.
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') void readFacts(alarms).then(apply);
    });
    return () => {
      mounted.current = false;
      sub.remove();
    };
  }, [alarms, apply]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch {
      if (mounted.current) setError('That failed. Try again.');
    }
    await refresh();
    if (mounted.current) setBusy(false);
  };

  const onArm = () =>
    run(async () => {
      if (facts?.notifications === false) {
        await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
      }
      const now = Date.now();
      const r = await alarms.arm(checkItems(now));
      if (mounted.current) setLast({ at: now, ...r });
    });

  if (!alarms.supported) {
    return (
      <ScrollView style={{ backgroundColor: theme.bg }} contentContainerStyle={styles.container}>
        <Text style={[styles.note, { color: theme.warnText, backgroundColor: theme.warnBg }]} testID="alarm-unsupported">
          Local alarms need the Android app build with the alarms module.
        </Text>
      </ScrollView>
    );
  }

  return (
    <ScrollView style={{ backgroundColor: theme.bg }} contentContainerStyle={styles.container}>
      <Text style={[styles.intro, { color: theme.textDim }]}>
        Arms a test reminder 2 minutes from now and a test alarm 3 minutes from now. They fire with no network. Try:
        lock the phone and wait; arm, then reboot; turn exact alarms off, arm, then turn them back on.
      </Text>
      <Text style={[styles.note, { color: theme.textDim, backgroundColor: theme.surface }]} testID="alarm-replaces">
        Arming the test replaces any reminders already armed on this phone until the next sync.
      </Text>

      {facts && !facts.exact ? (
        <Text style={[styles.note, { color: theme.warnText, backgroundColor: theme.warnBg }]} testID="alarm-late-banner">
          {ALARMS_LATE}: exact alarms are off for Hermes, so Android may deliver these minutes late.
        </Text>
      ) : null}
      {facts?.notifications === false ? (
        <Text style={[styles.note, { color: theme.warnText, backgroundColor: theme.warnBg }]} testID="alarm-no-notif">
          Notifications are off for Hermes, so nothing will show. Arming asks for the permission.
        </Text>
      ) : null}
      {error ? (
        <Text style={[styles.note, { color: theme.warnText, backgroundColor: theme.warnBg }]} testID="alarm-error">
          {error}
        </Text>
      ) : null}

      <Row label="Start-up check (1.11.1)" theme={theme} testID="alarm-startup">
        {facts === null ? '…' : facts.startup ? facts.startup : 'OK, no start-up error recorded'}
      </Row>
      <Row label="Not shown: notifications were off (R3)" theme={theme} testID="alarm-not-shown">
        {facts === null
          ? '…'
          : facts.notShown.count === 0
            ? 'none'
            : `${facts.notShown.count}${facts.notShown.lastAt ? `, last ${new Date(facts.notShown.lastAt).toLocaleString()}` : ''}. They show as missed once notifications are on (within 24 h).`}
      </Row>
      <Row label="Exact alarms (canScheduleExact)" theme={theme} testID="alarm-exact">
        {facts === null ? '…' : facts.exact ? 'allowed' : 'not allowed'}
      </Row>
      <Row label={`Armed keys (${facts?.keys.length ?? 0})`} theme={theme} testID="alarm-keys">
        {facts === null ? '…' : facts.keys.length ? facts.keys.join('\n') : 'none'}
      </Row>
      {last ? (
        <Row label="Last test" theme={theme} testID="alarm-last">
          {`armed ${hhmmss(last.at)} · ${last.armed} armed · ${last.exact ? 'exact' : 'inexact'}`}
        </Row>
      ) : null}

      <View style={styles.actions}>
        <Button label="Arm test (2 min + 3 min)" onPress={() => void onArm()} disabled={busy} theme={theme} testID="alarm-arm" />
        <Button
          label="Open Alarms & reminders settings"
          onPress={() => void run(() => alarms.openExactAlarmSettings())}
          disabled={busy}
          theme={theme}
          testID="alarm-open-settings"
        />
        <Button label="Refresh" onPress={() => void run(async () => {})} disabled={busy} theme={theme} testID="alarm-refresh" />
        {facts && facts.notShown.count > 0 ? (
          <Button
            label="Reset not-shown count"
            onPress={() => void run(() => alarms.clearNotShown())}
            disabled={busy}
            theme={theme}
            testID="alarm-clear-not-shown"
          />
        ) : null}
        {facts?.notifications === false ? (
          <Button
            label="Open notification settings"
            onPress={() => void run(() => alarms.openNotificationSettings())}
            disabled={busy}
            theme={theme}
            testID="alarm-open-notif-settings"
          />
        ) : null}
        <Button
          label="Cancel all armed"
          onPress={() => void run(() => alarms.cancelAll())}
          disabled={busy}
          theme={theme}
          testID="alarm-cancel"
        />
      </View>
    </ScrollView>
  );
}

function Row({ label, theme, children, testID }: { label: string; theme: Theme; children: ReactNode; testID: string }) {
  return (
    <View style={[styles.row, { borderBottomColor: theme.border }]}>
      <Text style={[styles.rowLabel, { color: theme.textDim }]}>{label}</Text>
      <Text style={[styles.rowValue, { color: theme.text }]} selectable testID={testID}>
        {children}
      </Text>
    </View>
  );
}

function Button(props: { label: string; onPress: () => void; disabled: boolean; theme: Theme; testID: string }) {
  const { label, onPress, disabled, theme, testID } = props;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      testID={testID}
      style={[styles.button, { backgroundColor: theme.accent, opacity: disabled ? 0.5 : 1 }]}
    >
      <Text style={{ color: theme.accentText, fontSize: 15, fontWeight: '600' }}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: { padding: 16, paddingBottom: 40 },
  intro: { fontSize: 14, lineHeight: 20, marginBottom: 12 },
  row: { paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, gap: 2 },
  rowLabel: { fontSize: 12, fontWeight: '600' },
  rowValue: { fontSize: 15 },
  note: { fontSize: 13, lineHeight: 18, padding: 10, borderRadius: 8, marginBottom: 12 },
  actions: { marginTop: 20, gap: 10 },
  button: { borderRadius: 10, paddingVertical: 12, alignItems: 'center' },
});

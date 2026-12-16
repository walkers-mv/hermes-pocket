/**
 * Wave 2: the D21 explainer (shown the first time a reminder/alarm is armed while exact
 * alarms are off: one toggle, a deep link to Alarms & reminders) and the persistent
 * "Alarms may be late" banner. Both read lib/wikiSync's state; the host that triggers
 * reconciles is ./WikiSyncHost. R3: the same pair for notifications being off (the sheet
 * asks for POST_NOTIFICATIONS; the "Reminders can't show" banner stays until they're on).
 * Never logs: task text is content.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { alarmsLate, remindersHidden, useWikiSync, wikiSync } from '@/lib/wikiSync';
import { Sheet } from './Sheet';
import { font, useTheme } from './theme';

export function AlarmsExplainer() {
  const theme = useTheme();
  const s = useWikiSync();
  return (
    <Sheet visible={s.explainer} title="Exact alarms are off" onClose={() => wikiSync.dismissExplainer()}>
      <View testID="alarms-explainer">
        <Text style={[styles.body, { color: theme.text }]}>
          A todo with a time rings as a reminder, or as an alarm when it ends in “!”. Android only lets an app ring on the dot when “Alarms &
          reminders” is allowed for it. Until then they still come, but Android may hold them back by a few minutes, longer while the phone
          sleeps.
        </Text>
        <Text style={[styles.body, { color: theme.textDim }]}>They work with no connection to the box: the phone keeps its own copy.</Text>
        <Pressable
          onPress={() => {
            wikiSync.dismissExplainer();
            void wikiSync.openExactSettings();
          }}
          accessibilityRole="button"
          testID="alarms-explainer-allow"
          style={[styles.button, { backgroundColor: theme.accent }]}
        >
          <Text style={{ color: theme.accentText, ...font('600'), fontSize: 16 }}>Allow exact alarms</Text>
        </Pressable>
        <Pressable onPress={() => wikiSync.dismissExplainer()} accessibilityRole="button" testID="alarms-explainer-later" style={styles.later}>
          <Text style={{ color: theme.link, fontSize: 15, ...font('400') }}>Not now</Text>
        </Pressable>
      </View>
    </Sheet>
  );
}

/** Persistent while a reminder/alarm is armed and exact alarms are off. Tap → the settings page. */
export function AlarmsLateBanner() {
  const theme = useTheme();
  const s = useWikiSync();
  if (!alarmsLate(s)) return null;
  return (
    <Pressable
      onPress={() => void wikiSync.openExactSettings()}
      accessibilityRole="button"
      accessibilityLabel="Alarms may be late. Allow exact alarms"
      testID="alarms-late"
    >
      <Text style={[styles.banner, { backgroundColor: theme.warnBg, color: theme.warnText }]}>
        Alarms may be late. Tap to allow exact alarms.
      </Text>
    </Pressable>
  );
}

export const REMINDERS_HIDDEN = "Reminders can't show: notifications are off";

/** R3: asked once, when the first timed todo is armed (or the Agenda opens) with notifications off. */
export function NotificationsExplainer() {
  const theme = useTheme();
  const s = useWikiSync();
  // One sheet at a time: the exact-alarm explainer goes first.
  return (
    <Sheet visible={s.notifAsk && !s.explainer} title="Notifications are off" onClose={() => wikiSync.dismissNotifAsk()}>
      <View testID="notif-explainer">
        <Text style={[styles.body, { color: theme.text }]}>
          Your todos with a time ring as reminders and alarms on this phone. With notifications off for Hermes, Android hides them: nothing shows
          and nothing rings.
        </Text>
        <Text style={[styles.body, { color: theme.textDim }]}>
          You can change this any time in Android settings.
        </Text>
        <Pressable
          onPress={() => void wikiSync.allowNotifications()}
          accessibilityRole="button"
          testID="notif-explainer-allow"
          style={[styles.button, { backgroundColor: theme.accent }]}
        >
          <Text style={{ color: theme.accentText, ...font('600'), fontSize: 16 }}>Allow notifications</Text>
        </Pressable>
        <Pressable onPress={() => wikiSync.dismissNotifAsk()} accessibilityRole="button" testID="notif-explainer-later" style={styles.later}>
          <Text style={{ color: theme.link, fontSize: 15, ...font('400') }}>Not now</Text>
        </Pressable>
      </View>
    </Sheet>
  );
}

/** Persistent while a reminder/alarm is armed and notifications are off. Tap → ask / settings. */
export function NotificationsOffBanner() {
  const theme = useTheme();
  const s = useWikiSync();
  if (!remindersHidden(s)) return null;
  return (
    <Pressable
      onPress={() => void wikiSync.allowNotifications()}
      accessibilityRole="button"
      accessibilityLabel={`${REMINDERS_HIDDEN}. Turn notifications on`}
      testID="notif-off"
    >
      <Text style={[styles.banner, { backgroundColor: theme.warnBg, color: theme.warnText }]}>
        {REMINDERS_HIDDEN}. Tap to turn them on.
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  body: { fontSize: 15, lineHeight: 21, marginBottom: 10, ...font('400') },
  button: { borderRadius: 26, minHeight: 52, alignItems: 'center', justifyContent: 'center', marginTop: 6 },
  later: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  banner: { fontSize: 13, lineHeight: 18, paddingHorizontal: 20, paddingVertical: 10, ...font('400') },
});

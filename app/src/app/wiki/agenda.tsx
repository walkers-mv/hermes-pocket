/**
 * Wave 2 (K18): the agenda. Overdue / Today / Next 7 days / Undated, across every
 * root, from the same /wiki/tasks list the alarm reconcile uses (lib/wikiSync), so
 * offline it shows the persisted copy with "last synced …".
 *
 * Tick → POST /wiki/tasks/{key}/done. 409 task_moved (the line changed on the box)
 * → "Open the page" to tick it there. Ticking needs a connection.
 * Task text and page titles are content: never logged.
 */
import { router, Stack } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { font, radii, typography, useTheme } from '@/components/theme';
import { AlarmsLateBanner, NotificationsOffBanner } from '@/components/WikiSync';
import { useApp } from '@/lib/AppContext';
import { relativeTime } from '@/lib/time';
import { errorText, isMoved, isReadOnly, isUnavailable, setTaskDone } from '@/lib/wiki';
import { groupAgenda, localDate, type TaskItem } from '@/lib/wikiReconcile';
import { useWikiSync, wikiSync } from '@/lib/wikiSync';

function when(t: TaskItem, today: string): string {
  if (!t.date) return '';
  const [y, m, d] = t.date.split('-').map(Number);
  const day =
    t.date === today ? '' : new Date(y, m - 1, d, 12).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  return [day, t.time ?? '', t.alarm ? '⏰' : ''].filter(Boolean).join(' ');
}

export default function AgendaScreen() {
  const theme = useTheme();
  const { client, conn, reportError } = useApp();
  const online = conn === 'ok' && !!client;
  const s = useWikiSync();
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // Fresh list when the screen opens (the host also syncs on foreground).
  useEffect(() => {
    if (!online) return;
    wikiSync.reconcile(client).catch((e) => reportError(e));
  }, [online, client, reportError]);
  // R3: opening the Agenda checks that reminders can show (asks once if they can't).
  useEffect(() => {
    void wikiSync.checkNotificationsOnAgenda();
  }, []);
  // Re-group as the clock moves (today → overdue).
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  const sections = useMemo(() => groupAgenda(s.tasks?.value ?? [], now), [s.tasks, now]);
  const today = localDate(now);

  const openPage = (t: TaskItem) => router.push({ pathname: '/wiki/[id]', params: { id: t.pageId } });

  const tick = async (t: TaskItem) => {
    if (!client || busy) return;
    setBusy(t.key);
    try {
      const r = await setTaskDone(client, t, true);
      if (isMoved(r)) {
        Alert.alert('This todo changed on the box', 'Open the page to tick it there.', [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Open the page', onPress: () => openPage(t) },
        ]);
        return;
      }
      if (isReadOnly(r)) {
        Alert.alert('Read-only', 'This folder can’t be changed from the phone. Ask Hermes to edit it.');
        return;
      }
      if (isUnavailable(r)) {
        Alert.alert('Couldn’t tick', 'Notes aren’t available on this bridge.');
        return;
      }
      wikiSync.markDone(t.key);
      wikiSync.afterSave();
    } catch (e) {
      reportError(e);
      Alert.alert('Couldn’t tick', errorText(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={styles.flex}>
      <Stack.Screen options={{ title: 'Agenda' }} />
      <ConnectionBanner />
      <AlarmsLateBanner />
      <NotificationsOffBanner />
      <ScrollView contentContainerStyle={styles.content}>
        {s.tasks ? (
          <Text style={[styles.synced, { color: theme.textDim }]} testID="agenda-synced">
            {online ? 'Synced' : 'Offline, last synced'} {relativeTime(s.tasks.syncedAt, now) || 'just now'}
            {online ? '' : '. Ticking needs a connection.'}
          </Text>
        ) : null}
        {s.error ? (
          <Text style={[styles.notice, { backgroundColor: theme.warnBg, color: theme.warnText }]}>Couldn’t refresh ({s.error}).</Text>
        ) : null}
        {s.unavailable ? (
          <Text style={[styles.empty, { color: theme.textDim }]} testID="agenda-unavailable">
            Notes aren’t available on this bridge.
          </Text>
        ) : !s.tasks ? (
          <Text style={[styles.empty, { color: theme.textDim }]} testID="agenda-never">
            {online ? 'Loading todos…' : 'The agenda loads once you’re connected, and is kept here for offline use.'}
          </Text>
        ) : sections.length === 0 ? (
          <Text style={[styles.empty, { color: theme.textDim }]} testID="agenda-empty">
            Nothing open. Todos are “- [ ]” lines on any page; add “@2026-12-01 09:00” for a reminder.
          </Text>
        ) : (
          sections.map((sec) => (
            <View key={sec.group} testID={`agenda-${sec.group}`}>
              <Text style={[styles.heading, { color: sec.group === 'overdue' ? theme.danger : theme.textDim }]} accessibilityRole="header">
                {sec.title} · {sec.items.length}
              </Text>
              {sec.items.map((t) => (
                <View key={t.key} style={[styles.row, { borderTopColor: theme.border }]}>
                  <Pressable
                    onPress={() => void tick(t)}
                    disabled={!online || busy !== null}
                    hitSlop={8}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: false, disabled: !online || busy !== null }}
                    accessibilityLabel={`Done: ${t.text}`}
                    testID={`agenda-tick-${t.key}`}
                    style={[styles.box, { borderColor: online ? theme.link : theme.border, opacity: busy === t.key ? 0.4 : 1 }]}
                  />
                  <Pressable onPress={() => openPage(t)} style={styles.flex} accessibilityRole="link" testID={`agenda-open-${t.key}`}>
                    <Text style={{ color: theme.text, fontSize: 16, ...font('400') }}>{t.text}</Text>
                    <Text style={{ color: theme.textDim, fontSize: 13, marginTop: 2, ...font('400') }}>
                      {[when(t, today), t.pageTitle].filter(Boolean).join(' · ')}
                    </Text>
                  </Pressable>
                </View>
              ))}
            </View>
          ))
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingBottom: 32 },
  synced: { fontSize: 13, paddingVertical: 10, ...font('400') },
  notice: { fontSize: 13, lineHeight: 18, padding: 12, borderRadius: radii.input, overflow: 'hidden', marginBottom: 8, ...font('400') },
  empty: { fontSize: 14, lineHeight: 20, textAlign: 'center', padding: 32, ...font('400') },
  heading: { ...typography.sectionLabel, marginTop: 22, marginBottom: 8 },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: 14, paddingVertical: 14, borderTopWidth: StyleSheet.hairlineWidth },
  box: { width: 24, height: 24, borderRadius: 7, borderWidth: 2, marginTop: 1 },
});

/**
 * A dispatcher run's Timeline (docs/design/kanban-dispatcher.md §6): GET
 * /kanban/tasks/{id}/runs/{run_id}/events, the native run's events and the
 * leader's heartbeat notes. Labelled "Timeline", not a transcript: the bridge
 * has no lane transcript. Polls while focused (the run may still be going).
 */
import { Redirect, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native';
import { font, radii, typography, useTheme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import { formatWhen } from '@/lib/jobs';
import { POLL_MS, useKanbanApi, type RunEvent } from '@/lib/kanban';
import { errorCopy, eventLine } from '@/lib/kanbanDispatch';

export default function KanbanTimelineScreen() {
  const { id, runId, label } = useLocalSearchParams<{ id: string; runId: string; label?: string }>();
  const theme = useTheme();
  const k = theme.kanban;
  const { reportError } = useApp();
  const api = useKanbanApi();
  const [events, setEvents] = useState<RunEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = Number(runId);

  const load = useCallback(async () => {
    if (!api || !id || !Number.isInteger(run)) return;
    try {
      setEvents(await api.runEvents(id, run));
      setError(null);
    } catch (e) {
      reportError(e);
      setError(errorCopy(e, 'Couldn’t load the timeline'));
    }
  }, [api, id, run, reportError]);

  useFocusEffect(
    useCallback(() => {
      void load();
      const t = setInterval(() => void load(), POLL_MS);
      return () => clearInterval(t);
    }, [load]),
  );

  if (!api) return <Redirect href="/pair" />;

  return (
    <ScrollView contentContainerStyle={styles.body} testID="timeline">
      <Stack.Screen options={{ title: 'Timeline' }} />
      {label ? <Text style={[styles.h1, { color: theme.text }]}>{label}</Text> : null}
      <Text style={[styles.sub, { color: k.noteInfo }]}>The run’s events and the leader’s heartbeat notes. Not a transcript: the bridge has no lane transcript.</Text>
      {error && <Text style={{ color: theme.danger, fontSize: 13, ...font('400') }}>{error}</Text>}
      {!events ? (
        !error && <ActivityIndicator color={theme.textDim} />
      ) : events.length === 0 ? (
        <Text style={[styles.sub, { color: k.noteInfo }]} testID="timeline-empty">
          No events for this run.
        </Text>
      ) : (
        events.map((e) => (
          <View key={e.id} style={[styles.row, { backgroundColor: k.row, borderColor: k.cardBorder }]} testID={`timeline-${e.id}`}>
            <Text style={[styles.when, { color: k.noteInfo }]}>{formatWhen(e.createdAt)}</Text>
            <Text style={[styles.text, { color: e.kind === 'heartbeat' ? k.noteLive : theme.text }]}>{eventLine(e)}</Text>
          </View>
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  body: { padding: 20, gap: 10 },
  h1: { ...typography.heading },
  sub: { fontSize: 13, lineHeight: 18, ...font('400') },
  row: { paddingVertical: 12, paddingHorizontal: 14, borderRadius: radii.input, borderWidth: 1, gap: 2 },
  when: { fontSize: 12, ...font('400') },
  text: { fontSize: 15, lineHeight: 21, ...font('400') },
});

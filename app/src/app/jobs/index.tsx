/** Scheduled jobs (artboard 9): every Hermes cron job, its schedule, next run and last status. */
import { Redirect, router, Stack, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { Badge } from '@/components/JobBadge';
import { font, typography, useTheme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import { formatWhen, jobBadge, untilText, useJobsApi, type Job } from '@/lib/jobs';

export default function JobsScreen() {
  const theme = useTheme();
  const { reportError } = useApp();
  const api = useJobsApi();
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!api) return;
    try {
      setJobs(await api.list());
      setError(null);
    } catch (e) {
      reportError(e);
      setError(e instanceof Error ? e.message : 'Couldn’t load jobs');
    }
  }, [api, reportError]);

  // Reload on every visit (after create/edit/delete the list is current).
  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  if (!api) return <Redirect href="/pair" />;

  const refresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  return (
    <View style={styles.flex}>
      <Stack.Screen
        options={{
          title: 'Scheduled jobs',
          headerRight: () => (
            <Pressable onPress={() => router.push('/jobs/new')} hitSlop={10} accessibilityRole="button" accessibilityLabel="New job">
              <Text style={{ color: theme.link, fontSize: 16, ...font('600') }}>+ New</Text>
            </Pressable>
          ),
        }}
      />
      <ConnectionBanner />
      {error && jobs ? <Text style={[styles.banner, { color: theme.danger }]}>{error}</Text> : null}
      {!jobs ? (
        error ? (
          <Text style={[styles.pad, { color: theme.danger }]}>{error}</Text>
        ) : (
          <ActivityIndicator style={styles.pad} color={theme.textDim} />
        )
      ) : (
        <FlatList
          data={jobs}
          keyExtractor={(j) => j.id}
          renderItem={({ item }) => <JobRow job={item} />}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={theme.textDim} />}
          ItemSeparatorComponent={() => <View style={[styles.sep, { backgroundColor: theme.border }]} />}
          ListEmptyComponent={
            <Text style={[styles.pad, { color: theme.textDim }]}>No scheduled jobs yet. Tap “+ New” to make one.</Text>
          }
        />
      )}
    </View>
  );
}

function JobRow({ job }: { job: Job }) {
  const theme = useTheme();
  const badge = jobBadge(job);
  const next = job.paused ? 'Paused' : job.nextRunAt ? `Next ${formatWhen(job.nextRunAt)} · ${untilText(job.nextRunAt)}` : 'No next run';
  return (
    <Pressable
      onPress={() => router.push({ pathname: '/jobs/[id]', params: { id: job.id } })}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: theme.surface }]}
      accessibilityRole="button"
      testID={`job-${job.id}`}
    >
      <View style={styles.top}>
        <Text style={[styles.name, { color: job.paused ? theme.textDim : theme.text }]} numberOfLines={1}>
          {job.name}
        </Text>
        <Badge badge={badge} />
      </View>
      <Text style={[styles.meta, { color: theme.textDim }]} numberOfLines={1}>
        {job.scheduleDisplay}
      </Text>
      <Text style={[styles.meta, { color: theme.textDim }]} numberOfLines={1}>
        {next}
      </Text>
      {badge.tone === 'error' && job.lastError ? (
        <Text style={[styles.meta, { color: theme.danger }]} numberOfLines={1}>
          {job.lastError}
        </Text>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  pad: { padding: 20, ...typography.body },
  banner: { paddingHorizontal: 20, paddingVertical: 6, ...typography.meta },
  sep: { height: StyleSheet.hairlineWidth, marginHorizontal: 20 },
  row: { paddingHorizontal: 20, paddingVertical: 14 },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  name: { ...typography.rowTitle, flexShrink: 1 },
  meta: { ...typography.meta, marginTop: 3 },
});

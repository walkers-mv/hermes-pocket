/** One scheduled job: status, last error, app delivery, actions, run history. */
import { Redirect, router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { Badge } from '@/components/JobBadge';
import { DeliverySelector } from '@/components/JobForm';
import { RunHistory } from '@/components/JobRunHistory';
import { useTheme, type Theme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import {
  deliverLabel,
  formatWhen,
  jobBadge,
  untilText,
  useJobsApi,
  type AppDelivery,
  type Job,
  type JobRun,
} from '@/lib/jobs';

export default function JobDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const { reportError } = useApp();
  const api = useJobsApi();
  const [job, setJob] = useState<Job | null>(null);
  const [runs, setRuns] = useState<JobRun[] | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!api || !id) return;
    const [j, r] = await Promise.allSettled([api.get(id), api.runs(id, 20)]);
    if (j.status === 'fulfilled') {
      setJob(j.value);
      setError(null);
    } else {
      reportError(j.reason);
      setError(j.reason instanceof Error ? j.reason.message : 'Couldn’t load this job');
    }
    if (r.status === 'fulfilled') {
      setRuns(r.value);
      setRunsError(null);
    } else {
      setRunsError(r.reason instanceof Error ? r.reason.message : 'Couldn’t load the run history');
    }
  }, [api, id, reportError]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  if (!api) return <Redirect href="/pair" />;

  const act = async (label: string, fn: () => Promise<unknown>, done?: string) => {
    if (busy) return;
    setBusy(label);
    setNotice(null);
    try {
      await fn();
      if (done) setNotice(done);
      await load();
    } catch (e) {
      reportError(e);
      setNotice(e instanceof Error ? e.message : `Couldn’t ${label.toLowerCase()}`);
    } finally {
      setBusy(null);
    }
  };

  const setDelivery = (mode: AppDelivery) => {
    if (!job || mode === job.appDelivery) return;
    const prev = job.appDelivery;
    setJob({ ...job, appDelivery: mode }); // optimistic; reverted on failure
    void (async () => {
      try {
        const saved = await api.setAppDelivery(job.id, mode);
        setJob((j) => (j ? { ...j, appDelivery: saved } : j));
      } catch (e) {
        reportError(e);
        setJob((j) => (j ? { ...j, appDelivery: prev } : j));
        setNotice(e instanceof Error ? e.message : 'Couldn’t change phone delivery');
      }
    })();
  };

  const confirmDelete = () => {
    if (!job) return;
    Alert.alert('Delete this job?', `“${job.name}” stops running and is removed from Hermes. Its past runs stay in your chats.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setBusy('Delete');
            try {
              await api.remove(job.id);
              router.back();
            } catch (e) {
              reportError(e);
              setNotice(e instanceof Error ? e.message : 'Couldn’t delete the job');
              setBusy(null);
            }
          })();
        },
      },
    ]);
  };

  const s = styles(theme);
  return (
    <View style={[s.flex, { backgroundColor: theme.bg }]}>
      <Stack.Screen
        options={{
          title: job?.name ?? 'Job',
          headerRight: job
            ? () => (
                <Pressable
                  onPress={() => router.push({ pathname: '/jobs/[id]/edit', params: { id: job.id } })}
                  hitSlop={10}
                  accessibilityRole="button"
                >
                  <Text style={{ color: theme.accent, fontSize: 16, fontWeight: '600' }}>Edit</Text>
                </Pressable>
              )
            : undefined,
        }}
      />
      <ConnectionBanner />
      {!job ? (
        error ? (
          <Text style={[s.pad, { color: theme.danger }]}>{error}</Text>
        ) : (
          <ActivityIndicator style={s.pad} color={theme.textDim} />
        )
      ) : (
        <ScrollView
          contentContainerStyle={s.pad}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={async () => {
                setRefreshing(true);
                await load();
                setRefreshing(false);
              }}
              tintColor={theme.textDim}
            />
          }
        >
          <View style={s.top}>
            <Text style={s.title} selectable>
              {job.name}
            </Text>
            <Badge badge={jobBadge(job)} />
          </View>
          <Field label="Schedule" value={job.scheduleDisplay} theme={theme} />
          <Field
            label="Next run"
            value={job.paused ? 'Paused' : job.nextRunAt ? `${formatWhen(job.nextRunAt)} (${untilText(job.nextRunAt)})` : '—'}
            theme={theme}
          />
          <Field label="Last run" value={job.lastRunAt ? formatWhen(job.lastRunAt) : 'Never'} theme={theme} />
          {deliverLabel(job.deliver) ? <Field label="Hermes delivers to" value={deliverLabel(job.deliver)!} theme={theme} /> : null}
          {job.skills.length ? <Field label="Skills" value={job.skills.join(', ')} theme={theme} /> : null}

          {job.lastError ? (
            <View style={s.errBox} testID="last-error">
              <Text style={[s.errTitle, { color: theme.danger }]}>Last error</Text>
              <Text style={{ color: theme.text }} selectable>
                {job.lastError}
              </Text>
            </View>
          ) : null}
          {job.lastDeliveryError ? (
            <View style={s.errBox}>
              <Text style={[s.errTitle, { color: theme.warnText }]}>Last delivery error</Text>
              <Text style={{ color: theme.text }} selectable>
                {job.lastDeliveryError}
              </Text>
            </View>
          ) : null}

          <View style={s.actions}>
            <ActionButton
              label="Run now"
              busy={busy === 'Run now'}
              onPress={() => act('Run now', () => api.action(job.id, 'run'), 'Started. The run shows up below when it begins.')}
              theme={theme}
            />
            <ActionButton
              label={job.paused ? 'Resume' : 'Pause'}
              busy={busy === 'Pause' || busy === 'Resume'}
              onPress={() => act(job.paused ? 'Resume' : 'Pause', () => api.action(job.id, job.paused ? 'resume' : 'pause'))}
              theme={theme}
            />
            <ActionButton label="Delete" destructive busy={busy === 'Delete'} onPress={confirmDelete} theme={theme} />
          </View>
          {notice ? (
            <Text style={[s.notice, { color: theme.textDim }]} accessibilityLiveRegion="polite">
              {notice}
            </Text>
          ) : null}

          <Text style={s.section}>On the phone</Text>
          <DeliverySelector value={job.appDelivery} onChange={setDelivery} />

          <Text style={s.section}>Prompt</Text>
          <Text style={{ color: job.prompt ? theme.text : theme.textDim, fontSize: 15, lineHeight: 21 }} selectable>
            {job.prompt || '(no prompt; runs its skills)'}
          </Text>

          <Text style={s.section}>Run history</Text>
          <RunHistory jobId={job.id} runs={runs} error={runsError} />
        </ScrollView>
      )}
    </View>
  );
}

function Field({ label, value, theme }: { label: string; value: string; theme: Theme }) {
  return (
    <View style={{ marginTop: 10 }}>
      <Text style={{ color: theme.textDim, fontSize: 13 }}>{label}</Text>
      <Text style={{ color: theme.text, fontSize: 15 }} selectable>
        {value}
      </Text>
    </View>
  );
}

function ActionButton({
  label,
  onPress,
  busy,
  destructive,
  theme,
}: {
  label: string;
  onPress: () => void;
  busy: boolean;
  destructive?: boolean;
  theme: Theme;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={busy}
      style={{ flex: 1, alignItems: 'center', paddingVertical: 10, borderRadius: 10, backgroundColor: theme.surfaceAlt }}
      accessibilityRole="button"
      accessibilityState={{ busy }}
    >
      {busy ? (
        <ActivityIndicator size="small" color={theme.textDim} />
      ) : (
        <Text style={{ color: destructive ? theme.danger : theme.text, fontWeight: '600' }}>{label}</Text>
      )}
    </Pressable>
  );
}

const styles = (t: Theme) =>
  StyleSheet.create({
    flex: { flex: 1 },
    pad: { padding: 16, paddingBottom: 48 },
    top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    title: { color: t.text, fontSize: 20, fontWeight: '600', flexShrink: 1 },
    errBox: { marginTop: 14, padding: 12, borderRadius: 10, backgroundColor: t.surface },
    errTitle: { fontWeight: '600', marginBottom: 4 },
    actions: { flexDirection: 'row', gap: 8, marginTop: 18 },
    notice: { marginTop: 8, fontSize: 13 },
    section: { color: t.textDim, fontSize: 13, fontWeight: '600', marginTop: 24, marginBottom: 8, textTransform: 'uppercase' },
  });

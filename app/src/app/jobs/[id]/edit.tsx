/** Edit a scheduled job: only the fields that changed are sent. */
import { Redirect, router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, StyleSheet, Text } from 'react-native';
import { JobFormView, type JobFormSubmit } from '@/components/JobForm';
import { useTheme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import { jobPatch, useJobsApi, type Job } from '@/lib/jobs';
import { useKeyboardOffset } from '@/components/glass';

export default function EditJobScreen() {
  // Glass fix #2: the KAV's parent starts at the measured header bottom (ScreenCanvas).
  const keyboardOffset = useKeyboardOffset();
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const { reportError } = useApp();
  const api = useJobsApi();
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!api || !id) return;
    let alive = true;
    api.get(id).then(
      (j) => alive && setJob(j),
      (e: unknown) => {
        reportError(e);
        if (alive) setError(e instanceof Error ? e.message : 'Couldn’t load this job');
      },
    );
    return () => {
      alive = false;
    };
  }, [api, id, reportError]);

  if (!api) return <Redirect href="/pair" />;

  const save = async (v: JobFormSubmit) => {
    if (!job) return;
    const patch = jobPatch(job, v);
    if (Object.keys(patch).length === 0) {
      router.back();
      return;
    }
    try {
      await api.update(job.id, patch);
      router.back();
    } catch (e) {
      reportError(e);
      throw e;
    }
  };

  return (
    <KeyboardAvoidingView behavior="padding" style={styles.flex} keyboardVerticalOffset={keyboardOffset}>
      <Stack.Screen options={{ title: 'Edit job' }} />
      {error ? (
        <Text style={[styles.pad, { color: theme.danger }]}>{error}</Text>
      ) : !job ? (
        <ActivityIndicator style={styles.pad} color={theme.textDim} />
      ) : (
        <JobFormView
          api={api}
          initial={{ name: job.name, prompt: job.prompt, schedule: job.schedule, skills: job.skills }}
          originalSchedule={job.schedule}
          submitLabel="Save"
          onSubmit={save}
        />
      )}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({ flex: { flex: 1 }, pad: { padding: 16 } });

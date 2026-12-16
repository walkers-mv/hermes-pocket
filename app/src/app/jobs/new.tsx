/** New scheduled job. */
import { Redirect, router, Stack } from 'expo-router';
import { KeyboardAvoidingView, StyleSheet } from 'react-native';
import { JobFormView, type JobFormSubmit } from '@/components/JobForm';
import { useApp } from '@/lib/AppContext';
import { useJobsApi } from '@/lib/jobs';
import { useKeyboardOffset } from '@/components/glass';

export default function NewJobScreen() {
  // Glass fix #2: the KAV's parent starts at the measured header bottom (ScreenCanvas).
  const keyboardOffset = useKeyboardOffset();
  const { reportError } = useApp();
  const api = useJobsApi();
  if (!api) return <Redirect href="/pair" />;

  const create = async (v: JobFormSubmit) => {
    try {
      const job = await api.create(v);
      if (v.appDelivery !== 'off') {
        try {
          await api.setAppDelivery(job.id, v.appDelivery);
        } catch (e) {
          // The job exists; say so instead of failing the whole create.
          reportError(e);
          router.replace({ pathname: '/jobs/[id]', params: { id: job.id } });
          return;
        }
      }
      router.replace({ pathname: '/jobs/[id]', params: { id: job.id } });
    } catch (e) {
      reportError(e);
      throw e;
    }
  };

  return (
    <KeyboardAvoidingView behavior="padding" style={styles.flex} keyboardVerticalOffset={keyboardOffset}>
      <Stack.Screen options={{ title: 'New job' }} />
      <JobFormView api={api} withAppDelivery submitLabel="Create job" onSubmit={create} />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({ flex: { flex: 1 } });

import { router } from 'expo-router';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { formatWhen, runDuration, runOutcome, type JobRun } from '@/lib/jobs';
import { useTheme } from './theme';

/** The job's past runs, newest first; tap opens that run's log (its cron session). */
export function RunHistory({ jobId, runs, error }: { jobId: string; runs: JobRun[] | null; error: string | null }) {
  const theme = useTheme();
  if (error) return <Text style={{ color: theme.danger }}>{error}</Text>;
  if (!runs) return <ActivityIndicator color={theme.textDim} />;
  if (runs.length === 0) return <Text style={{ color: theme.textDim }}>No runs yet.</Text>;
  return (
    <View>
      {runs.map((r) => {
        const out = runOutcome(r);
        const dur = runDuration(r);
        return (
          <Pressable
            key={r.sessionId}
            onPress={() =>
              router.push({ pathname: '/jobs/[id]/runs/[sid]', params: { id: jobId, sid: r.sessionId, title: r.title ?? '' } })
            }
            style={({ pressed }) => [s.runRow, { borderColor: theme.border }, pressed && { backgroundColor: theme.surface }]}
            accessibilityRole="button"
            accessibilityHint="Opens the run log"
            testID={`run-${r.sessionId}`}
          >
            <View style={s.flex}>
              <Text style={{ color: theme.text, fontSize: 15 }}>{r.startedAt ? formatWhen(r.startedAt) : (r.title ?? r.sessionId)}</Text>
              {dur ? <Text style={{ color: theme.textDim, fontSize: 13 }}>{dur}</Text> : null}
            </View>
            <Text style={{ color: out.tone === 'error' ? theme.danger : out.tone === 'ok' ? theme.text : theme.textDim, fontSize: 13 }}>
              {out.label}
            </Text>
            <Text style={{ color: theme.textDim, marginLeft: 8 }}>›</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const s = StyleSheet.create({
  flex: { flex: 1 },
  runRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth },
});

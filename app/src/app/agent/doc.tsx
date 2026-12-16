/**
 * W3b-A read-only memory pages (D12): Memory (MEMORY.md), About you (USER.md),
 * Persona (SOUL.md), rendered as markdown. No edit: changes go through a chat
 * ("remember that…") or on the box.
 */
import { Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Markdown } from '@/components/Markdown';
import { font, typography, useTheme } from '@/components/theme';
import { youText } from '@/components/you/kit';
import { DOC_FILES, DOC_TITLES, fetchAgentMemory, isDocKey, routeMissing, type AgentMemory } from '@/lib/agent';
import { useApp } from '@/lib/AppContext';
import { relativeTime } from '@/lib/time';

export default function AgentDocScreen() {
  const { which } = useLocalSearchParams<{ which?: string }>();
  const key = isDocKey(which) ? which : 'memory';
  const theme = useTheme();
  const { client, conn, reportError } = useApp();
  const [mem, setMem] = useState<AgentMemory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!client || conn !== 'ok') return;
    let live = true;
    fetchAgentMemory(client).then(
      (m) => live && (setMem(m), setError(null)),
      (e: unknown) => {
        if (!routeMissing(e)) reportError(e);
        if (live) setError(routeMissing(e) ? 'Your bridge can’t show memory yet. Update and restart it on the box.' : e instanceof Error ? e.message : 'Couldn’t load');
      },
    );
    return () => {
      live = false;
    };
  }, [client, conn, attempt, reportError]);

  const doc = mem?.[key] ?? null;
  const partError = mem?.errors.find((e) => e.part === key)?.message ?? null;
  const r = doc?.mtime != null ? relativeTime(doc.mtime) : null;
  return (
    <SafeAreaView edges={['bottom']} style={styles.flex}>
      <Stack.Screen options={{ title: DOC_TITLES[key] }} />
      {error ? (
        <View style={styles.center}>
          <Text style={[styles.dim, { color: theme.textDim }]}>{error}</Text>
          <Pressable onPress={() => (setError(null), setAttempt((n) => n + 1))} accessibilityRole="button" style={styles.button}>
            <Text style={[youText.link, { color: theme.link }]}>Try again</Text>
          </Pressable>
        </View>
      ) : !mem ? (
        <ActivityIndicator style={styles.center} color={theme.textDim} />
      ) : !doc ? (
        <View style={styles.center}>
          <Text style={[styles.dim, { color: theme.textDim }]} testID="doc-missing">
            {partError ? `Couldn’t read ${DOC_FILES[key]}: ${partError}` : `${DOC_FILES[key]} is empty or missing on the box.`}
          </Text>
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.content}>
          <Text style={[styles.meta, { color: theme.textDim }]}>
            {DOC_FILES[key]} · read-only{r ? ` · changed ${r === 'now' ? 'just now' : `${r} ago`}` : ''}
          </Text>
          {doc.text.trim() ? <Markdown value={doc.text} /> : <Text style={[styles.dim, { color: theme.textDim }]}>Empty.</Text>}
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  content: { paddingHorizontal: 20, paddingTop: 16, paddingBottom: 32 },
  meta: { ...typography.meta, fontSize: 12, marginBottom: 12 },
  dim: { fontSize: 14, lineHeight: 20, ...font('400'), textAlign: 'center' },
  button: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16, marginTop: 8 },
});

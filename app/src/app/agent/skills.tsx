/** W3b-A read-only Skills page (D12): the agent's installed skills, as markdown. */
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Markdown } from '@/components/Markdown';
import { font, typography, useTheme } from '@/components/theme';
import { youText } from '@/components/you/kit';
import { fetchAgentSkills, routeMissing, skillsMarkdown } from '@/lib/agent';
import { useApp } from '@/lib/AppContext';
import type { Skill } from '@/lib/protocol';

export default function AgentSkillsScreen() {
  const theme = useTheme();
  const { client, conn, reportError } = useApp();
  const [skills, setSkills] = useState<Skill[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!client || conn !== 'ok') return;
    let live = true;
    // An older bridge has no /agent/skills; the S2 /skills route has the same shape.
    fetchAgentSkills(client)
      .catch((e: unknown) => (routeMissing(e) ? client.skills() : Promise.reject(e)))
      .then(
        (s) => live && (setSkills(s), setError(null)),
        (e: unknown) => {
          reportError(e);
          if (live) setError(e instanceof Error ? e.message : 'Couldn’t load skills');
        },
      );
    return () => {
      live = false;
    };
  }, [client, conn, attempt, reportError]);

  return (
    <SafeAreaView edges={['bottom']} style={styles.flex}>
      {error ? (
        <View style={styles.center}>
          <Text style={[styles.dim, { color: theme.textDim }]}>{error}</Text>
          <Pressable onPress={() => (setError(null), setAttempt((n) => n + 1))} accessibilityRole="button" style={styles.button}>
            <Text style={[youText.link, { color: theme.link }]}>Try again</Text>
          </Pressable>
        </View>
      ) : !skills ? (
        <ActivityIndicator style={styles.center} color={theme.textDim} />
      ) : (
        <ScrollView contentContainerStyle={styles.content}>
          <Text style={[styles.meta, { color: theme.textDim }]}>
            {skills.length} skill{skills.length === 1 ? '' : 's'} · read-only
          </Text>
          <Markdown value={skillsMarkdown(skills)} />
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

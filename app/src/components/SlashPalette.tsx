import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { PaletteEntry } from '@/lib/commands';
import { fonts, useTheme } from './theme';

/**
 * The composer's "/" palette (artboard 3). Unavailable commands stay listed,
 * greyed out, with the bridge's reason; tapping one does nothing.
 */
export function SlashPalette({ entries, onPick }: { entries: PaletteEntry[]; onPick: (e: PaletteEntry) => void }) {
  const theme = useTheme();
  if (entries.length === 0) {
    return (
      <View style={[styles.box, { backgroundColor: theme.surface, borderColor: theme.border }]}>
        <Text style={[styles.hint, styles.pad, { color: theme.textDim }]}>No matching command. Send to post it as a message.</Text>
      </View>
    );
  }
  return (
    <View style={[styles.box, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <ScrollView keyboardShouldPersistTaps="always">
        {entries.map((e) => {
          if (e.kind === 'command') {
            const off = !e.status.available;
            return (
              <Pressable
                key={`c:${e.command.name}`}
                disabled={off}
                onPress={() => onPick(e)}
                accessibilityRole="button"
                accessibilityState={{ disabled: off }}
                accessibilityLabel={`/${e.command.label}. ${off ? `Unavailable: ${e.status.reason}` : e.command.hint}`}
                style={({ pressed }) => [styles.row, { opacity: off ? 0.45 : pressed ? 0.6 : 1 }]}
              >
                <Text style={[styles.name, { color: theme.text }]}>/{e.command.label}</Text>
                <Text style={[styles.hint, { color: off ? theme.textDim : theme.textDim }]} numberOfLines={2}>
                  {off ? e.status.reason : e.command.hint}
                </Text>
              </Pressable>
            );
          }
          if (e.kind === 'prompt') {
            return (
              <Pressable
                key={`p:${e.prompt.id}`}
                onPress={() => onPick(e)}
                accessibilityRole="button"
                accessibilityLabel={`Saved prompt: ${e.prompt.title}`}
                style={({ pressed }) => [styles.row, { opacity: pressed ? 0.6 : 1 }]}
              >
                <Text style={[styles.name, { color: theme.link }]} numberOfLines={1}>
                  ★ {e.prompt.title}
                </Text>
              </Pressable>
            );
          }
          return (
            <Pressable
              key="manage"
              onPress={() => onPick(e)}
              accessibilityRole="button"
              style={({ pressed }) => [styles.row, { opacity: pressed ? 0.6 : 1 }]}
            >
              <Text style={[styles.hint, { color: theme.link }]}>Saved prompts…</Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { maxHeight: 280, marginHorizontal: 12, marginBottom: 6, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  row: { paddingHorizontal: 14, paddingVertical: 9 },
  pad: { padding: 14 },
  name: { fontSize: 15, fontWeight: '600', fontFamily: 'monospace' },
  hint: { fontSize: 13, marginTop: 2, fontFamily: fonts.regular },
});

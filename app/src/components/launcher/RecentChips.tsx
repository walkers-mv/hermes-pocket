/**
 * RD lane `launcher`: 2–4 resumable recent chat chips ("Pick up where you left off").
 * Tap opens `/session/[id]`.
 */
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '@/components/theme';
import { chatTitle, type ChatSession } from '@/lib/chatlist';

export const MAX_RECENT_CHIPS = 4;

export type RecentChipsProps = {
  sessions: ChatSession[];
  onOpenChat: (session: ChatSession) => void;
};

export function RecentChips({ sessions, onOpenChat }: RecentChipsProps) {
  const theme = useTheme();
  const chips = sessions.slice(0, MAX_RECENT_CHIPS);
  if (chips.length === 0) return null;

  return (
    <View style={styles.section} testID="launcher-recent-section">
      <Text style={[styles.tag, { color: theme.textDim }]} accessibilityRole="header">
        Pick up where you left off
      </Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.row}
        keyboardShouldPersistTaps="handled"
      >
        {chips.map((s) => {
          const label = chatTitle(s);
          return (
            <Pressable
              key={s.id}
              onPress={() => onOpenChat(s)}
              accessibilityRole="button"
              accessibilityLabel={`Open chat ${label}`}
              testID={`launcher-recent-${s.id}`}
              style={({ pressed }) => [
                styles.chip,
                {
                  backgroundColor: pressed ? theme.surfaceAlt : theme.surface,
                  borderColor: theme.border,
                },
              ]}
            >
              <Text style={[styles.chipText, { color: theme.text }]} numberOfLines={1}>
                {label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 10 },
  tag: {
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.66,
    textTransform: 'uppercase',
  },
  row: {
    flexDirection: 'row',
    gap: 8,
    paddingRight: 4,
  },
  chip: {
    minHeight: 44,
    maxWidth: 220,
    justifyContent: 'center',
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  chipText: {
    fontSize: 13,
    fontWeight: '500',
  },
});

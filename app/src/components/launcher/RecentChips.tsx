/**
 * RD lane `launcher`: 2–4 resumable recent chat chips ("Pick up where you left off").
 * Tap opens `/session/[id]`.
 */
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { sizes, typography, useTheme } from '@/components/theme';
import { chatTitle, type ChatSession } from '@/lib/chatlist';

export const MAX_RECENT_CHIPS = 4;
/** The launcher scroll body's horizontal padding, which the chip strip bleeds through. */
const EDGE = 20;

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
      <Text style={[typography.sectionLabel, { color: theme.textDim }]} accessibilityRole="header">
        Pick up where you left off
      </Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.bleed}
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
                  borderColor: theme.chipBorder,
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
  // Bleed to the screen edges (the launcher body pads EDGE); the inset lives in the content instead.
  bleed: { marginHorizontal: -EDGE },
  row: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: EDGE,
  },
  chip: {
    minHeight: 44,
    maxWidth: 220,
    justifyContent: 'center',
    borderRadius: sizes.iconButton / 2,
    borderWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  chipText: {
    ...typography.chip,
    fontSize: 14,
  },
});

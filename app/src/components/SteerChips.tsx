/**
 * STEER: what the user sent into the running turn, as compact right-aligned chips
 * after the live reply. Local only: a steer is not a message in Hermes history, so
 * the next history refresh drops these (see chat.ts `steers`).
 */
import { StyleSheet, Text, View } from 'react-native';
import type { SteerChip } from '@/lib/chat';
import { steerPreview } from '@/lib/useChat';
import { fonts, useTheme } from './theme';

export function SteerChips({ steers }: { steers: SteerChip[] }) {
  const theme = useTheme();
  return (
    <View style={styles.wrap}>
      {steers.map((s) => (
        <View
          key={s.id}
          testID="steer-chip"
          accessibilityLabel={`Steered: ${s.text}`}
          style={[styles.chip, { borderColor: theme.chipBorder, backgroundColor: theme.surface }]}
        >
          <Text style={[styles.text, { color: theme.textDim }]} numberOfLines={2}>
            steered · «{steerPreview(s.text)}»
          </Text>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignItems: 'flex-end', gap: 4, paddingTop: 4 },
  chip: { maxWidth: '85%', borderWidth: 1, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 5 },
  text: { fontSize: 12, lineHeight: 16, fontFamily: fonts.regular },
});

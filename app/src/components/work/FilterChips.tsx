/**
 * RD: the source/type chip row of the Work and Library tabs (wireframes C1/C2 `.chip`):
 * 34dp outline pills, the selected one filled with the text colour. Each chip keeps a
 * 44dp hit target. Horizontally scrollable when the labels don't fit.
 */
import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import { useTheme } from '../theme';

export type Chip<K extends string> = { key: K; label: string; count?: number | null; a11y?: string };

export function FilterChips<K extends string>({
  chips,
  value,
  onChange,
  testIDPrefix,
}: {
  chips: readonly Chip<K>[];
  value: K;
  onChange: (k: K) => void;
  testIDPrefix: string;
}) {
  const theme = useTheme();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.row}
      accessibilityRole="tablist"
      keyboardShouldPersistTaps="handled"
    >
      {chips.map((c) => {
        const on = c.key === value;
        const text = c.count !== undefined && c.count !== null ? `${c.label} ${c.count}` : c.label;
        return (
          <Pressable
            key={c.key}
            testID={`${testIDPrefix}-${c.key}`}
            onPress={() => onChange(c.key)}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            accessibilityLabel={c.a11y ?? text}
            hitSlop={{ top: 5, bottom: 5 }}
            style={({ pressed }) => [
              styles.chip,
              on ? { backgroundColor: theme.text, borderColor: theme.text } : { borderColor: theme.chipBorder },
              pressed && !on && { backgroundColor: theme.surface },
            ]}
          >
            <Text style={[styles.label, { color: on ? theme.bg : theme.text }]}>{text}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { gap: 6, paddingHorizontal: 16, paddingBottom: 12, alignItems: 'center' },
  chip: { height: 34, borderRadius: 17, borderWidth: 1.5, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' },
  label: { fontSize: 13 },
});

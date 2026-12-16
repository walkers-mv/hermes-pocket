/**
 * You → Appearance: System / Light / Dark (lib/appearance.ts).
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '@/components/theme';
import { useAppearance, type AppearancePref } from '@/lib/appearance';

const OPTIONS: { value: AppearancePref; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

export function AppearanceSetting() {
  const theme = useTheme();
  const [pref, setPref] = useAppearance();
  return (
    <View style={styles.section} testID="appearance-setting">
      <Text style={[styles.head, { color: theme.textDim }]} accessibilityRole="header">
        Appearance
      </Text>
      <View style={[styles.group, { backgroundColor: theme.surface }]} accessibilityRole="radiogroup">
        {OPTIONS.map((o) => {
          const on = pref === o.value;
          return (
            <Pressable
              key={o.value}
              onPress={() => setPref(o.value)}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              accessibilityLabel={o.value === 'system' ? 'System: follow the phone' : o.label}
              testID={`appearance-${o.value}`}
              style={({ pressed }) => [
                styles.opt,
                { backgroundColor: on ? theme.accent : pressed ? theme.surfaceAlt : 'transparent' },
              ]}
            >
              <Text style={[styles.optText, { color: on ? theme.accentText : theme.text }, on && styles.bold]}>{o.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { paddingHorizontal: 16, paddingTop: 16 },
  head: { fontSize: 11, fontWeight: '600', letterSpacing: 0.66, textTransform: 'uppercase', marginBottom: 6 },
  group: { borderRadius: 12, overflow: 'hidden', flexDirection: 'row', padding: 4, gap: 4 },
  opt: { flex: 1, minHeight: 44, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  optText: { fontSize: 15 },
  bold: { fontWeight: '700' },
});

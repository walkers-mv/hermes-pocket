/**
 * You → Appearance: System / Light / Dark (lib/appearance.ts).
 */
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { GlassCard } from '@/components/glass';
import { font, radii, sizes, useTheme } from '@/components/theme';
import { SectionLabel } from './kit';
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
      <SectionLabel>Appearance</SectionLabel>
      <GlassCard style={styles.group} accessibilityRole="radiogroup">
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
                on && Platform.OS === 'ios' && { shadowColor: theme.accent, shadowOpacity: 0.45, shadowRadius: theme.glow.radius / 2, shadowOffset: { width: 0, height: 0 } },
              ]}
            >
              <Text style={[styles.optText, { color: on ? theme.accentText : theme.text }, on ? font('600') : font('500')]}>{o.label}</Text>
            </Pressable>
          );
        })}
      </GlassCard>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { marginBottom: 22 },
  group: { flexDirection: 'row', padding: 5, gap: 5, borderRadius: radii.chip + 5 },
  opt: { flex: 1, minHeight: Math.max(44, sizes.chip), borderRadius: radii.chip, alignItems: 'center', justifyContent: 'center' },
  optText: { fontSize: 15 },
});

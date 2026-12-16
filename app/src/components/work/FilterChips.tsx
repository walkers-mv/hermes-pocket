/**
 * RD: the source/type chip row of the Work and Library tabs (glass boards G2/G3 `.chip`):
 * 38dp glass pills (surface fill, 1px chipBorder), the selected one filled with the accent
 * and its soft glow. Each chip keeps a 44dp+ hit target: the row pads above and below so
 * the hitSlop (and the glow) stay inside the ScrollView (touches outside it are clipped).
 * `secondary` (sub-filters) marks the selected chip with the soft accent tint instead.
 * Horizontally scrollable when the labels don't fit.
 */
import { useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View, type ViewStyle } from 'react-native';
import { AccentHalo } from '../glass';
import { font, radii, sizes, typography, useTheme, type Theme } from '../theme';

export type Chip<K extends string> = { key: K; label: string; count?: number | null; a11y?: string };

export function FilterChips<K extends string>({
  chips,
  value,
  onChange,
  testIDPrefix,
  secondary = false,
}: {
  chips: readonly Chip<K>[];
  value: K;
  onChange: (k: K) => void;
  testIDPrefix: string;
  secondary?: boolean;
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
        const lit = on && !secondary;
        return (
          <ChipGlow key={c.key} lit={lit}>
            <Pressable
              testID={`${testIDPrefix}-${c.key}`}
              onPress={() => onChange(c.key)}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              accessibilityLabel={c.a11y ?? text}
              hitSlop={{ top: 5, bottom: 5 }}
              style={({ pressed }) => [
                styles.chip,
                on
                  ? secondary
                    ? { backgroundColor: theme.successBg, borderColor: theme.successBg }
                    : { backgroundColor: theme.accent, borderColor: theme.accent }
                  : { backgroundColor: theme.surface, borderColor: theme.chipBorder },
                lit && Platform.OS === 'ios' ? glowShadow(theme.accent, theme.dark) : null,
                pressed && (on ? styles.pressed : { backgroundColor: theme.surfaceAlt }),
              ]}
            >
              <Text style={[styles.label, on && font('600'), { color: on ? (secondary ? theme.successText : theme.accentText) : theme.text }]}>{text}</Text>
            </Pressable>
          </ChipGlow>
        );
      })}
    </ScrollView>
  );
}

/**
 * The glass chip look for chip rows that aren't a FilterChips (Inbox filters, Wiki tags…):
 * surface pill with a chipBorder edge; selected = accent fill (+ iOS glow).
 */
export function glassChip(theme: Theme, on: boolean): ViewStyle {
  return on
    ? { backgroundColor: theme.accent, borderColor: theme.accent, ...accentGlow(theme) }
    : { backgroundColor: theme.surface, borderColor: theme.chipBorder };
}
/** The soft accent glow under an accent-filled button (iOS shadow; elsewhere no elevation, which can't be coloured). */
export function accentGlow(theme: Theme): ViewStyle | null {
  return Platform.OS === 'ios' ? glowShadow(theme.accent, theme.dark) : null;
}
export function glassChipText(theme: Theme, on: boolean) {
  return { color: on ? theme.accentText : theme.text, ...font(on ? '600' : '500') };
}

const glowShadow = (color: string, dark: boolean): ViewStyle => ({ shadowColor: color, shadowOpacity: 0.45, shadowRadius: 10, shadowOffset: { width: 0, height: dark ? 0 : 6 } });

/** The selected chip's glow off iOS: a static halo sized to the chip (iOS uses a coloured shadow). */
function ChipGlow({ lit, children }: { lit: boolean; children: React.ReactNode }) {
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  const halo = lit && Platform.OS !== 'ios';
  return (
    <View onLayout={halo ? (e) => setBox({ w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height }) : undefined}>
      {halo && box ? <AccentHalo width={box.w} height={box.h} radius={radii.chip} spread={8} /> : null}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  // Vertical padding leaves room for the 5dp hitSlop and the selected chip's glow.
  row: { gap: 8, paddingHorizontal: 20, paddingTop: 8, paddingBottom: 12, alignItems: 'center' },
  chip: { height: sizes.chip, borderRadius: radii.chip, borderWidth: 1, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
  label: { ...typography.chip },
  pressed: { opacity: 0.85 },
});

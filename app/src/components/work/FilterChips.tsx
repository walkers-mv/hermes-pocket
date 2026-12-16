/**
 * RD: the source/type chip row of the Work and Library tabs (glass boards G2/G3 `.chip`):
 * 38dp glass pills (surface fill, 1px chipBorder), the selected one filled with the accent
 * and its soft glow. Each chip keeps a 44dp+ hit target: the row pads above and below so
 * the hitSlop (and the glow) stay inside the ScrollView (touches outside it are clipped).
 * `secondary` (sub-filters) marks the selected chip with the soft accent tint instead.
 * Horizontally scrollable when the labels don't fit (FadingChipRow: the clipped right edge
 * fades out instead of slicing a chip mid-letter).
 */
import { LinearGradient } from 'expo-linear-gradient';
import { useState, type ReactNode } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View, type NativeScrollEvent, type NativeSyntheticEvent, type StyleProp, type ViewStyle } from 'react-native';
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
    <FadingChipRow>
      {chips.map((c) => {
        const on = c.key === value;
        const text = c.count !== undefined && c.count !== null ? `${c.label} ${c.count}` : c.label;
        const lit = on && !secondary;
        return (
          <GlowWrap key={c.key} lit={lit}>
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
          </GlowWrap>
        );
      })}
    </FadingChipRow>
  );
}

const FADE = 36;

/**
 * A horizontal chip row (tablist) whose right edge fades into the canvas while more chips
 * are off-screen, so the last visible chip never ends in a hard mid-letter cut. The fade
 * shows only while the row overflows and isn't scrolled to the end; it never takes touches.
 */
export function FadingChipRow({ children, contentStyle, testID }: { children: ReactNode; contentStyle?: StyleProp<ViewStyle>; testID?: string }) {
  const theme = useTheme();
  const [view, setView] = useState(0);
  const [content, setContent] = useState(0);
  const [x, setX] = useState(0);
  const more = content - view - x > 2;
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => setX(e.nativeEvent.contentOffset.x);
  return (
    <View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={[styles.row, contentStyle]}
        accessibilityRole="tablist"
        keyboardShouldPersistTaps="handled"
        onLayout={(e) => setView(e.nativeEvent.layout.width)}
        onContentSizeChange={(w) => setContent(w)}
        onScroll={onScroll}
        scrollEventThrottle={32}
        testID={testID}
      >
        {children}
      </ScrollView>
      {more ? (
        <LinearGradient
          pointerEvents="none"
          colors={[`${theme.bg}00`, theme.bg]}
          start={{ x: 0, y: 0.5 }}
          end={{ x: 1, y: 0.5 }}
          style={styles.fade}
          testID="chip-row-fade"
        />
      ) : null}
    </View>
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

/**
 * The soft accent glow off iOS: a static halo sized to its child (measured once on layout),
 * behind it. iOS uses a coloured shadow on the child instead, so this renders nothing extra there.
 */
export function GlowWrap({ lit, radius = radii.chip, spread = 8, children }: { lit: boolean; radius?: number; spread?: number; children: React.ReactNode }) {
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  const halo = lit && Platform.OS !== 'ios';
  return (
    <View onLayout={halo ? (e) => setBox({ w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height }) : undefined}>
      {halo && box ? <AccentHalo width={box.w} height={box.h} radius={radius} spread={spread} /> : null}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  // Vertical padding leaves room for the 5dp hitSlop and the selected chip's glow.
  row: { gap: 8, paddingHorizontal: 20, paddingTop: 8, paddingBottom: 12, alignItems: 'center' },
  fade: { position: 'absolute', top: 0, bottom: 0, right: 0, width: FADE },
  chip: { height: sizes.chip, borderRadius: radii.chip, borderWidth: 1, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center' },
  label: { ...typography.chip },
  pressed: { opacity: 0.85 },
});

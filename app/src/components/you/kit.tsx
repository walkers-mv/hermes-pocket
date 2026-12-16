/**
 * Glass building blocks for the You tab and the screens reached from it (redesign/glass
 * PLAN.md lane 4, board G4): section labels, glowing status dots and the two button looks
 * (accent GlowButton / surface chip). Aesthetic only: callers keep their own copy,
 * testIDs and behaviour.
 */
import type { ReactNode } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View, type AccessibilityState, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import { GlowButton } from '@/components/glass';
import { font, typography, useTheme, type Theme } from '@/components/theme';

/** Shared text styles (font families come from the theme; colours at the call site). */
export const youText = StyleSheet.create({
  label: { ...typography.sectionLabel, marginBottom: 10, marginLeft: 4 },
  rowLabel: { ...typography.meta },
  rowValue: { fontSize: 16, lineHeight: 22, ...font('400') },
  title: { ...typography.rowTitle },
  body: { ...typography.body, lineHeight: 21 },
  meta: { ...typography.meta, lineHeight: 18 },
  link: { fontSize: 16, ...font('600') },
  strong: { ...font('600') },
  mono: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' },
});

/** Warn / info note inside a card (warnBg pill). */
export const noteStyle = (theme: Theme): StyleProp<TextStyle> => [
  youText.meta,
  { color: theme.warnText, backgroundColor: theme.warnTint, borderColor: theme.warnEdge, borderWidth: StyleSheet.hairlineWidth, padding: 10, borderRadius: 12, overflow: 'hidden' },
];

/** "BOX", "PUSH NOTIFICATIONS": 12px 600 uppercase, textDim. The text is passed as is. */
export function SectionLabel({ children, style }: { children: ReactNode; style?: StyleProp<TextStyle> }) {
  const theme = useTheme();
  return (
    <Text style={[youText.label, { color: theme.textDim }, style]} accessibilityRole="header">
      {children}
    </Text>
  );
}

/**
 * A crisp 7px status dot (board G4). `glow` (online / accent dots only) adds a tight glow in
 * its own colour: iOS a small coloured shadow, Android plain views (it repeats per list row,
 * so no SVG): a 2px translucent ring. Muted / offline dots have no glow.
 */
export function StatusDot({ color, glow = false, testID }: { color: string; glow?: boolean; testID?: string }) {
  const iosGlow: ViewStyle | null =
    glow && Platform.OS === 'ios' ? { shadowColor: color, shadowOpacity: 0.75, shadowRadius: 3, shadowOffset: { width: 0, height: 0 } } : null;
  return (
    <View style={styles.dotBox} testID={testID} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {glow && Platform.OS !== 'ios' && <View testID="status-dot-ring" style={[styles.dotRing, { backgroundColor: color }]} />}
      <View style={[styles.dot, { backgroundColor: color }, iosGlow]} />
    </View>
  );
}

/** The dot colour for a status: ok = accent (glowing), bad = danger, otherwise textDim. */
export function dotColor(theme: Theme, tone: 'ok' | 'bad' | 'dim'): string {
  return tone === 'ok' ? theme.accent : tone === 'bad' ? theme.danger : theme.textDim;
}

type ButtonProps = {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  accessibilityState?: AccessibilityState;
  style?: StyleProp<ViewStyle>;
  /** Height; 48 default (full-width actions), 44 for inline. */
  size?: number;
};

/**
 * Full-width accent action with the glow under it. It grows with its label (minHeight
 * `size`, the text wraps at large font sizes); GlowButton sizes the halo from its layout.
 */
export function PrimaryButton({ label, onPress, disabled, busy, testID, accessibilityLabel, accessibilityState, style, size = 48 }: ButtonProps) {
  const theme = useTheme();
  return (
    <View style={style}>
      <GlowButton
        size={size}
        radius={size / 2}
        grow
        onPress={onPress}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={accessibilityState}
        testID={testID}
        style={styles.fill}
        contentStyle={styles.fill}
      >
        {busy ? <ActivityIndicator size="small" color={theme.accentText} /> : <Text style={[styles.btnText, font('600'), { color: theme.accentText }]}>{label}</Text>}
      </GlowButton>
    </View>
  );
}

/** Secondary action: a surface chip (translucent fill, chipBorder), text in `color` (default text). */
export function ChipButton({ label, onPress, disabled, busy, testID, accessibilityLabel, accessibilityState, style, size = 48, color }: ButtonProps & { color?: string }) {
  const theme = useTheme();
  const fg = color ?? theme.text;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={accessibilityState}
      testID={testID}
      style={({ pressed }) => [
        styles.chip,
        { minHeight: size, borderRadius: size / 2, backgroundColor: theme.surface, borderColor: theme.chipBorder },
        pressed && { backgroundColor: theme.surfaceAlt },
        disabled && !busy && styles.disabled,
        style,
      ]}
    >
      {busy ? <ActivityIndicator size="small" color={fg} /> : <Text style={[styles.btnText, font('500'), { color: fg }]}>{label}</Text>}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  dotBox: { width: 7, height: 7, marginRight: 8 },
  dot: { width: 7, height: 7, borderRadius: 3.5 },
  dotRing: { position: 'absolute', left: -2, top: -2, width: 11, height: 11, borderRadius: 5.5, opacity: 0.25 },
  fill: { width: '100%' },
  btnText: { fontSize: 15, lineHeight: 20, textAlign: 'center' },
  chip: { borderWidth: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
  disabled: { opacity: 0.5 },
});

/**
 * EdgeFade: a short gradient where scrolling content meets a fixed bar, so content dissolves
 * into the bar instead of being cut by a hard line. It sits OVER the content (pointer-
 * transparent), fades from clear to the canvas colour, and blurs nothing (list rows stay crisp
 * and cheap). BlurBar draws one with `fade`; ScreenCanvas draws one under a stack header.
 */
import { LinearGradient } from 'expo-linear-gradient';
import { StyleSheet, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '@/components/theme';

export const EDGE_FADE_HEIGHT = 18;

/** `#RRGGBB` + alpha → rgba(); other colour strings pass through. */
export function withAlpha(color: string, alpha: number): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  if (!m) return color;
  return `rgba(${parseInt(m[1], 16)},${parseInt(m[2], 16)},${parseInt(m[3], 16)},${alpha})`;
}

/**
 * `edge`: which side of the fade the bar is on. 'bottom' = a bar BELOW the content (tab bar,
 * dock): clear at the top, canvas at the bottom. 'top' = a bar ABOVE it (header).
 */
export function EdgeFade({ edge, height = EDGE_FADE_HEIGHT, style, testID = 'edge-fade' }: { edge: 'top' | 'bottom'; height?: number; style?: StyleProp<ViewStyle>; testID?: string }) {
  const theme = useTheme();
  const solid = withAlpha(theme.bg, 0.55);
  const clear = withAlpha(theme.bg, 0);
  return (
    <LinearGradient
      testID={testID}
      pointerEvents="none"
      colors={edge === 'bottom' ? [clear, solid] : [solid, clear]}
      start={{ x: 0, y: 0 }}
      end={{ x: 0, y: 1 }}
      style={[styles.fade, { height }, style]}
    />
  );
}

const styles = StyleSheet.create({ fade: { position: 'absolute', left: 0, right: 0 } });

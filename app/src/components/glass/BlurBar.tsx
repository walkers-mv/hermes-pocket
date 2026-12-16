/**
 * BlurBar: real blur for FIXED parts only (tab bar, stack headers, composer dock). List cards
 * use GlassCard (translucent fill, no blur).
 *
 * iOS/web: BlurView blurs whatever is behind it. Android: dimezis blur of the GlassRoot
 * backdrop (blurMethod 'dimezisBlurViewSdk31Plus': Android 12+ blurs via RenderNode; older
 * devices and anything outside a GlassRoot get no blur). In every case the token `fill`
 * (default `theme.dock`) is laid on top, so the bar reads the same with or without blur.
 */
import { BlurView } from 'expo-blur';
import { Platform, StyleSheet, View, type ViewProps } from 'react-native';
import { useTheme } from '@/components/theme';
import { useBlurTarget } from './GlassRoot';

export type BlurBarProps = ViewProps & {
  /** Translucent fill over the blur: `theme.tabBar` for the tab bar, `theme.dock` (default) for docks/headers. */
  fill?: string;
  /** Blur strength, 1–100 (the boards use CSS blur 18–20px). */
  intensity?: number;
};

export function BlurBar({ fill, intensity = 40, style, children, ...rest }: BlurBarProps) {
  const theme = useTheme();
  const target = useBlurTarget();
  const android = Platform.OS === 'android' && target ? { blurTarget: target, blurMethod: 'dimezisBlurViewSdk31Plus' as const } : null;
  return (
    <View {...rest} style={[styles.bar, style]}>
      <BlurView testID="blur-bar-blur" pointerEvents="none" style={StyleSheet.absoluteFill} tint={theme.blurTint} intensity={intensity} {...android} />
      <View testID="blur-bar-fill" pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: fill ?? theme.dock }]} />
      {children}
    </View>
  );
}

const styles = StyleSheet.create({ bar: { overflow: 'hidden' } });

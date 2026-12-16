/**
 * BlurBar: real blur for FIXED parts only (tab bar, stack headers, composer dock). List cards
 * use GlassCard (translucent fill, no blur).
 *
 * iOS/web: BlurView blurs whatever is behind it. Android: dimezis blur of the GlassRoot
 * backdrop (blurMethod 'dimezisBlurViewSdk31Plus': Android 12+ blurs via RenderNode; older
 * devices and anything outside a GlassRoot get no blur). In every case the token `fill`
 * (default `theme.dock`) is laid on top, so the bar reads the same with or without blur.
 *
 * Glass polish #2 (bars read as opaque slabs on Android): expo-blur's Android view lays its
 * own tint under our fill, alpha = intensity% x 0.69 (dark) / 0.78 (light): at intensity 40
 * that was a ~0.3 grey layer, so with the fill on top the bar was 70–80% opaque and the
 * orbs barely showed. Android now runs a low intensity (tint ~0.1) with a blurReductionFactor
 * below 1, which keeps the blur radius at ~20px (radius = intensity / factor), and the
 * dock/tabBar fills are lighter (0.48–0.58).
 *
 * `fade` adds an EdgeFade on the content side, so content meeting the bar dissolves
 * into it instead of being cut off.
 */
import { BlurView } from 'expo-blur';
import { Platform, StyleSheet, View, type ViewProps, type ViewStyle } from 'react-native';
import { useTheme } from '@/components/theme';
import { EdgeFade } from './EdgeFade';
import { useBlurTarget } from './GlassRoot';

export type BlurBarProps = ViewProps & {
  /** Translucent fill over the blur: `theme.tabBar` for the tab bar, `theme.dock` (default) for docks/headers. */
  fill?: string;
  /** Blur strength, 1–100 on iOS/web (the boards use CSS blur 18–20px). Android uses its own tuning. */
  intensity?: number;
  /** Fade the content into the bar: 'above' for a bar below the content (dock, tab bar), 'below' for a header. */
  fade?: 'above' | 'below';
};

/** Android: tint alpha = ANDROID_INTENSITY% x ~0.7 ≈ 0.1; blur radius = ANDROID_INTENSITY / factor = 20px. */
export const ANDROID_INTENSITY = 14;
export const ANDROID_BLUR_RADIUS = 20;

const RADIUS_KEYS = ['borderRadius', 'borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomLeftRadius', 'borderBottomRightRadius'] as const;

export function BlurBar({ fill, intensity = 40, fade, style, children, ...rest }: BlurBarProps) {
  const theme = useTheme();
  const target = useBlurTarget();
  const android = Platform.OS === 'android';
  const blurProps =
    android && target
      ? { blurTarget: target, blurMethod: 'dimezisBlurViewSdk31Plus' as const, intensity: ANDROID_INTENSITY, blurReductionFactor: ANDROID_INTENSITY / ANDROID_BLUR_RADIUS }
      : { intensity: android ? ANDROID_INTENSITY : intensity };
  // The blur + fill are clipped to the bar's rounded box; the bar itself does not clip, so a fade can sit outside it.
  const flat = (StyleSheet.flatten(style) ?? {}) as ViewStyle;
  const radii: ViewStyle = {};
  for (const k of RADIUS_KEYS) if (flat[k] != null) (radii as Record<string, unknown>)[k] = flat[k];
  return (
    <View {...rest} style={style}>
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.clip, radii]}>
        <BlurView testID="blur-bar-blur" pointerEvents="none" style={StyleSheet.absoluteFill} tint={theme.blurTint} {...blurProps} />
        <View testID="blur-bar-fill" pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: fill ?? theme.dock }]} />
      </View>
      {fade && <EdgeFade edge={fade === 'above' ? 'bottom' : 'top'} style={fade === 'above' ? styles.fadeAbove : styles.fadeBelow} testID="blur-bar-fade" />}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  clip: { overflow: 'hidden' },
  fadeAbove: { bottom: '100%' },
  fadeBelow: { top: '100%' },
});

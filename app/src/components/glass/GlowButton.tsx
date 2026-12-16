/**
 * Accent-filled button with the soft accent glow under it (mic, send, primary actions, the
 * selected filter chip). iOS: a coloured shadow. Android/web: AccentHalo, a static SVG
 * radial halo behind the button (no elevation, which can't be coloured or soft).
 */
import { useId, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View, type LayoutChangeEvent, type PressableProps, type StyleProp, type ViewStyle } from 'react-native';
import Svg, { Defs, RadialGradient, Rect, Stop } from 'react-native-svg';
import { font, useTheme } from '@/components/theme';
import { stopProps } from './svgColor';

const svgId = (raw: string) => raw.replace(/[^a-zA-Z0-9_-]/g, '');

/** Default halo reach past the button edge, and its cap as a share of the button's short side. */
export const HALO_SPREAD = 10;
export const HALO_MAX_SHARE = 0.2;

/** The halo's falloff past the button edge: an eased (roughly Gaussian) curve, one smooth ring. */
const FALLOFF: readonly [number, number][] = [
  [0, 1],
  [0.18, 0.62],
  [0.4, 0.3],
  [0.65, 0.1],
  [1, 0],
];

/**
 * A soft glow around a width x height box; absolutely positioned behind its siblings.
 *
 * Glass polish #3: the glow starts AT the button edge and falls off once, smoothly (no
 * plateau, so no bullseye), and `spread` is capped at 20% of the box's short side (a 52dp
 * mic glows ~10dp, so it stays inside a dock with 12dp padding). The glow token is rgba and
 * react-native-svg ignores a stop colour's alpha, so it was being drawn fully opaque: stopProps() fixes that.
 */
export function AccentHalo({ width, height, radius, spread = HALO_SPREAD, color }: { width: number; height: number; radius: number; spread?: number; color?: string }) {
  const theme = useTheme();
  const id = `halo${svgId(useId())}`;
  const s = Math.max(0, Math.min(spread, Math.round(Math.min(width, height) * HALO_MAX_SHARE)));
  const w = width + s * 2;
  const h = height + s * 2;
  const c = color ?? theme.glow.color;
  // A radial gradient over the halo box: offset 0..1 maps centre..edge on each axis, so the
  // button edge sits at (short side / 2) / (halo short side / 2). The inside is hidden by the button.
  const edge = Math.min(width, height) / Math.min(w, h);
  return (
    <View pointerEvents="none" style={[styles.halo, { left: -s, top: -s, width: w, height: h }]} testID="accent-halo">
      <Svg width={w} height={h}>
        <Defs>
          <RadialGradient id={id} cx="50%" cy="50%" rx="50%" ry="50%">
            {[
              <Stop key="c" offset="0" {...stopProps(c)} />,
              ...FALLOFF.map(([t, o]) => <Stop key={t} offset={String(edge + (1 - edge) * t)} {...stopProps(c, o)} />),
            ]}
          </RadialGradient>
        </Defs>
        <Rect x={0} y={0} width={w} height={h} rx={Math.min(radius + s, h / 2)} fill={`url(#${id})`} />
      </Svg>
    </View>
  );
}

export type GlowButtonProps = Omit<PressableProps, 'style' | 'children'> & {
  /**
   * Height (and width when `width` is omitted): 52 for the mic/send, 44 for icon buttons.
   * For a text button (`grow`) it is the MINIMUM height: the label may wrap at large font sizes.
   */
  size?: number;
  width?: number;
  /** Default: size / 2 (a circle / pill). */
  radius?: number;
  /** Outer box (margins, alignSelf). */
  style?: StyleProp<ViewStyle>;
  /** Inner pressable box (padding, row layout). */
  contentStyle?: StyleProp<ViewStyle>;
  /** Turn the glow off (e.g. while disabled it is off anyway). */
  glow?: boolean;
  /**
   * Text-bearing button: minHeight instead of a fixed height, vertical padding, and the halo
   * sized from the measured layout. Default: on when `children` is a string; icon-only
   * buttons keep their fixed size.
   */
  grow?: boolean;
  /** A string renders as accentText 600; anything else (an icon in theme.accentText) as is. */
  children?: React.ReactNode;
};

export function GlowButton({ size = 52, width, radius, style, contentStyle, glow = true, grow, disabled, children, onLayout, ...rest }: GlowButtonProps) {
  const theme = useTheme();
  const w = width ?? size;
  const r = radius ?? size / 2;
  const lit = glow && !disabled;
  const growing = grow ?? typeof children === 'string';
  // The halo follows the button's real box once laid out (a text button can be wider/taller than `size`).
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);
  const measure = (e: LayoutChangeEvent) => {
    onLayout?.(e);
    if (!growing) return;
    const { width: lw, height: lh } = e.nativeEvent.layout;
    const next = { width: Math.round(lw), height: Math.round(lh) };
    setBox((b) => (b && b.width === next.width && b.height === next.height ? b : next));
  };
  const haloW = growing && box ? box.width : w;
  const haloH = growing && box ? box.height : size;
  const dims: ViewStyle = growing ? { width: w, minHeight: size } : { width: w, height: size };
  const iosGlow: ViewStyle | null =
    lit && Platform.OS === 'ios' ? { shadowColor: theme.accent, shadowOpacity: 0.45, shadowRadius: theme.glow.radius / 2, shadowOffset: { width: 0, height: theme.dark ? 0 : 6 } } : null;
  return (
    <View style={[dims, style]}>
      {lit && Platform.OS !== 'ios' && <AccentHalo width={haloW} height={haloH} radius={Math.min(r, haloH / 2)} />}
      <Pressable
        {...rest}
        onLayout={measure}
        disabled={disabled}
        style={({ pressed }) => [
          styles.button,
          dims,
          growing && styles.grow,
          { borderRadius: r, backgroundColor: theme.accent },
          iosGlow,
          pressed && styles.pressed,
          disabled && styles.disabled,
          contentStyle,
        ]}
      >
        {typeof children === 'string' ? <Text style={[styles.label, font('600'), { color: theme.accentText }]}>{children}</Text> : children}
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  halo: { position: 'absolute' },
  button: { alignItems: 'center', justifyContent: 'center' },
  grow: { paddingVertical: 10, paddingHorizontal: 16 },
  pressed: { opacity: 0.85 },
  disabled: { opacity: 0.5 },
  label: { fontSize: 15, textAlign: 'center' },
});

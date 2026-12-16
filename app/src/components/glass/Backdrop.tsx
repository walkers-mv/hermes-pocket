/**
 * Glass backdrop: the three soft orbs behind everything (redesign/glass PLAN.md "Orbs").
 * Rendered ONCE by GlassRoot behind the root navigator; static SVG radial gradients, no
 * per-frame cost. The mockups use a CSS blur(60–70px) on solid discs; a radial gradient
 * with a held core and a long falloff reads the same.
 */
import { memo } from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import Svg, { Circle, Defs, RadialGradient, Stop } from 'react-native-svg';
import { useTheme, type Orb } from '@/components/theme';

function OrbsSvg({ orbs, width, height }: { orbs: readonly Orb[]; width: number; height: number }) {
  return (
    <Svg width={width} height={height} testID="glass-backdrop-svg">
      <Defs>
        {orbs.map((o, i) => (
          <RadialGradient key={i} id={`glassOrb${i}`} cx="50%" cy="50%" r="50%">
            <Stop offset="0" stopColor={o.color} stopOpacity={o.opacity} />
            <Stop offset="0.45" stopColor={o.color} stopOpacity={o.opacity * 0.8} />
            <Stop offset="0.75" stopColor={o.color} stopOpacity={o.opacity * 0.3} />
            <Stop offset="1" stopColor={o.color} stopOpacity={0} />
          </RadialGradient>
        ))}
      </Defs>
      {orbs.map((o, i) => (
        <Circle key={i} cx={o.cx * width} cy={o.cy * height} r={o.r * width} fill={`url(#glassOrb${i})`} />
      ))}
    </Svg>
  );
}
const MemoOrbs = memo(OrbsSvg);

/** Full-bleed orbs over `theme.bg`. Pointer-transparent; place it first (behind) in a filled container. */
export function Backdrop() {
  const theme = useTheme();
  const { width, height } = useWindowDimensions();
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: theme.bg }]} testID="glass-backdrop">
      <MemoOrbs orbs={theme.orbs} width={width} height={height} />
    </View>
  );
}

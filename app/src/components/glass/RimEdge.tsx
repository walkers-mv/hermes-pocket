/**
 * RimEdge: the glowing gradient edge (at most ONE per screen: chat input, home composer, or the
 * Inbox/Agenda/Box card).
 *
 * Glass polish #1: a true `width` px stroke. An SVG rounded rect is stroked with the rim
 * gradient and the interior is a separate rect filled with exactly `rim.fill`, so no gradient
 * shows through the (translucent) fill: no green wash or seam in dark, no mint wash in light
 * (the light rim keeps its white mid-stop). The gradient runs along the board's CSS angle in
 * the box's own pixels (CSS gradient-line length), so a wide pill reads like the board.
 * The outer halo is an iOS shadow; Android shows the stroke alone. Until the first layout the
 * content box carries the fill itself (no flash of an unfilled field).
 */
import { useId, useState } from 'react';
import { Platform, StyleSheet, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from 'react-native';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { useTheme } from '@/components/theme';
import { stopProps } from './svgColor';

export type RimEdgeProps = {
  /** Radius of the content; the stroke's outer radius is radius + width. */
  radius: number;
  /** Stroke thickness (1.5 on the boards). */
  width?: number;
  /** Outer box: margins, flex, position. */
  style?: StyleProp<ViewStyle>;
  /** The filled content box: padding, height, row layout. */
  contentStyle?: StyleProp<ViewStyle>;
  /** Override the content fill (default `theme.rim.fill`). */
  fill?: string;
  testID?: string;
  children?: React.ReactNode;
};

/** CSS linear-gradient(angle) endpoints for a w x h box, in that box's pixels. */
export function cssGradientLine(angleDeg: number, w: number, h: number) {
  const a = (angleDeg * Math.PI) / 180;
  const dx = Math.sin(a);
  const dy = -Math.cos(a);
  const half = (Math.abs(w * dx) + Math.abs(h * dy)) / 2;
  const cx = w / 2;
  const cy = h / 2;
  return { x1: cx - dx * half, y1: cy - dy * half, x2: cx + dx * half, y2: cy + dy * half };
}

export function RimEdge({ radius, width = 1.5, style, contentStyle, fill, testID, children }: RimEdgeProps) {
  const theme = useTheme();
  const { rim } = theme;
  const id = `rim${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  const onLayout = (e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    const h = e.nativeEvent.layout.height;
    setBox((b) => (b && b.w === w && b.h === h ? b : { w, h }));
  };
  const fillColor = fill ?? rim.fill;
  const glow: ViewStyle | null =
    Platform.OS === 'ios' ? { shadowColor: rim.glow, shadowOpacity: 1, shadowRadius: 14, shadowOffset: { width: 0, height: 0 } } : null;
  const line = box ? cssGradientLine(rim.angle, box.w, box.h) : null;
  return (
    <View style={[glow, style]} testID={testID} onLayout={onLayout}>
      {box && line && box.w > width * 2 && box.h > width * 2 && (
        <Svg pointerEvents="none" width={box.w} height={box.h} style={StyleSheet.absoluteFill} testID={testID ? `${testID}-stroke` : 'rim-edge-stroke'}>
          <Defs>
            <LinearGradient id={id} gradientUnits="userSpaceOnUse" x1={line.x1} y1={line.y1} x2={line.x2} y2={line.y2}>
              {rim.colors.map((c, i) => (
                <Stop key={i} offset={String(rim.locations[i])} {...stopProps(c)} />
              ))}
            </LinearGradient>
          </Defs>
          {/* Interior: exactly the fill, inside the stroke (no gradient under it). */}
          <Rect x={width} y={width} width={box.w - width * 2} height={box.h - width * 2} rx={radius} fill={fillColor} />
          {/* The rim: a stroke centred `width / 2` in from the outer edge, outer radius radius + width. */}
          <Rect
            x={width / 2}
            y={width / 2}
            width={box.w - width}
            height={box.h - width}
            rx={radius + width / 2}
            fill="none"
            stroke={`url(#${id})`}
            strokeWidth={width}
          />
        </Svg>
      )}
      <View
        testID={testID ? `${testID}-content` : undefined}
        style={[styles.content, { margin: width, borderRadius: radius, backgroundColor: box ? 'transparent' : fillColor }, contentStyle]}
      >
        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({ content: { flexGrow: 1, overflow: 'hidden' } });

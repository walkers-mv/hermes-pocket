/**
 * ChromeRing: the metallic ring behind the ACTIVE tab icon (both modes). RN has no conic
 * gradient, so the board's multi-stop chrome runs as a diagonal SVG gradient on the stroke
 * of a rounded rect, filled with `theme.chrome.inner`. Children (the icon) sit centred on top.
 */
import { useId } from 'react';
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { radii, sizes, useTheme } from '@/components/theme';
import { stopProps } from './svgColor';

export type ChromeRingProps = {
  width?: number;
  height?: number;
  radius?: number;
  /** Ring thickness (2 on the boards). */
  stroke?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  children?: React.ReactNode;
};

export function ChromeRing({ width = sizes.tabIcon.width, height = sizes.tabIcon.height, radius = radii.tabIcon, stroke = 2, style, testID = 'chrome-ring', children }: ChromeRingProps) {
  const theme = useTheme();
  const { chrome } = theme;
  const id = `chrome${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const shadow: ViewStyle | null =
    Platform.OS === 'ios' ? { shadowColor: chrome.shadow, shadowOpacity: chrome.shadowOpacity, shadowRadius: 6, shadowOffset: { width: 0, height: 4 } } : null;
  return (
    <View style={[styles.box, { width, height }, shadow, style]} testID={testID}>
      <Svg width={width} height={height} style={StyleSheet.absoluteFill}>
        <Defs>
          <LinearGradient id={id} x1="0" y1="0" x2="1" y2="1">
            {chrome.colors.map((c, i) => (
              <Stop key={i} offset={String(chrome.locations[i])} {...stopProps(c)} />
            ))}
          </LinearGradient>
        </Defs>
        <Rect
          x={stroke / 2}
          y={stroke / 2}
          width={width - stroke}
          height={height - stroke}
          rx={radius - stroke / 2}
          fill={chrome.inner}
          stroke={`url(#${id})`}
          strokeWidth={stroke}
        />
      </Svg>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({ box: { alignItems: 'center', justifyContent: 'center' } });

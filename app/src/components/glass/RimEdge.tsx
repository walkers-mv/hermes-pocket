/**
 * RimEdge: the glowing gradient edge (at most ONE per screen: chat input, home composer, or the
 * Inbox/Agenda/Box card). A LinearGradient `width` px larger than the content on every side,
 * with the content (`theme.rim.fill`) on top. The outer halo is an iOS shadow; Android shows
 * the gradient edge alone.
 */
import { LinearGradient } from 'expo-linear-gradient';
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '@/components/theme';

export type RimEdgeProps = {
  /** Radius of the content; the gradient's is radius + width. */
  radius: number;
  /** Edge thickness (1.5 on the boards). */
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

export function RimEdge({ radius, width = 1.5, style, contentStyle, fill, testID, children }: RimEdgeProps) {
  const theme = useTheme();
  const { rim } = theme;
  const glow: ViewStyle | null =
    Platform.OS === 'ios' ? { shadowColor: rim.glow, shadowOpacity: 1, shadowRadius: 14, shadowOffset: { width: 0, height: 0 } } : null;
  return (
    <View style={[glow, style]} testID={testID}>
      <LinearGradient
        testID={testID ? `${testID}-gradient` : 'rim-edge-gradient'}
        colors={rim.colors}
        locations={rim.locations}
        start={rim.start}
        end={rim.end}
        style={[styles.flexFill, { borderRadius: radius + width, padding: width }]}
      >
        <View style={[styles.flexFill, { borderRadius: radius, backgroundColor: fill ?? rim.fill, overflow: 'hidden' }, contentStyle]}>{children}</View>
      </LinearGradient>
    </View>
  );
}

const styles = StyleSheet.create({ flexFill: { flexGrow: 1 } });

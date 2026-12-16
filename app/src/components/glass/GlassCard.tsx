/**
 * GlassCard: translucent list/section card (no blur: cards scroll). `theme.card` fill,
 * 1px `theme.cardEdge`, radius 20, edge highlight + lift from `theme.cardShadow`. Pass onPress/onLongPress to make it a Pressable.
 */
import { Pressable, StyleSheet, View, type PressableProps, type StyleProp, type ViewProps, type ViewStyle } from 'react-native';
import { radii, useTheme, type Theme } from '@/components/theme';

type Common = { radius?: number; style?: StyleProp<ViewStyle>; children?: React.ReactNode };
export type GlassCardProps = Common &
  (
    | (Omit<ViewProps, 'style'> & { onPress?: undefined; onLongPress?: undefined })
    | (Omit<PressableProps, 'style' | 'children'> & { onPress?: PressableProps['onPress']; onLongPress?: PressableProps['onLongPress'] })
  );

/**
 * Glass polish #4: edge + lift via RN `boxShadow` (theme.cardShadow) on iOS and Android 9+:
 * a top inner highlight, in light mode an outer hairline, and the soft lift. Outset shadows are
 * clipped outside the card, so (unlike elevation) nothing darkens the translucent fill.
 */
export function cardStyle(theme: Theme, radius: number = radii.card): ViewStyle {
  return {
    backgroundColor: theme.card,
    borderColor: theme.cardEdge,
    borderWidth: 1,
    borderRadius: radius,
    boxShadow: theme.cardShadow,
  };
}

export function GlassCard({ radius = radii.card, style, children, ...rest }: GlassCardProps) {
  const theme = useTheme();
  const base = [cardStyle(theme, radius), styles.pad, style];
  if (rest.onPress || rest.onLongPress) {
    return (
      <Pressable {...(rest as PressableProps)} style={({ pressed }) => [base, pressed && styles.pressed]}>
        {children}
      </Pressable>
    );
  }
  return (
    <View {...(rest as ViewProps)} style={base}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({ pad: { padding: 16 }, pressed: { opacity: 0.85 } });

/**
 * A list row with one action per swipe direction (chat list v2: right = pin,
 * left = archive). Core RN only (PanResponder + Animated), so it adds no
 * native module. Horizontal drags past THRESHOLD fire the action on release;
 * vertical drags stay with the list's scroll. Screen readers get the same
 * actions through accessibilityActions.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Animated, PanResponder, StyleSheet, Text, View } from 'react-native';
import { font, radii, sizes, useTheme } from '@/components/theme';

export const SWIPE_THRESHOLD = 80;
/** Gap between the pill and the screen edge, and between the pill and the row's content. */
const PILL_MARGIN = 8;
const PILL_GAP = 4;

export type SwipeAction = { label: string; color: string; textColor: string; onAction: () => void };

/** Mutable holder for the newest actions, read by the long-lived responder. */
class Latest {
  constructor(
    public left: SwipeAction,
    public right: SwipeAction,
  ) {}
  set(left: SwipeAction, right: SwipeAction) {
    this.left = left;
    this.right = right;
  }
}

export function SwipeRow({
  left,
  right,
  children,
  testID,
  contentInset = 0,
}: {
  /** Revealed by swiping right. */
  left: SwipeAction;
  /** Revealed by swiping left. */
  right: SwipeAction;
  children: ReactNode;
  testID?: string;
  /** Horizontal padding inside the (transparent) row before its content starts: widens the clear strip the pill may use. */
  contentInset?: number;
}) {
  const theme = useTheme();
  const [dx] = useState(() => new Animated.Value(0));
  // At the threshold the row has moved SWIPE_THRESHOLD, so its content clears
  // SWIPE_THRESHOLD + contentInset from the edge: the whole pill fits there when the action fires.
  const pillMax = { maxWidth: SWIPE_THRESHOLD + contentInset - PILL_MARGIN - PILL_GAP };

  // Created once: the list re-renders on every poll, and a responder rebuilt
  // mid-drag would lose its gesture state. The latest actions live in `latest`.
  const [latest] = useState(() => new Latest(left, right));
  useEffect(() => latest.set(left, right));
  const [responder] = useState(() =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_e, g) => Math.abs(g.dx) > 12 && Math.abs(g.dx) > Math.abs(g.dy) * 1.5,
        onPanResponderTerminationRequest: () => false,
        onPanResponderMove: (_e, g) => dx.setValue(g.dx),
        onPanResponderRelease: (_e, g) => {
          if (g.dx > SWIPE_THRESHOLD) latest.left.onAction();
          else if (g.dx < -SWIPE_THRESHOLD) latest.right.onAction();
          Animated.spring(dx, { toValue: 0, useNativeDriver: true, bounciness: 0 }).start();
        },
        onPanResponderTerminate: () => Animated.spring(dx, { toValue: 0, useNativeDriver: true }).start(),
      }),
  );

  const leftOpacity = dx.interpolate({ inputRange: [0, SWIPE_THRESHOLD], outputRange: [0, 1], extrapolate: 'clamp' });
  const rightOpacity = dx.interpolate({ inputRange: [-SWIPE_THRESHOLD, 0], outputRange: [1, 0], extrapolate: 'clamp' });

  return (
    <View
      testID={testID}
      accessibilityActions={[
        { name: 'left', label: left.label },
        { name: 'right', label: right.label },
      ]}
      onAccessibilityAction={(e) => (e.nativeEvent.actionName === 'left' ? left.onAction() : right.onAction())}
    >
      {/* Glass: the action is a pill in the strip the row uncovers, not a full-bleed fill
          (rows are transparent over the backdrop). */}
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.under, { opacity: leftOpacity }]}>
        <View style={[styles.pill, pillMax, { backgroundColor: left.color, borderColor: theme.chipBorder }]}>
          <Text style={[styles.label, { color: left.textColor }]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
            {left.label}
          </Text>
        </View>
      </Animated.View>
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.under, styles.underRight, { opacity: rightOpacity }]}>
        <View style={[styles.pill, pillMax, { backgroundColor: right.color, borderColor: theme.chipBorder }]}>
          <Text style={[styles.label, { color: right.textColor }]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
            {right.label}
          </Text>
        </View>
      </Animated.View>
      <Animated.View style={{ transform: [{ translateX: dx }] }} {...responder.panHandlers}>
        {children}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  under: { justifyContent: 'center', alignItems: 'flex-start', paddingHorizontal: PILL_MARGIN },
  underRight: { alignItems: 'flex-end' },
  pill: { height: sizes.chip, borderRadius: radii.chip, borderWidth: 1, paddingHorizontal: 12, justifyContent: 'center', alignItems: 'center' },
  label: { fontSize: 14, ...font('600') },
});

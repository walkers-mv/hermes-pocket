/**
 * ScreenCanvas: the root Stack's screenLayout (shell lane, glass PLAN.md note 2).
 *
 * Stack screens are transparent so the orbs show, but a transparent screen lets the one
 * beneath show through while a push/pop animates. So each stack screen paints its own
 * opaque canvas: `theme.bg` + the same static Backdrop GlassRoot paints (window-aligned,
 * so the hand-off is seamless and nothing shows through mid-animation).
 *
 * Headers are native and transparent (headerTransparent in app/_layout.tsx) so the orbs
 * run up behind them; the canvas lays a BlurBar tint + hairline under the header and puts
 * the screen content in a box that starts at the header's bottom edge, so content sits
 * exactly where it did under an opaque header.
 *
 * Keyboard geometry (glass fix #2): KeyboardAvoidingView measures its own frame relative to
 * its PARENT and adds keyboardVerticalOffset to reach window coordinates, so the offset
 * must be the parent's window y. The content box is a margin (not padding) so that every
 * screen's root view has a parent whose top is exactly the measured header height:
 * useKeyboardOffset() returns that same number.
 */
import { HeaderHeightContext } from 'expo-router/react-navigation';
import { useContext, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTheme } from '@/components/theme';
import { Backdrop } from './Backdrop';
import { BlurBar } from './BlurBar';
import { EdgeFade } from './EdgeFade';

export function ScreenCanvas({ children }: { children: ReactNode }) {
  const theme = useTheme();
  const headerHeight = useKeyboardOffset();
  return (
    <View style={[styles.fill, { backgroundColor: theme.bg }]} testID="screen-canvas">
      <Backdrop />
      {headerHeight > 0 && (
        <BlurBar
          pointerEvents="none"
          testID="screen-header-bar"
          style={[styles.header, { height: headerHeight, borderBottomColor: theme.border }]}
        />
      )}
      <View style={[styles.fill, { marginTop: headerHeight }]} testID="screen-canvas-content">
        {children}
      </View>
      {/* Glass polish: content scrolling up under the header dissolves into it (no blur, no hard cut). */}
      {headerHeight > 0 && <EdgeFade edge="top" style={{ top: headerHeight }} testID="screen-header-fade" />}
    </View>
  );
}

/**
 * keyboardVerticalOffset for a KeyboardAvoidingView whose parent is the screen's root (or
 * any full-width view at the top of the screen, like a bottom-edge SafeAreaView): the
 * window y of the ScreenCanvas content box = the measured header height (0 without one).
 */
export function useKeyboardOffset(): number {
  return useContext(HeaderHeightContext) ?? 0;
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { position: 'absolute', top: 0, left: 0, right: 0, borderBottomWidth: StyleSheet.hairlineWidth },
});

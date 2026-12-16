/**
 * ScreenCanvas: the root Stack's screenLayout (shell lane, glass PLAN.md note 2).
 *
 * Stack screens are transparent so the orbs show, but a transparent screen lets the one
 * beneath show through while a push/pop animates. So each stack screen paints its own
 * opaque canvas: `theme.bg` + the same static Backdrop GlassRoot paints (window-aligned,
 * so the hand-off is seamless and nothing shows through mid-animation).
 *
 * Headers are native and transparent (headerTransparent in app/_layout.tsx) so the orbs
 * run up behind them; the canvas lays a BlurBar tint + hairline under the header and pads
 * the screen content down by the header height, so content sits exactly where it did.
 */
import { HeaderHeightContext } from 'expo-router/react-navigation';
import { useContext, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTheme } from '@/components/theme';
import { Backdrop } from './Backdrop';
import { BlurBar } from './BlurBar';

export function ScreenCanvas({ children }: { children: ReactNode }) {
  const theme = useTheme();
  const headerHeight = useContext(HeaderHeightContext) ?? 0;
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
      <View style={[styles.fill, { paddingTop: headerHeight }]} testID="screen-canvas-content">
        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  header: { position: 'absolute', top: 0, left: 0, right: 0, borderBottomWidth: StyleSheet.hairlineWidth },
});

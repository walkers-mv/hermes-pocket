/**
 * GlassRoot: the canvas every screen sits on. It paints `theme.bg` + the Backdrop orbs once,
 * behind the root navigator, and makes that backdrop the Android blur target for every
 * BlurBar below it (expo-blur on Android blurs a BlurTargetView that is NOT an ancestor of
 * the BlurView, so the static backdrop, a sibling of the navigator, is the natural target).
 *
 * Fixed parts (tab bar, headers, composer dock) do not overlap scrolling content, so
 * blurring the backdrop alone is what they show anyway, and the target never changes:
 * no re-capture cost while lists scroll.
 */
import { BlurTargetView } from 'expo-blur';
import { createContext, useContext, useRef, type ComponentRef, type ReactNode, type RefObject } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTheme } from '@/components/theme';
import { Backdrop } from './Backdrop';

export type BlurTargetRef = RefObject<ComponentRef<typeof View> | null>;
/** The Android blur target BlurBar uses; null outside a GlassRoot (BlurBar then falls back to its fill). */
export const BlurTargetContext = createContext<BlurTargetRef | null>(null);
export function useBlurTarget(): BlurTargetRef | null {
  return useContext(BlurTargetContext);
}

export function GlassRoot({ children }: { children: ReactNode }) {
  const theme = useTheme();
  const target = useRef<ComponentRef<typeof View> | null>(null);
  return (
    <View style={[styles.root, { backgroundColor: theme.bg }]} testID="glass-root">
      <BlurTargetView ref={target} style={[StyleSheet.absoluteFill, { backgroundColor: theme.bg }]} pointerEvents="none" collapsable={false}>
        <Backdrop />
      </BlurTargetView>
      <BlurTargetContext.Provider value={target}>{children}</BlurTargetContext.Provider>
    </View>
  );
}

const styles = StyleSheet.create({ root: { flex: 1 } });

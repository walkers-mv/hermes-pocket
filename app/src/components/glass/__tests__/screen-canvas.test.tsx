/**
 * ScreenCanvas (shell lane): each stack screen paints its own opaque canvas (no see-through
 * during a push), and under a transparent native header it tints the header strip and pads
 * the content down by the header height.
 */
import { render, screen } from '@testing-library/react-native';
import { HeaderHeightContext } from 'expo-router/react-navigation';
import { StyleSheet, Text } from 'react-native';
import { THEMES } from '@/components/theme';
import { ScreenCanvas } from '..';

jest.mock('@/lib/appearance', () => ({ useAppearance: () => ['dark', () => {}] }));
jest.mock('expo-blur', () => {
  const { View } = jest.requireActual('react-native');
  return {
    BlurView: (p: { testID?: string }) => <View testID={p.testID} />,
    BlurTargetView: ({ children, ...p }: { children?: unknown }) => <View {...p}>{children as never}</View>,
  };
});

const flat = (s: unknown) => StyleSheet.flatten(s as never) as Record<string, unknown>;

it('is opaque (theme bg + backdrop) and leaves content unpadded without a header', async () => {
  await render(
    <ScreenCanvas>
      <Text>body</Text>
    </ScreenCanvas>,
  );
  expect(flat(screen.getByTestId('screen-canvas').props.style).backgroundColor).toBe(THEMES.dark.bg);
  expect(screen.getByTestId('glass-backdrop')).toBeTruthy();
  expect(screen.queryByTestId('screen-header-bar')).toBeNull();
  expect(flat(screen.getByTestId('screen-canvas-content').props.style).paddingTop).toBe(0);
});

it('under a header: tinted header strip of the header height, content padded below it', async () => {
  await render(
    <HeaderHeightContext.Provider value={88}>
      <ScreenCanvas>
        <Text>body</Text>
      </ScreenCanvas>
    </HeaderHeightContext.Provider>,
  );
  expect(flat(screen.getByTestId('screen-header-bar').props.style).height).toBe(88);
  expect(flat(screen.getByTestId('blur-bar-fill').props.style).backgroundColor).toBe(THEMES.dark.dock);
  expect(flat(screen.getByTestId('screen-canvas-content').props.style).paddingTop).toBe(88);
});

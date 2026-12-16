/**
 * Glass primitives (redesign/glass PLAN.md lane 0): tokens reach the views, Android blur only
 * with a GlassRoot target, glow is a shadow on iOS and a halo elsewhere, at most-one rim.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import { Platform, StyleSheet, Text } from 'react-native';
import { THEMES, font, fonts, typography } from '@/components/theme';
import { Backdrop, BlurBar, ChromeRing, GlassCard, GlassRoot, GlowButton, RimEdge } from '..';

let mockScheme: 'light' | 'dark' = 'dark';
jest.mock('@/lib/appearance', () => ({ useAppearance: () => [mockScheme, () => {}] }));
// Record what the primitives hand the native views (the jest-expo natives drop unknown props).
const mockNative: Record<string, Record<string, unknown>> = {};
jest.mock('expo-blur', () => {
  const { View } = jest.requireActual('react-native');
  return {
    BlurView: (p: Record<string, unknown>) => {
      mockNative[p.testID as string] = p;
      return <View testID={p.testID as string} />;
    },
    BlurTargetView: ({ children, ...p }: { children?: unknown }) => <View {...p}>{children as never}</View>,
  };
});
jest.mock('expo-linear-gradient', () => {
  const { View } = jest.requireActual('react-native');
  return {
    LinearGradient: ({ children, ...p }: Record<string, unknown>) => {
      mockNative[p.testID as string] = p;
      return <View style={p.style as never}>{children as never}</View>;
    },
  };
});

const flat = (s: unknown) => StyleSheet.flatten(s as never) as Record<string, unknown>;
const setOS = (os: 'ios' | 'android') => Object.defineProperty(Platform, 'OS', { configurable: true, get: () => os });
const realOS = Platform.OS;
afterEach(() => {
  setOS(realOS as 'ios' | 'android');
  mockScheme = 'dark';
});

describe('theme tokens', () => {
  it('keeps every pre-glass token and adds the glass ones in both modes', () => {
    for (const t of [THEMES.light, THEMES.dark]) {
      for (const k of ['bg', 'surface', 'surfaceAlt', 'text', 'textDim', 'border', 'accent', 'accentText', 'tabBar', 'tabActive', 'tabActiveBg', 'tabInactive', 'badge', 'chipBorder', 'kanban'] as const) {
        expect(t[k]).toBeTruthy();
      }
      expect(t.orbs).toHaveLength(3);
      expect(t.rim.colors.length).toBe(t.rim.locations.length);
      expect(t.chrome.colors.length).toBe(t.chrome.locations.length);
    }
    expect(THEMES.dark.bg).toBe('#070908');
    expect(THEMES.light.bg).toBe('#F1F2F6');
    expect(THEMES.dark.accent).toBe('#B6F08A');
    expect(THEMES.light.accent).toBe('#4BE3A0');
  });

  it('link is the text colour for accent: lime/mint is never text on light', () => {
    expect(THEMES.light.link).toBe('#0F7A4E');
    expect(THEMES.light.link).not.toBe(THEMES.light.accent);
    expect(THEMES.dark.link).toBe('#B6F08A');
  });

  it('font() maps weights to Inter families; typography uses them', () => {
    expect(font('600')).toEqual({ fontFamily: 'Inter_600SemiBold' });
    expect(font()).toEqual({ fontFamily: fonts.regular });
    expect(font('bold').fontFamily).toBe(fonts.bold);
    expect(typography.title).toMatchObject({ fontSize: 30, fontFamily: fonts.semibold, letterSpacing: -0.75 });
    expect(typography.sectionLabel).toMatchObject({ fontSize: 12, textTransform: 'uppercase' });
  });
});

describe('Backdrop / GlassRoot', () => {
  it('paints bg and three orbs behind its children, which stay pressable', async () => {
    await render(
      <GlassRoot>
        <Text>child</Text>
      </GlassRoot>,
    );
    expect(flat(screen.getByTestId('glass-root').props.style).backgroundColor).toBe(THEMES.dark.bg);
    expect(screen.getByTestId('glass-backdrop').props.pointerEvents).toBe('none');
    expect(screen.getByText('child')).toBeTruthy();
  });

  it('follows the light theme', async () => {
    mockScheme = 'light';
    await render(<Backdrop />);
    expect(flat(screen.getByTestId('glass-backdrop').props.style).backgroundColor).toBe(THEMES.light.bg);
  });
});

describe('BlurBar', () => {
  it('lays the token fill over the blur (default dock, override for the tab bar)', async () => {
    await render(<BlurBar testID="bar" />);
    expect(flat(screen.getByTestId('blur-bar-fill').props.style).backgroundColor).toBe(THEMES.dark.dock);
    await render(<BlurBar fill={THEMES.dark.tabBar} />);
    expect(flat(screen.getByTestId('blur-bar-fill').props.style).backgroundColor).toBe(THEMES.dark.tabBar);
  });

  it('Android: dimezis blur of the GlassRoot backdrop; no target means no blur method (fill only)', async () => {
    setOS('android');
    await render(
      <GlassRoot>
        <BlurBar />
      </GlassRoot>,
    );
    const blur = { props: mockNative['blur-bar-blur'] };
    expect(blur.props.blurMethod).toBe('dimezisBlurViewSdk31Plus');
    expect(blur.props.blurTarget).toBeTruthy();
    await render(<BlurBar />);
    expect(mockNative['blur-bar-blur'].blurMethod).toBeUndefined();
  });

  it('iOS: plain BlurView, tinted by mode', async () => {
    setOS('ios');
    mockScheme = 'light';
    await render(<BlurBar />);
    const blur = { props: mockNative['blur-bar-blur'] };
    expect(blur.props.blurMethod).toBeUndefined();
    expect(blur.props.tint).toBe('light');
  });
});

describe('GlassCard', () => {
  it('is a translucent card with the edge colour and radius 20', async () => {
    await render(<GlassCard testID="card"><Text>hi</Text></GlassCard>);
    const s = flat(screen.getByTestId('card').props.style);
    expect(s).toMatchObject({ backgroundColor: THEMES.dark.card, borderColor: THEMES.dark.cardEdge, borderRadius: 20 });
  });

  it('becomes pressable with onPress', async () => {
    const onPress = jest.fn();
    await render(<GlassCard testID="card" onPress={onPress} accessibilityRole="button"><Text>hi</Text></GlassCard>);
    await fireEvent.press(screen.getByTestId('card'));
    expect(onPress).toHaveBeenCalled();
  });
});

describe('RimEdge', () => {
  it('wraps content in the rim gradient, 1.5px larger, with the rim fill on top', async () => {
    await render(<RimEdge radius={26} testID="rim"><Text>input</Text></RimEdge>);
    const grad = { props: mockNative['rim-gradient'] };
    expect(grad.props.colors).toEqual(THEMES.dark.rim.colors);
    expect(flat(grad.props.style)).toMatchObject({ borderRadius: 27.5, padding: 1.5 });
    expect(screen.getByText('input')).toBeTruthy();
  });
});

describe('GlowButton', () => {
  it('accent fill with an accentText label; Android gets the halo', async () => {
    setOS('android');
    const onPress = jest.fn();
    await render(<GlowButton accessibilityLabel="Voice" onPress={onPress}>Go</GlowButton>);
    expect(screen.getByTestId('accent-halo')).toBeTruthy();
    expect(flat(screen.getByText('Go').props.style).color).toBe(THEMES.dark.accentText);
    await fireEvent.press(screen.getByLabelText('Voice'));
    expect(onPress).toHaveBeenCalled();
  });

  it('iOS uses a coloured shadow instead; disabled has no glow', async () => {
    setOS('ios');
    await render(<GlowButton accessibilityLabel="Send">S</GlowButton>);
    expect(screen.queryByTestId('accent-halo')).toBeNull();
    setOS('android');
    await render(<GlowButton accessibilityLabel="Send" disabled>S</GlowButton>);
    expect(screen.queryByTestId('accent-halo')).toBeNull();
  });
});

describe('GlowButton sizing', () => {
  it('a text button grows: minHeight, no fixed height; the halo follows its measured box', async () => {
    setOS('android');
    await render(<GlowButton accessibilityLabel="Add" size={44} width={200}>Add rule & approve</GlowButton>);
    const btn = screen.getByLabelText('Add');
    expect(flat(btn.props.style)).toMatchObject({ minHeight: 44, paddingVertical: 10 });
    expect(flat(btn.props.style).height).toBeUndefined();
    await fireEvent(btn, 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 200, height: 70 } } });
    const halo = flat(screen.getByTestId('accent-halo').props.style);
    expect(halo).toMatchObject({ width: 200 + 28, height: 70 + 28 });
  });

  it('an icon-only button keeps its fixed size', async () => {
    setOS('android');
    await render(
      <GlowButton accessibilityLabel="Mic" size={52}>
        <Text>icon</Text>
      </GlowButton>,
    );
    expect(flat(screen.getByLabelText('Mic').props.style)).toMatchObject({ width: 52, height: 52 });
    expect(flat(screen.getByTestId('accent-halo').props.style)).toMatchObject({ width: 52 + 28, height: 52 + 28 });
  });
});

describe('ChromeRing', () => {
  it('renders the 52x36 ring around its icon', async () => {
    await render(<ChromeRing><Text>icon</Text></ChromeRing>);
    expect(flat(screen.getByTestId('chrome-ring').props.style)).toMatchObject({ width: 52, height: 36 });
    expect(screen.getByText('icon')).toBeTruthy();
  });
});

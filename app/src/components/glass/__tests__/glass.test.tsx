/**
 * Glass primitives (redesign/glass PLAN.md lane 0): tokens reach the views, Android blur only
 * with a GlassRoot target, glow is a shadow on iOS and a halo elsewhere, at most-one rim.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import { Platform, StyleSheet, Text } from 'react-native';
import { THEMES, font, fonts, typography } from '@/components/theme';
import { ANDROID_BLUR_RADIUS, ANDROID_INTENSITY } from '../BlurBar';
import { HALO_SPREAD } from '../GlowButton';
import { stopProps } from '../svgColor';
import { AccentHalo, Backdrop, BlurBar, ChromeRing, GlassCard, GlassRoot, GlowButton, RimEdge, cssGradientLine, withAlpha } from '..';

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
    // Polish #2: Android's own tint layer is intensity% x ~0.7, so a low intensity keeps it ~0.1;
    // the reduction factor keeps the blur radius at 20px (radius = intensity / factor).
    expect(blur.props.intensity).toBe(ANDROID_INTENSITY);
    expect(ANDROID_INTENSITY * 0.78).toBeLessThan(12);
    expect((blur.props.intensity as number) / (blur.props.blurReductionFactor as number)).toBeCloseTo(ANDROID_BLUR_RADIUS);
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

  it('bar fills stay translucent enough for the orbs to read through (polish #2)', () => {
    for (const t of [THEMES.light, THEMES.dark]) {
      for (const c of [t.dock, t.tabBar]) expect(stopProps(c).stopOpacity).toBeLessThanOrEqual(0.6);
    }
  });

  it('clips blur + fill to its radius but not its children; fade sits outside on the content side', async () => {
    await render(<BlurBar testID="bar" fade="above" style={{ borderRadius: 26, height: 60 }} />);
    expect(flat(screen.getByTestId('bar').props.style).overflow).toBeUndefined();
    const fade = mockNative['blur-bar-fade'];
    expect(flat(fade.style)).toMatchObject({ position: 'absolute', bottom: '100%' });
    expect(fade.colors).toEqual([withAlpha(THEMES.dark.bg, 0), withAlpha(THEMES.dark.bg, 0.55)]);
    await render(<BlurBar fade="below" />);
    expect(flat(mockNative['blur-bar-fade'].style)).toMatchObject({ top: '100%' });
  });
});

describe('GlassCard', () => {
  it('is a translucent card with the edge colour and radius 20', async () => {
    await render(<GlassCard testID="card"><Text>hi</Text></GlassCard>);
    const s = flat(screen.getByTestId('card').props.style);
    expect(s).toMatchObject({ backgroundColor: THEMES.dark.card, borderColor: THEMES.dark.cardEdge, borderRadius: 20 });
  });

  it('light: an outer hairline + soft lift via boxShadow (polish #4), on every platform', async () => {
    mockScheme = 'light';
    setOS('android');
    await render(<GlassCard testID="card" />);
    const shadow = flat(screen.getByTestId('card').props.style).boxShadow as string;
    expect(shadow).toBe(THEMES.light.cardShadow);
    expect(shadow).toMatch(/0 0 0 1px rgba\(20,24,40/);
    expect(shadow).toMatch(/inset 0 1px 0 #FFFFFF/);
  });

  it('becomes pressable with onPress', async () => {
    const onPress = jest.fn();
    await render(<GlassCard testID="card" onPress={onPress} accessibilityRole="button"><Text>hi</Text></GlassCard>);
    await fireEvent.press(screen.getByTestId('card'));
    expect(onPress).toHaveBeenCalled();
  });
});

type Node = { type: string; props: Record<string, unknown>; children?: (Node | string)[] | null };
/** Every host node of a given type in the rendered tree (react-native-svg renders RNSVG* hosts). */
function hosts(type: string): Node[] {
  const out: Node[] = [];
  const walk = (n: unknown) => {
    if (!n || typeof n === 'string') return;
    if (Array.isArray(n)) return n.forEach(walk);
    const node = n as Node;
    if (node.type === type) out.push(node);
    node.children?.forEach(walk);
  };
  walk(screen.toJSON());
  return out;
}
const alphaOf = (argb: number) => ((argb >>> 24) & 0xff) / 255;

describe('RimEdge (polish #1: a true stroke, no interior bleed)', () => {
  const layout = (w: number, h: number) => fireEvent(screen.getByTestId('rim'), 'layout', { nativeEvent: { layout: { width: w, height: h } } });

  it('before layout the content box carries the fill; after, an SVG stroke + an exact-fill interior', async () => {
    await render(<RimEdge radius={26} testID="rim"><Text>input</Text></RimEdge>);
    expect(flat(screen.getByTestId('rim-content').props.style).backgroundColor).toBe(THEMES.dark.rim.fill);
    await layout(300, 55);
    expect(flat(screen.getByTestId('rim-content').props.style)).toMatchObject({ backgroundColor: 'transparent', margin: 1.5, borderRadius: 26 });
    const [interior, stroke] = hosts('RNSVGRect');
    // Interior: inside the stroke, exactly rim.fill (rgba(12,30,27,.82)), no gradient.
    expect(interior.props).toMatchObject({ x: 1.5, y: 1.5, width: 297, height: 52, rx: 26 });
    expect(alphaOf((interior.props.fill as { payload: number }).payload)).toBeCloseTo(0.82, 2);
    expect(interior.props.stroke).toBeUndefined();
    // Rim: a 1.5 stroke, no fill.
    expect(stroke.props).toMatchObject({ strokeWidth: 1.5, fill: null, x: 0.75, rx: 26.75 });
    expect(screen.getByText('input')).toBeTruthy();
  });

  it('gradient stops keep their alpha (react-native-svg ignores rgba alpha in stopColor)', async () => {
    await render(<RimEdge radius={26} testID="rim" />);
    await layout(300, 55);
    const [grad] = hosts('RNSVGLinearGradient');
    const g = grad.props.gradient as number[];
    const alphas = g.filter((_, i) => i % 2 === 1).map(alphaOf);
    expect(alphas[0]).toBe(1);
    expect(alphas[2]).toBeCloseTo(0.15, 2);
    expect(alphas[3]).toBeCloseTo(0.08, 2);
  });

  it('light keeps the white mid-stop', async () => {
    mockScheme = 'light';
    await render(<RimEdge radius={26} testID="rim" />);
    await layout(300, 55);
    const g = hosts('RNSVGLinearGradient')[0].props.gradient as number[];
    expect(g[4]).toBe(0.55);
    expect((g[5] >>> 0) & 0xffffff).toBe(0xffffff);
    expect(alphaOf(g[5])).toBeCloseTo(0.9, 2);
  });

  it('cssGradientLine spans the CSS gradient line through the centre', () => {
    const l = cssGradientLine(180, 100, 50); // straight down
    expect(l.x1).toBeCloseTo(50);
    expect(l.y1).toBeCloseTo(0);
    expect(l.x2).toBeCloseTo(50);
    expect(l.y2).toBeCloseTo(50);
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
    expect(halo).toMatchObject({ width: 200 + 2 * HALO_SPREAD, height: 70 + 2 * HALO_SPREAD });
  });

  it('an icon-only button keeps its fixed size', async () => {
    setOS('android');
    await render(
      <GlowButton accessibilityLabel="Mic" size={52}>
        <Text>icon</Text>
      </GlowButton>,
    );
    expect(flat(screen.getByLabelText('Mic').props.style)).toMatchObject({ width: 52, height: 52 });
    expect(flat(screen.getByTestId('accent-halo').props.style)).toMatchObject({ width: 52 + 2 * HALO_SPREAD, height: 52 + 2 * HALO_SPREAD });
  });
});

describe('AccentHalo (polish #3)', () => {
  const stops = () => (hosts('RNSVGRadialGradient')[0].props.gradient as number[]).reduce<[number, number][]>((acc, v, i, a) => (i % 2 ? acc : [...acc, [v, alphaOf(a[i + 1])]]), []);

  it('caps the reach at 20% of the short side: a 52dp mic glows 10dp', async () => {
    await render(<AccentHalo width={52} height={52} radius={26} spread={30} />);
    expect(flat(screen.getByTestId('accent-halo').props.style)).toMatchObject({ left: -10, top: -10, width: 72, height: 72 });
  });

  it('one smooth falloff from the button edge, at the token alpha (not opaque), monotone to 0', async () => {
    await render(<AccentHalo width={52} height={52} radius={26} />);
    const s = stops().filter(([o]) => o >= 52 / 72 - 1e-6);
    expect(s[0][0]).toBeCloseTo(52 / 72, 5);
    expect(s[0][1]).toBeCloseTo(0.45, 2);
    for (let i = 1; i < s.length; i++) expect(s[i][1]).toBeLessThan(s[i - 1][1]);
    expect(s[s.length - 1]).toEqual([1, 0]);
  });
});

describe('stopProps', () => {
  it('splits rgba / #RRGGBBAA into rgb + opacity; hex passes through', () => {
    expect(stopProps('rgba(182,240,138,0.45)')).toEqual({ stopColor: 'rgb(182,240,138)', stopOpacity: 0.45 });
    expect(stopProps('rgba(182,240,138,0.5)', 0.5).stopOpacity).toBe(0.25);
    expect(stopProps('#FFFFFF80').stopOpacity).toBeCloseTo(0.5, 2);
    expect(stopProps('#E2F76A')).toEqual({ stopColor: '#E2F76A', stopOpacity: 1 });
  });
});

describe('ChromeRing', () => {
  it('renders the 52x36 ring around its icon', async () => {
    await render(<ChromeRing><Text>icon</Text></ChromeRing>);
    expect(flat(screen.getByTestId('chrome-ring').props.style)).toMatchObject({ width: 52, height: 36 });
    expect(screen.getByText('icon')).toBeTruthy();
  });
});

import { useColorScheme } from 'react-native';
import { useAppearance } from '@/lib/appearance';

export type Theme = {
  dark: boolean;
  bg: string;
  surface: string;
  surfaceAlt: string;
  text: string;
  textDim: string;
  border: string;
  accent: string;
  accentText: string;
  userBubble: string;
  userText: string;
  danger: string;
  warnBg: string;
  warnText: string;
  code: string;
  /** Text/icon on a `danger` fill (unread badge). */
  onDanger: string;
  scrim: string;
  /** RD-C6 bottom tab bar (redesign wireframes C1-Work `:root`). */
  tabBar: string;
  tabBarBorder: string;
  /** Active tab label/icon (`--at`) and the pill behind its icon (`--as`). */
  tabActive: string;
  tabActiveBg: string;
  tabInactive: string;
  /** Attention dot / count (`--pn`) and its text (`--pi`): the Work tab dot, Needs-you markers. */
  badge: string;
  onBadge: string;
  /** Positive state (`--gb` / `--gt`): answered approvals, running lane. */
  successBg: string;
  successText: string;
  /** Outline chips and secondary buttons (`--bd`). */
  chipBorder: string;
  /** Kanban board + task detail (docs/design/kanban-spec.md). */
  kanban: KanbanTokens;

  // ---- Glass reskin (redesign/glass PLAN.md). `bg` is the solid canvas under the orbs. ----
  /** Translucent fill for list cards (no blur) and its 1px edge. */
  card: string;
  cardEdge: string;
  /** Text/link colour wherever accent would be text: `accent` is a FILL only (lime is never text on light). */
  link: string;
  /** Fixed composer / input dock fill (over a BlurBar). */
  dock: string;
  /** Near-opaque surface for sheets and menus that float over content. */
  sheet: string;
  /** expo-blur tint for BlurBar. */
  blurTint: 'dark' | 'light';
  /** The three static backdrop orbs (Backdrop). */
  orbs: readonly Orb[];
  /** Glowing edge (RimEdge): gradient stops around the field, its inner fill and halo. */
  rim: RimTokens;
  /** Soft accent glow under accent-filled buttons (GlowButton / AccentHalo). */
  glow: { color: string; radius: number };
  /** Active-tab metallic ring (ChromeRing). */
  chrome: { colors: readonly string[]; locations: readonly number[]; inner: string; shadow: string; shadowOpacity: number };
  /** Translucent amber callout fill and its hairline (warnings on glass; the docked approval's attention edge). */
  warnTint: string;
  warnEdge: string;
  /** Card lift shadow, legacy iOS shadow* form (cardStyle now uses `cardShadow`). */
  lift: { color: string; opacity: number; radius: number; offsetY: number };
  /**
   * Card edge + lift as a CSS box-shadow list (RN `boxShadow`, iOS and Android 9+): top inner
   * highlight, outer hairline (light mode, so white cards don't wash into the bg) and the soft
   * lift. Outset shadows are clipped outside the card, so nothing shows through the translucent fill.
   */
  cardShadow: string;
};

/** A backdrop orb. cx/cy are fractions of the window (may sit off-screen); r is a fraction of window width. */
export type Orb = { color: string; opacity: number; cx: number; cy: number; r: number };
/** Gradient stops for the rim; start/end are expo-linear-gradient points (CSS 150deg dark, 210deg light). */
export type RimTokens = {
  colors: readonly [string, string, ...string[]];
  locations: readonly [number, number, ...number[]];
  start: { x: number; y: number };
  end: { x: number; y: number };
  /** CSS gradient angle (deg) of the board's rim; RimEdge strokes along it in the box's own space. */
  angle: number;
  fill: string;
  glow: string;
};

export type LanePill = { bg: string; fg: string };
export type KanbanTokens = {
  tab: string;
  tabText: string;
  tabActive: string;
  tabActiveText: string;
  /** Blocked-tab alert dot and warn notes. */
  alert: string;
  card: string;
  cardBorder: string;
  noteInfo: string;
  noteLive: string;
  noteWarn: string;
  assigneeBg: string;
  assigneeText: string;
  primary: string;
  onPrimary: string;
  link: string;
  needsBg: string;
  needsBorder: string;
  needsLabel: string;
  row: string;
  composerBar: string;
  composerBorder: string;
  input: string;
  lane: Record<'triage' | 'todo' | 'ready' | 'running' | 'blocked' | 'done', LanePill>;
};

// Glass palettes (redesign/glass PLAN.md tokens; boards G1–G4). Every pre-glass token keeps its name.
const CHROME_COLORS = ['#F4F5F7', '#8A919B', '#FFFFFF', '#F3B46B', '#8FB4FF', '#E6E9ED', '#5F6670', '#D9DDE2', '#F4F5F7'] as const;
const CHROME_LOCATIONS = [0, 0.18, 0.3, 0.38, 0.46, 0.58, 0.75, 0.88, 1] as const;

const light: Theme = {
  dark: false,
  bg: '#F1F2F6',
  surface: 'rgba(255,255,255,0.72)',
  surfaceAlt: 'rgba(244,245,249,0.85)',
  text: '#17181B',
  textDim: '#5B5F68',
  border: 'rgba(20,24,40,0.08)',
  accent: '#4BE3A0',
  accentText: '#08261A',
  userBubble: 'rgba(75,227,160,0.20)',
  userText: '#17181B',
  danger: '#C92A2A',
  warnBg: '#FFF1DC',
  warnText: '#7A4A00',
  code: 'rgba(20,24,40,0.05)',
  onDanger: '#FFFFFF',
  scrim: 'rgba(10,12,20,0.45)',
  tabBar: 'rgba(255,255,255,0.58)',
  tabBarBorder: 'rgba(20,24,40,0.08)',
  tabActive: '#17181B',
  tabActiveBg: '#FFFFFF',
  tabInactive: '#62666F',
  badge: '#E8590C',
  onBadge: '#FFFFFF',
  successBg: 'rgba(75,227,160,0.18)',
  successText: '#0F6B44',
  chipBorder: 'rgba(20,24,40,0.10)',
  kanban: {
    tab: 'rgba(255,255,255,0.72)',
    tabText: '#17181B',
    tabActive: '#4BE3A0',
    tabActiveText: '#08261A',
    alert: '#E8590C',
    card: 'rgba(255,255,255,0.64)',
    cardBorder: 'rgba(255,255,255,0.95)',
    noteInfo: '#5B5F68',
    noteLive: '#0F7A4E',
    noteWarn: '#8A4B00',
    assigneeBg: 'rgba(75,227,160,0.18)',
    assigneeText: '#0F6B44',
    primary: '#4BE3A0',
    onPrimary: '#08261A',
    link: '#0F7A4E',
    needsBg: '#FFF1DC',
    needsBorder: '#F0C98A',
    needsLabel: '#8A4B00',
    row: 'rgba(255,255,255,0.64)',
    composerBar: 'rgba(255,255,255,0.62)',
    composerBorder: 'rgba(20,24,40,0.08)',
    input: 'rgba(255,255,255,0.72)',
    lane: {
      triage: { bg: 'rgba(20,24,40,0.06)', fg: '#4A4D55' },
      todo: { bg: 'rgba(124,108,246,0.12)', fg: '#4A3FB0' },
      ready: { bg: 'rgba(75,227,160,0.18)', fg: '#0F6B44' },
      running: { bg: 'rgba(75,227,160,0.28)', fg: '#0A5A38' },
      blocked: { bg: '#FFF0DE', fg: '#8A4B00' },
      done: { bg: 'rgba(20,24,40,0.05)', fg: '#5B5F68' },
    },
  },
  card: 'rgba(255,255,255,0.64)',
  cardEdge: 'rgba(255,255,255,0.95)',
  link: '#0F7A4E',
  dock: 'rgba(255,255,255,0.5)',
  sheet: '#F7F8FB',
  blurTint: 'light',
  orbs: [
    { color: '#50E6AA', opacity: 0.3, cx: 0.92, cy: 0.107, r: 0.62 },
    { color: '#A0EECD', opacity: 0.42, cx: -0.03, cy: 0.64, r: 0.59 },
    { color: '#BEBEF0', opacity: 0.38, cx: 0.97, cy: 0.79, r: 0.54 },
  ],
  rim: {
    colors: ['#5BE8AC', 'rgba(91,232,172,0.25)', 'rgba(255,255,255,0.9)', '#7BEDB9'],
    locations: [0, 0.3, 0.55, 1],
    start: { x: 0.75, y: 0.07 },
    end: { x: 0.25, y: 0.93 },
    angle: 210,
    fill: 'rgba(255,255,255,0.88)',
    glow: 'rgba(63,224,160,0.28)',
  },
  glow: { color: 'rgba(60,220,150,0.45)', radius: 20 },
  warnTint: 'rgba(255,241,220,0.55)',
  warnEdge: 'rgba(232,89,12,0.28)',
  chrome: { colors: CHROME_COLORS, locations: CHROME_LOCATIONS, inner: '#FFFFFF', shadow: '#000000', shadowOpacity: 0.12 },
  lift: { color: '#283250', opacity: 0.08, radius: 16, offsetY: 12 },
  cardShadow: 'inset 0 1px 0 #FFFFFF, 0 0 0 1px rgba(20,24,40,0.07), 0 10px 28px rgba(40,50,80,0.10)',
};

const dark: Theme = {
  dark: true,
  bg: '#070908',
  surface: 'rgba(255,255,255,0.05)',
  surfaceAlt: 'rgba(255,255,255,0.06)',
  text: '#F3F6F2',
  textDim: '#98A29C',
  border: 'rgba(255,255,255,0.08)',
  accent: '#B6F08A',
  accentText: '#0B1406',
  userBubble: 'rgba(182,240,138,0.13)',
  userText: '#F3F6F2',
  danger: '#FF8787',
  warnBg: 'rgba(242,166,90,0.16)',
  warnText: '#FFD8A8',
  code: 'rgba(0,0,0,0.35)',
  onDanger: '#2A0A0A',
  scrim: 'rgba(0,0,0,0.6)',
  tabBar: 'rgba(12,14,13,0.58)',
  tabBarBorder: 'rgba(255,255,255,0.08)',
  tabActive: '#F3F6F2',
  tabActiveBg: '#121413',
  tabInactive: '#88918B',
  badge: '#F2A65A',
  onBadge: '#1C1208',
  successBg: 'rgba(56,214,166,0.16)',
  successText: '#7FE0B4',
  chipBorder: 'rgba(255,255,255,0.10)',
  kanban: {
    tab: 'rgba(255,255,255,0.05)',
    tabText: '#F3F6F2',
    tabActive: '#B6F08A',
    tabActiveText: '#0B1406',
    alert: '#F2A65A',
    card: 'rgba(20,28,26,0.55)',
    cardBorder: 'rgba(255,255,255,0.09)',
    noteInfo: '#98A29C',
    noteLive: '#B6F08A',
    noteWarn: '#F2A65A',
    assigneeBg: 'rgba(182,240,138,0.13)',
    assigneeText: '#CFF5AE',
    primary: '#B6F08A',
    onPrimary: '#0B1406',
    link: '#B6F08A',
    needsBg: 'rgba(242,166,90,0.12)',
    needsBorder: 'rgba(242,166,90,0.35)',
    needsLabel: '#F2A65A',
    row: 'rgba(20,28,26,0.55)',
    composerBar: 'rgba(10,12,11,0.6)',
    composerBorder: 'rgba(255,255,255,0.08)',
    input: 'rgba(255,255,255,0.05)',
    lane: {
      triage: { bg: 'rgba(255,255,255,0.08)', fg: '#C9CFCB' },
      todo: { bg: 'rgba(124,108,246,0.18)', fg: '#C2BAFF' },
      ready: { bg: 'rgba(182,240,138,0.14)', fg: '#CFF5AE' },
      running: { bg: 'rgba(56,214,166,0.18)', fg: '#7FE0B4' },
      blocked: { bg: 'rgba(242,166,90,0.16)', fg: '#F2A65A' },
      done: { bg: 'rgba(255,255,255,0.05)', fg: '#98A29C' },
    },
  },
  card: 'rgba(20,28,26,0.55)',
  cardEdge: 'rgba(255,255,255,0.09)',
  link: '#B6F08A',
  dock: 'rgba(10,12,11,0.48)',
  sheet: '#0E1311',
  blurTint: 'dark',
  orbs: [
    { color: '#16BE96', opacity: 0.38, cx: 0.92, cy: 0.107, r: 0.62 },
    { color: '#AAEB64', opacity: 0.2, cx: -0.03, cy: 0.64, r: 0.59 },
    { color: '#7C6CF6', opacity: 0.3, cx: 0.97, cy: 0.79, r: 0.54 },
  ],
  rim: {
    colors: ['#E2F76A', '#38D6A6', 'rgba(56,214,166,0.15)', 'rgba(255,255,255,0.08)'],
    locations: [0, 0.4, 0.7, 1],
    start: { x: 0.25, y: 0.07 },
    end: { x: 0.75, y: 0.93 },
    angle: 150,
    fill: 'rgba(12,30,27,0.82)',
    glow: 'rgba(56,214,166,0.28)',
  },
  glow: { color: 'rgba(182,240,138,0.45)', radius: 22 },
  warnTint: 'rgba(242,166,90,0.10)',
  warnEdge: 'rgba(242,166,90,0.35)',
  chrome: { colors: CHROME_COLORS, locations: CHROME_LOCATIONS, inner: '#121413', shadow: '#000000', shadowOpacity: 0.5 },
  lift: { color: '#000000', opacity: 0.35, radius: 15, offsetY: 10 },
  cardShadow: 'inset 0 1px 0 rgba(255,255,255,0.06), 0 10px 30px rgba(0,0,0,0.35)',
};

/**
 * Inter, loaded in app/_layout.tsx (useFonts) before anything renders. On Android a custom
 * family ignores fontWeight, so pick the weight by family: `...font('600')` instead of
 * `fontWeight: '600'`.
 */
export const fonts = {
  regular: 'Inter_400Regular',
  medium: 'Inter_500Medium',
  semibold: 'Inter_600SemiBold',
  bold: 'Inter_700Bold',
} as const;

export type FontWeightToken = '400' | '500' | '600' | '700' | 'normal' | 'bold';
const BY_WEIGHT: Record<FontWeightToken, string> = {
  '400': fonts.regular,
  normal: fonts.regular,
  '500': fonts.medium,
  '600': fonts.semibold,
  '700': fonts.bold,
  bold: fonts.bold,
};
/** `{ fontFamily }` for a weight; spread it into a Text style in place of fontWeight. */
export function font(weight: FontWeightToken = '400'): { fontFamily: string } {
  return { fontFamily: BY_WEIGHT[weight] };
}

/** Type scale from the boards (colour comes from the theme at the call site). */
export const typography = {
  /** Tab/screen title: 30px 600, -0.025em. */
  title: { fontSize: 30, fontFamily: fonts.semibold, letterSpacing: -0.75 },
  /** Stack header / sheet title. */
  heading: { fontSize: 20, fontFamily: fonts.semibold, letterSpacing: -0.4 },
  /** Section label: 12px 600 uppercase, .1em tracking, textDim. */
  sectionLabel: { fontSize: 12, fontFamily: fonts.semibold, letterSpacing: 1.2, textTransform: 'uppercase' },
  rowTitle: { fontSize: 16, fontFamily: fonts.semibold },
  body: { fontSize: 15, fontFamily: fonts.regular },
  bodyMedium: { fontSize: 15, fontFamily: fonts.medium },
  meta: { fontSize: 13, fontFamily: fonts.regular },
  chip: { fontSize: 15, fontFamily: fonts.medium },
} as const;

/** Radii and sizes from the boards. */
export const radii = {
  card: 20,
  input: 16,
  chip: 19,
  composer: 26,
  iconButton: 22,
  tabIcon: 12,
} as const;
export const sizes = {
  chip: 38,
  composer: 52,
  iconButton: 44,
  input: 48,
  tabIcon: { width: 52, height: 36 },
} as const;

export function useTheme(): Theme {
  const system = useColorScheme();
  const [pref] = useAppearance();
  const scheme = pref === 'system' ? system : pref;
  return scheme === 'dark' ? dark : light;
}

/** Both palettes, for tests that assert a token (the app reads useTheme()). */
export const THEMES = { light, dark } as const;

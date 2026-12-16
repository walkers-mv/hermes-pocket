import { useColorScheme } from 'react-native';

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
  /** Side drawer (chat list menu). */
  drawer: string;
  drawerBorder: string;
  drawerActive: string;
  drawerActiveText: string;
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

const light: Theme = {
  dark: false,
  bg: '#FFFFFF',
  surface: '#F5F5F4',
  surfaceAlt: '#EBEAE7',
  text: '#1C1B1A',
  textDim: '#6B6964',
  border: '#E2E0DC',
  accent: '#3B5BDB',
  accentText: '#FFFFFF',
  userBubble: '#E9EDFB',
  userText: '#1C1B1A',
  danger: '#C92A2A',
  warnBg: '#FFF4E0',
  warnText: '#7A4A00',
  code: '#F1F0EE',
  onDanger: '#FFFFFF',
  drawer: '#FAFAF9',
  drawerBorder: '#E2E0DC',
  drawerActive: '#E9EDFB',
  drawerActiveText: '#2B44B0',
  scrim: 'rgba(0,0,0,0.6)',
  tabBar: '#FFFFFF',
  tabBarBorder: '#D6D4D0',
  tabActive: '#2B44B0',
  tabActiveBg: '#E9EDFB',
  tabInactive: '#615F5A',
  badge: '#C2410C',
  onBadge: '#FFFFFF',
  successBg: '#E3F4EC',
  successText: '#1F6B47',
  chipBorder: '#D6D4D0',
  kanban: {
    tab: '#EBEAE7',
    tabText: '#1C1B1A',
    tabActive: '#3B5BDB',
    tabActiveText: '#FFFFFF',
    alert: '#C26A0A',
    card: '#F5F5F4',
    cardBorder: '#E2E0DC',
    noteInfo: '#6B6964',
    noteLive: '#2B44B0',
    noteWarn: '#8A4B00',
    assigneeBg: '#E9EDFB',
    assigneeText: '#2B44B0',
    primary: '#3B5BDB',
    onPrimary: '#FFFFFF',
    link: '#2B44B0',
    needsBg: '#FFF4E0',
    needsBorder: '#F0C98A',
    needsLabel: '#8A4B00',
    row: '#F5F5F4',
    composerBar: '#FAFAF9',
    composerBorder: '#E2E0DC',
    input: '#EBEAE7',
    lane: {
      triage: { bg: '#EBEAE7', fg: '#4A4945' },
      todo: { bg: '#E6EAF2', fg: '#3A4A6B' },
      ready: { bg: '#E9EDFB', fg: '#2B44B0' },
      running: { bg: '#E3F4EC', fg: '#1F6B47' },
      blocked: { bg: '#FFF0DE', fg: '#8A4B00' },
      done: { bg: '#EFEEEC', fg: '#6B6964' },
    },
  },
};

const dark: Theme = {
  dark: true,
  bg: '#141413',
  surface: '#1F1E1D',
  surfaceAlt: '#2A2927',
  text: '#ECEBE8',
  textDim: '#9C9A95',
  border: '#33322F',
  accent: '#7C95F0',
  accentText: '#0F1530',
  userBubble: '#25293A',
  userText: '#ECEBE8',
  danger: '#FF8787',
  warnBg: '#3A2A10',
  warnText: '#FFD8A8',
  code: '#1A1A19',
  onDanger: '#FFFFFF',
  // Drawer values are the design handoff's dark rendering (docs/design/drawer-nav-spec.md).
  drawer: '#1A1A1A',
  drawerBorder: '#2A2A2A',
  drawerActive: '#263056',
  drawerActiveText: '#C9D4FF',
  scrim: 'rgba(0,0,0,0.6)',
  tabBar: '#141413',
  tabBarBorder: '#3A3936',
  tabActive: '#C9D4FF',
  tabActiveBg: '#263056',
  tabInactive: '#A6A49F',
  badge: '#F2A65A',
  onBadge: '#1C1208',
  successBg: '#17332A',
  successText: '#7FD4A8',
  chipBorder: '#3A3936',
  // Kanban values are the design handoff's dark rendering (docs/design/kanban-spec.md).
  kanban: {
    tab: '#1F1F1F',
    tabText: '#F5F5F5',
    tabActive: '#8AA2F7',
    tabActiveText: '#101A3F',
    alert: '#F2A65A',
    card: '#1C1C1C',
    cardBorder: '#2A2A2A',
    noteInfo: '#9A9A9F',
    noteLive: '#A9BCFF',
    noteWarn: '#F2A65A',
    assigneeBg: '#263056',
    assigneeText: '#C9D4FF',
    primary: '#8AA2F7',
    onPrimary: '#101A3F',
    link: '#A9BCFF',
    needsBg: '#2A2015',
    needsBorder: '#5A4022',
    needsLabel: '#F2A65A',
    row: '#1C1C1C',
    composerBar: '#121212',
    composerBorder: '#262626',
    input: '#1F1F1F',
    lane: {
      triage: { bg: '#2A2A2A', fg: '#C9C9CF' },
      todo: { bg: '#262A33', fg: '#B8C2D9' },
      ready: { bg: '#1F2D4A', fg: '#A9BCFF' },
      running: { bg: '#17332A', fg: '#7FD4A8' },
      blocked: { bg: '#3A2A17', fg: '#F2A65A' },
      done: { bg: '#232323', fg: '#9A9A9F' },
    },
  },
};

export function useTheme(): Theme {
  return useColorScheme() === 'dark' ? dark : light;
}

/** Both palettes, for tests that assert a token (the app reads useTheme()). */
export const THEMES = { light, dark } as const;

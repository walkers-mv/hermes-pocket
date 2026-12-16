/**
 * Glass fix #1 (Codex P1): Inter never blocks startup. The root shows its spinner while
 * fonts load, but the app becomes usable when fonts load, when they fail, when they never
 * settle (deadline → system fonts), and when they arrive after the deadline.
 */
import { act, render, screen } from '@testing-library/react-native';
import RootLayout from '../../app/_layout';
import { FONT_DEADLINE_MS } from '@/lib/fontGate';

jest.mock('@/lib/launch', () => ({ useStartScreenRedirect: () => ({ pending: false }) }));
jest.mock('expo-router', () => {
  const { Text, View } = jest.requireActual('react-native');
  const Stack = ({ children }: { children: unknown }) => <View testID="root-stack">{children as never}</View>;
  Stack.Protected = function Protected({ guard, children }: { guard: boolean; children: unknown }) {
    return guard ? <View>{children as never}</View> : null;
  };
  Stack.Screen = function Screen({ name }: { name: string }) {
    return <Text testID={`screen-${name}`}>{name}</Text>;
  };
  const ThemeProvider = ({ children }: { children: unknown }) => children;
  return { Stack, ThemeProvider, router: { push: jest.fn() } };
});
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));
jest.mock('react-native-safe-area-context', () => ({ SafeAreaProvider: ({ children }: { children: unknown }) => children }));
jest.mock('@/components/ShareIntentHandler', () => ({ ShareIntentHandler: () => null }));
jest.mock('@/components/WikiSyncHost', () => ({ WikiSyncHost: () => null }));
jest.mock('@/lib/wikiBackground', () => ({}));
jest.mock('@/lib/AppContext', () => ({
  AppProvider: ({ children }: { children: unknown }) => children,
  useApp: () => ({ ready: true, creds: null }),
}));

// useFonts() as the test sets it: [loaded, error].
let mockFonts: [boolean, Error | null] = [false, null];
jest.mock('@expo-google-fonts/inter', () => ({
  useFonts: () => mockFonts,
  Inter_400Regular: 1,
  Inter_500Medium: 2,
  Inter_600SemiBold: 3,
  Inter_700Bold: 4,
}));

const usable = () => screen.queryByTestId('screen-pair') !== null;

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  mockFonts = [false, null];
});

it('fonts load: the app renders at once', async () => {
  mockFonts = [true, null];
  await render(<RootLayout />);
  expect(usable()).toBe(true);
});

it('font loading rejects: the app renders with system fonts', async () => {
  mockFonts = [false, new Error('font failed')];
  await render(<RootLayout />);
  expect(usable()).toBe(true);
});

it('font loading never settles: spinner until the deadline, then the app renders', async () => {
  await render(<RootLayout />);
  expect(usable()).toBe(false);
  await act(async () => {
    jest.advanceTimersByTime(FONT_DEADLINE_MS - 1);
  });
  expect(usable()).toBe(false);
  await act(async () => {
    jest.advanceTimersByTime(1);
  });
  expect(usable()).toBe(true);
});

it('fonts resolve after the deadline: the app stays usable (no remount back to the spinner)', async () => {
  await render(<RootLayout />);
  await act(async () => {
    jest.advanceTimersByTime(FONT_DEADLINE_MS);
  });
  expect(usable()).toBe(true);
  const stack = screen.getByTestId('root-stack');
  mockFonts = [true, null];
  await screen.rerender(<RootLayout />);
  expect(usable()).toBe(true);
  expect(screen.getByTestId('root-stack')).toBe(stack);
});

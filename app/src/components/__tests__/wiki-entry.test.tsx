/**
 * W1-A8: the wiki routes sit inside the paired guard, the Library header has
 * the entry icon, and hermes://wiki/{id} deep links route to the page.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import { redirectSystemPath } from '../../app/+native-intent';
import RootLayout from '../../app/_layout';

// The launch redirect (lib/launch.ts, expo-sqlite prefs) is covered by lib/__tests__/launch.test.ts.
jest.mock('@/lib/launch', () => ({ useStartScreenRedirect: () => ({ pending: false }) }));

const mockPush = jest.fn();
jest.mock('expo-router', () => {
  const { Text, View } = jest.requireActual('react-native');
  const Stack = ({ children }: { children: unknown }) => <View>{children as never}</View>;
  Stack.Protected = function Protected({ guard, children }: { guard: boolean; children: unknown }) {
    return guard ? <View>{children as never}</View> : null;
  };
  Stack.Screen = function Screen({ name, options }: { name: string; options?: { headerRight?: () => unknown } }) {
    return (
      <View testID={`screen-${name}`}>
        <Text>{name}</Text>
        {options?.headerRight?.() as never}
      </View>
    );
  };
  // Glass: the root layout wraps the stack in the navigation ThemeProvider (pass-through here).
  const ThemeProvider = ({ children }: { children: unknown }) => children;
  return { Stack, ThemeProvider, router: { push: (...a: unknown[]) => mockPush(...a) } };
});
jest.mock('expo-status-bar', () => ({ StatusBar: () => null }));
jest.mock('react-native-safe-area-context', () => ({ SafeAreaProvider: ({ children }: { children: unknown }) => children }));
jest.mock('@/components/ShareIntentHandler', () => ({ ShareIntentHandler: () => null }));
jest.mock('@/components/WikiSyncHost', () => ({ WikiSyncHost: () => null }));
jest.mock('@/lib/wikiBackground', () => ({}));
let mockCreds: unknown = null;
jest.mock('@/lib/AppContext', () => ({
  AppProvider: ({ children }: { children: unknown }) => children,
  useApp: () => ({ ready: true, creds: mockCreds }),
}));

it('unpaired: no wiki routes, only pairing', async () => {
  mockCreds = null;
  await render(<RootLayout />);
  expect(screen.queryByTestId('screen-wiki/index')).toBeNull();
  expect(screen.queryByTestId('screen-wiki/[id]')).toBeNull();
  expect(screen.getByTestId('screen-pair')).toBeTruthy();
});

it('paired: both wiki routes exist and the Library header opens Notes', async () => {
  mockCreds = { baseUrl: 'https://box', token: 't' };
  await render(<RootLayout />);
  expect(screen.getByTestId('screen-wiki/index')).toBeTruthy();
  expect(screen.getByTestId('screen-wiki/[id]')).toBeTruthy();
  expect(screen.queryByTestId('screen-pair')).toBeNull();
  await fireEvent.press(screen.getByTestId('library-wiki'));
  expect(mockPush).toHaveBeenCalledWith('/wiki');
});

it('hermes://wiki/{id} deep links; bad ids go home; other links unchanged', () => {
  expect(redirectSystemPath({ path: 'hermes://wiki/pg_Xb3k9QmT2vLp8sWz', initial: true })).toBe('/wiki/pg_Xb3k9QmT2vLp8sWz');
  expect(redirectSystemPath({ path: 'hermes://wiki', initial: false })).toBe('/wiki');
  expect(redirectSystemPath({ path: 'hermes://wiki/%2e%2e%2fpair', initial: false })).toBe('/');
  expect(redirectSystemPath({ path: 'hermes://session/abc_1', initial: true })).toBe('/session/abc_1');
  expect(redirectSystemPath({ path: 'hermes://shortcut/new', initial: true })).toBe('/start?kind=new');
});

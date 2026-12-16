/** You → Appearance: System / Light / Dark override the phone's scheme, and stick. */
const mockRows = new Map<string, string>();
jest.mock('expo-sqlite', () => ({
  openDatabaseSync: () => ({
    execSync: () => {},
    getFirstSync: (_s: string, [k]: string[]) => (mockRows.has(k) ? { v: mockRows.get(k)! } : null),
    runSync: (_s: string, [k, v]: string[]) => void mockRows.set(k, v),
  }),
}));
const mockSetColorScheme = jest.fn();
jest.mock('react-native/Libraries/Utilities/useColorScheme', () => ({ __esModule: true, default: () => 'dark' }));

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Appearance, Text } from 'react-native';
import { useTheme } from '@/components/theme';
import { parseAppearance, setAppearance } from '@/lib/appearance';
import { AppearanceSetting } from '../AppearanceSetting';

function Probe() {
  return <Text testID="probe">{useTheme().dark ? 'dark' : 'light'}</Text>;
}

beforeAll(() => {
  (Appearance as unknown as { setColorScheme: unknown }).setColorScheme = mockSetColorScheme;
});
afterEach(() => act(() => setAppearance('system')));

it('parses only light/dark, anything else is system', () => {
  expect(parseAppearance('light')).toBe('light');
  expect(parseAppearance('dark')).toBe('dark');
  expect(parseAppearance('blue')).toBe('system');
  expect(parseAppearance(null)).toBe('system');
});

it('System follows the phone; Light overrides it, is saved, and is told to native', async () => {
  await render(
    <>
      <AppearanceSetting />
      <Probe />
    </>,
  );
  expect(screen.getByTestId('probe')).toHaveTextContent('dark');
  expect(screen.getByTestId('appearance-system').props.accessibilityState).toEqual({ checked: true });
  await fireEvent.press(screen.getByTestId('appearance-light'));
  expect(screen.getByTestId('probe')).toHaveTextContent('light');
  expect(screen.getByTestId('appearance-light').props.accessibilityState).toEqual({ checked: true });
  expect(mockRows.get('appearance:v1')).toBe('light');
  expect(mockSetColorScheme).toHaveBeenLastCalledWith('light');
  await fireEvent.press(screen.getByTestId('appearance-system'));
  expect(screen.getByTestId('probe')).toHaveTextContent('dark');
  expect(mockSetColorScheme).toHaveBeenLastCalledWith('unspecified');
});

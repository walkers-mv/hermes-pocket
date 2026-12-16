/** You-lane kit: StatusDot stays plain views on Android (no SVG per row); PrimaryButton grows with its label. */
import { render, screen } from '@testing-library/react-native';
import { Platform, StyleSheet } from 'react-native';
import { ChipButton, PrimaryButton, StatusDot } from '../kit';

jest.mock('@/lib/appearance', () => ({ useAppearance: () => ['light', () => {}] }));

const realOS = Platform.OS;
const setOS = (os: 'ios' | 'android') => Object.defineProperty(Platform, 'OS', { configurable: true, get: () => os });
const flat = (s: unknown) => StyleSheet.flatten(s as never) as Record<string, unknown>;
afterEach(() => setOS(realOS as 'ios' | 'android'));

it('StatusDot muted (no glow): a crisp dot, no ring, no halo', async () => {
  setOS('android');
  await render(<StatusDot color="#98A29C" />);
  expect(screen.queryByTestId('status-dot-ring', { includeHiddenElements: true })).toBeNull();
  expect(screen.queryByTestId('accent-halo', { includeHiddenElements: true })).toBeNull();
});

it('StatusDot glowing on Android: a tight translucent ring view, no SVG halo', async () => {
  setOS('android');
  await render(<StatusDot color="#4BE3A0" glow testID="dot" />);
  expect(screen.queryByTestId('accent-halo', { includeHiddenElements: true })).toBeNull();
  expect(flat(screen.getByTestId('status-dot-ring', { includeHiddenElements: true }).props.style)).toMatchObject({ backgroundColor: '#4BE3A0' });
});

it('StatusDot on iOS: a coloured shadow, no ring', async () => {
  setOS('ios');
  await render(<StatusDot color="#4BE3A0" glow />);
  expect(screen.queryByTestId('status-dot-ring', { includeHiddenElements: true })).toBeNull();
});

it('PrimaryButton is text-bearing: minHeight, can grow; ChipButton too', async () => {
  await render(
    <>
      <PrimaryButton label="Arm test (2 min + 3 min)" onPress={() => {}} testID="p" size={44} />
      <ChipButton label="Cancel" onPress={() => {}} testID="c" size={44} />
    </>,
  );
  const p = flat(screen.getByTestId('p').props.style);
  expect(p.minHeight).toBe(44);
  expect(p.height).toBeUndefined();
  expect(flat(screen.getByTestId('c').props.style).minHeight).toBe(44);
});

/**
 * RD shell You tab: the settings sections (same body as /settings), plus Agent & box
 * status, Devices (list + revoke, never this phone), Dispatcher for admins only.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Alert } from 'react-native';
import YouScreen from '../../app/(tabs)/you';
import SettingsScreen from '../../app/settings';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({ router: { push: (...a: unknown[]) => mockPush(...a) }, useNavigation: () => ({ setOptions: () => {} }) }));
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
jest.mock('@/lib/push', () => {
  const actual = jest.requireActual('@/lib/push');
  const snap = { kind: 'off' };
  return { ...actual, push: { subscribe: () => () => undefined, getSnapshot: () => snap, register: jest.fn(), unregister: jest.fn(), recheck: jest.fn() } };
});

const mockRequest = jest.fn(async (path: string, init: { method?: string } = {}): Promise<unknown> => {
  if (path === '/agent/status')
    return {
      devices: [
        { id: 'd_me', name: 'Pixel', last_seen: Date.now() / 1000, this_device: true },
        { id: 'd_old', name: 'Old tablet', last_seen: null, this_device: false },
      ],
    };
  if (path === '/devices/d_old' && init.method === 'DELETE') return null;
  throw new Error(`unexpected ${path}`);
});
const health = (admin: boolean | null) => ({ bridge: true, upstream: true, apiVersion: 1, admin, commands: null, rules: null });
let mockApp: Record<string, unknown>;
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));
// The launcher setting row has its own tests (components/launcher/__tests__).
jest.mock('@/components/launcher/StartScreenSetting', () => ({ StartScreenSetting: () => null }));

beforeEach(() => {
  mockPush.mockClear();
  mockRequest.mockClear();
  mockApp = {
    client: { request: mockRequest },
    creds: { baseUrl: 'https://box.tail1234.ts.net:8443', user: 'alice', deviceId: 'd_me', deviceName: 'Pixel', pairedAt: null },
    conn: 'ok',
    health: health(true),
    healthAt: null,
    recheck: jest.fn(),
    outbox: { size: 0 },
    signOut: jest.fn(),
    changeBridge: jest.fn(),
    reportError: jest.fn(),
  };
});

it('renders the settings sections plus agent status, devices and the checks', async () => {
  await render(<YouScreen />);
  expect(await screen.findByTestId('you-device-d_old')).toBeTruthy();
  for (const t of ['Box', 'Push notifications', 'Approvals', 'Kanban', 'Voice', 'Alarms', 'Devices', 'This device', 'Agent'])
    expect(screen.getByText(t.toUpperCase())).toBeTruthy();
  for (const [id, href] of [
    ['you-agent', '/agent'],
    ['open-approval-rules', '/settings/approval-rules'],
    ['open-voice-diagnostics', '/settings/voice-diagnostics'],
    ['open-alarm-check', '/settings/alarm-check'],
    ['open-dispatcher', '/kanban/dispatcher'],
  ]) {
    await fireEvent.press(screen.getByTestId(id));
    expect(mockPush).toHaveBeenLastCalledWith(href);
  }
});

it('devices: this phone has no Revoke; another device is revoked after confirming', async () => {
  const spy = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, buttons) => {
    void buttons?.find((b) => b.text === 'Revoke')?.onPress?.();
  });
  await render(<YouScreen />);
  await screen.findByTestId('you-device-d_old');
  expect(screen.queryByTestId('you-revoke-d_me')).toBeNull();
  await act(async () => {
    fireEvent.press(screen.getByTestId('you-revoke-d_old'));
  });
  expect(mockRequest).toHaveBeenCalledWith('/devices/d_old', { method: 'DELETE' });
  expect(screen.queryByTestId('you-device-d_old')).toBeNull();
  spy.mockRestore();
});

it('Dispatcher is hidden when the bridge says this device is not admin', async () => {
  mockApp.health = health(false);
  await render(<YouScreen />);
  await screen.findByTestId('you-device-d_old');
  expect(screen.queryByTestId('open-dispatcher')).toBeNull();
});

it('/settings renders the same body (no You-only sections)', async () => {
  await render(<SettingsScreen />);
  expect(screen.getByTestId('settings-screen')).toBeTruthy();
  expect(screen.getByTestId('open-approval-rules')).toBeTruthy();
  expect(screen.queryByTestId('you-agent')).toBeNull();
  expect(mockRequest.mock.calls.some(([p]) => p === '/agent/status')).toBe(false);
});

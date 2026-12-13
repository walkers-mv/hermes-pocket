/**
 * Settings → Alarm check with the alarms wrapper faked: exact allowed / not (banner), armed
 * keys, arming the two test items, the settings deep link, cancel, refresh on resume, and
 * the unsupported state (the real route in Jest has no native module).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AppState, PermissionsAndroid, Platform } from 'react-native';
import AlarmCheckScreen from '../../app/settings/alarm-check';
import { AlarmCheck, ALARMS_LATE } from '../AlarmCheck';
import { CHECK_KEYS, type Alarms, type ArmItem } from '@/lib/alarms';

function fake(over: Partial<Alarms> = {}): jest.Mocked<Alarms> {
  let keys: string[] = [];
  return {
    supported: true,
    arm: jest.fn(async (items: ArmItem[]) => {
      keys = items.map((i) => i.key);
      return { armed: items.length, exact: true };
    }),
    cancelAll: jest.fn(async () => {
      keys = [];
    }),
    armedKeys: jest.fn(async () => keys),
    canScheduleExact: jest.fn(async () => true),
    openExactAlarmSettings: jest.fn(async () => {}),
    startupError: jest.fn(async () => null),
    notificationsEnabled: jest.fn(async () => true),
    notShown: jest.fn(async () => ({ count: 0, lastAt: null })),
    clearNotShown: jest.fn(async () => undefined),
    openNotificationSettings: jest.fn(async () => undefined),
    ...over,
  } as jest.Mocked<Alarms>;
}

const realOS = Platform.OS;
const realVersion = Platform.Version;
function setPlatform(OS: string, Version: number) {
  Object.defineProperty(Platform, 'OS', { configurable: true, get: () => OS });
  Object.defineProperty(Platform, 'Version', { configurable: true, get: () => Version });
}
afterEach(() => {
  setPlatform(realOS, realVersion as number);
  jest.restoreAllMocks();
});

test('shows exact allowed and no armed keys; no late banner', async () => {
  await render(<AlarmCheck alarms={fake()} />);
  await waitFor(() => expect(screen.getByTestId('alarm-exact')).toHaveTextContent(/^allowed$/));
  expect(screen.getByTestId('alarm-keys')).toHaveTextContent('none');
  expect(screen.queryByTestId('alarm-late-banner')).toBeNull();
  expect(screen.getByTestId('alarm-replaces')).toBeTruthy();
});

test('exact not allowed → "Alarms may be late" banner', async () => {
  await render(<AlarmCheck alarms={fake({ canScheduleExact: jest.fn(async () => false) })} />);
  await waitFor(() => expect(screen.getByTestId('alarm-exact')).toHaveTextContent('not allowed'));
  expect(screen.getByTestId('alarm-late-banner')).toHaveTextContent(new RegExp(`^${ALARMS_LATE}`));
});

test('Arm test arms a reminder +2 min and an alarm +3 min and lists their keys', async () => {
  const a = fake();
  jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  await render(<AlarmCheck alarms={a} />);
  await waitFor(() => expect(screen.getByTestId('alarm-keys')).toHaveTextContent('none'));
  await fireEvent.press(screen.getByTestId('alarm-arm'));
  await waitFor(() => expect(screen.getByTestId('alarm-keys')).toHaveTextContent(new RegExp(CHECK_KEYS.alarm)));
  const items = a.arm.mock.calls[0][0];
  expect(items.map((i) => [i.key, i.kind, i.at - 1_800_000_000_000])).toEqual([
    [CHECK_KEYS.reminder, 'reminder', 120_000],
    [CHECK_KEYS.alarm, 'alarm', 180_000],
  ]);
  expect(screen.getByTestId('alarm-last')).toHaveTextContent(/2 armed · exact$/);
});

test('Open settings calls openExactAlarmSettings; Cancel all clears the keys', async () => {
  const a = fake();
  await render(<AlarmCheck alarms={a} />);
  await fireEvent.press(screen.getByTestId('alarm-arm'));
  await waitFor(() => expect(screen.getByTestId('alarm-keys')).toHaveTextContent(new RegExp(CHECK_KEYS.reminder)));
  await fireEvent.press(screen.getByTestId('alarm-open-settings'));
  await waitFor(() => expect(a.openExactAlarmSettings).toHaveBeenCalledTimes(1));
  await fireEvent.press(screen.getByTestId('alarm-cancel'));
  await waitFor(() => expect(screen.getByTestId('alarm-keys')).toHaveTextContent('none'));
  expect(a.cancelAll).toHaveBeenCalledTimes(1);
});

test('returning to the app re-reads the permission', async () => {
  let exact = true;
  const listeners: ((s: string) => void)[] = [];
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_t, cb) => {
    listeners.push(cb as (s: string) => void);
    return { remove: jest.fn() } as unknown as ReturnType<typeof AppState.addEventListener>;
  });
  await render(<AlarmCheck alarms={fake({ canScheduleExact: jest.fn(async () => exact) })} />);
  await waitFor(() => expect(screen.getByTestId('alarm-exact')).toHaveTextContent(/^allowed$/));
  exact = false;
  await act(async () => listeners.forEach((l) => l('active')));
  await waitFor(() => expect(screen.getByTestId('alarm-exact')).toHaveTextContent('not allowed'));
});

test('a native failure shows an error, not a crash', async () => {
  await render(<AlarmCheck alarms={fake({ arm: jest.fn(async () => Promise.reject(new Error('x'))) })} />);
  await waitFor(() => expect(screen.getByTestId('alarm-exact')).toHaveTextContent(/^allowed$/));
  await fireEvent.press(screen.getByTestId('alarm-arm'));
  await waitFor(() => expect(screen.getByTestId('alarm-error')).toBeTruthy());
});

test('Android 13+ with notifications off: warns, and arming asks first', async () => {
  setPlatform('android', 36);
  jest.spyOn(PermissionsAndroid, 'check').mockResolvedValue(false);
  const req = jest.spyOn(PermissionsAndroid, 'request').mockResolvedValue('granted');
  const a = fake();
  await render(<AlarmCheck alarms={a} />);
  await waitFor(() => expect(screen.getByTestId('alarm-no-notif')).toBeTruthy());
  await fireEvent.press(screen.getByTestId('alarm-arm'));
  await waitFor(() => expect(a.arm).toHaveBeenCalled());
  expect(req).toHaveBeenCalledWith(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
});

test('the real route without the native module says unsupported', async () => {
  await render(<AlarmCheckScreen />);
  expect(screen.getByTestId('alarm-unsupported')).toBeTruthy();
  expect(screen.queryByTestId('alarm-arm')).toBeNull();
});

test('1.11.1: start-up check shows OK when nothing was recorded', async () => {
  await render(<AlarmCheck alarms={fake()} />);
  await waitFor(() => expect(screen.getByTestId('alarm-startup')).toHaveTextContent('OK, no start-up error recorded'));
});

test('1.11.1: start-up check shows the recorded error', async () => {
  await render(<AlarmCheck alarms={fake({ startupError: jest.fn(async () => 'rearm: java.lang.IllegalStateException: boom') })} />);
  await waitFor(() => expect(screen.getByTestId('alarm-startup')).toHaveTextContent('rearm: java.lang.IllegalStateException: boom'));
});

test('R3: shows the not-shown count and resets it', async () => {
  const a = fake({ notShown: jest.fn(async () => ({ count: 2, lastAt: Date.UTC(2026, 10, 28, 9) })) });
  await render(<AlarmCheck alarms={a} />);
  await waitFor(() => expect(screen.getByTestId('alarm-not-shown')).toHaveTextContent(/^2, last .+ They show as missed once notifications are on/));
  a.notShown.mockResolvedValue({ count: 0, lastAt: null });
  await fireEvent.press(screen.getByTestId('alarm-clear-not-shown'));
  expect(a.clearNotShown).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.getByTestId('alarm-not-shown')).toHaveTextContent(/^none$/));
  expect(screen.queryByTestId('alarm-clear-not-shown')).toBeNull();
});

test('R3: the module says it cannot post (channel blocked / Android < 13) → warns, settings button', async () => {
  setPlatform('android', 30);
  const a = fake({ notificationsEnabled: jest.fn(async () => false) });
  await render(<AlarmCheck alarms={a} />);
  await waitFor(() => expect(screen.getByTestId('alarm-no-notif')).toBeTruthy());
  await fireEvent.press(screen.getByTestId('alarm-open-notif-settings'));
  expect(a.openNotificationSettings).toHaveBeenCalledTimes(1);
});

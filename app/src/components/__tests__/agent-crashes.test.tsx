/**
 * A1 Agent tab: "Crashes (7 days): N" with the last one, red within 24 h, a sheet listing
 * recent crashes (no stacks), hidden on a bridge that doesn't report crashes.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import { crashRow, parseCrashList, parseCrashSummary, shortException } from '@/lib/agent';
import AgentScreen from '../../app/agent';

jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
let mockApp: { client: unknown; conn: string; reportError: jest.Mock };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const NOW = Math.floor(Date.now() / 1000);
const BASE = { bridge: null, gateway: null, patches: [], model: null, jobs: null, devices: [] };
const LIST = {
  object: 'list',
  data: [
    { id: 7, kind: 'native', app_version: '1.11.3', version_code: 16, exception: 'java.util.regex.PatternSyntaxException',
      top_frame: 'at io.github.walkersmv.hermes.push.Payload.<clinit>(Payload.kt:12)', occurred_at: NOW - 3600 },
    { id: 6, kind: 'js', app_version: '1.11.2', version_code: 15, exception: 'TypeError', top_frame: null, occurred_at: NOW - 3 * 86400 },
  ],
};

function client(status: unknown, list: unknown = LIST) {
  const request = jest.fn(async (path: string) => {
    if (path === '/agent/status') return status;
    if (path.startsWith('/diagnostics/crashes')) return list;
    throw new Error(`unexpected ${path}`);
  });
  return { request, baseUrl: 'https://box' };
}

it('parses the summary and the list leniently', () => {
  expect(parseCrashSummary(undefined)).toBeNull();
  expect(parseCrashSummary({ count_7d: 'x' })).toBeNull();
  expect(parseCrashSummary({ count_7d: 0, count_24h: 0, last: null })).toEqual({ count7d: 0, count24h: 0, last: null });
  expect(parseCrashList({ data: [{ id: 1 }, { exception: 'E' }, 'junk'] })).toEqual([]);
  expect(parseCrashList(LIST)[0]).toEqual(expect.objectContaining({ id: '7', exception: 'java.util.regex.PatternSyntaxException', kind: 'native' }));
  expect(shortException('java.util.regex.PatternSyntaxException')).toBe('PatternSyntaxException');
  expect(crashRow({ count7d: 2, count24h: 1, last: null })?.tone).toBe('bad');
  expect(crashRow({ count7d: 2, count24h: 0, last: null })?.tone).toBe('dim');
  expect(crashRow({ count7d: 0, count24h: 0, last: null })?.tone).toBe('ok');
});

it('shows the count and the last crash, and the sheet lists recent ones', async () => {
  const crashes = { count_7d: 2, count_24h: 1, last: { app_version: '1.11.3', exception: 'java.util.regex.PatternSyntaxException', occurred_at: NOW - 3600 } };
  const c = client({ ...BASE, crashes });
  mockApp = { conn: 'ok', reportError: jest.fn(), client: c };
  await render(<AgentScreen />);
  expect(await screen.findByText('Crashes (7 days)')).toBeTruthy();
  expect(screen.getByText('2')).toBeTruthy();
  expect(screen.getByText(/^Last: PatternSyntaxException in 1\.11\.3, /)).toBeTruthy();
  await fireEvent.press(screen.getByTestId('crash-row'));
  expect(await screen.findByTestId('crash-7')).toBeTruthy();
  expect(screen.getByTestId('crash-6')).toBeTruthy();
  expect(screen.getByText('TypeError')).toBeTruthy();
  expect(screen.getByText(/^JS · 1\.11\.2 · /)).toBeTruthy();
  expect(screen.getByText('at io.github.walkersmv.hermes.push.Payload.<clinit>(Payload.kt:12)')).toBeTruthy();
  expect(c.request).toHaveBeenCalledWith('/diagnostics/crashes?limit=50');
});

it('no crashes: 0 and an empty sheet', async () => {
  mockApp = { conn: 'ok', reportError: jest.fn(), client: client({ ...BASE, crashes: { count_7d: 0, count_24h: 0, last: null } }, { data: [] }) };
  await render(<AgentScreen />);
  expect(await screen.findByText('Crashes (7 days)')).toBeTruthy();
  expect(screen.getByText('0')).toBeTruthy();
  await fireEvent.press(screen.getByTestId('crash-row'));
  expect(await screen.findByText('No crashes reported.')).toBeTruthy();
});

it('an older bridge without `crashes`: no row', async () => {
  mockApp = { conn: 'ok', reportError: jest.fn(), client: client(BASE) };
  await render(<AgentScreen />);
  expect(await screen.findByText('Devices'.toUpperCase())).toBeTruthy();
  expect(screen.queryByText('Crashes (7 days)')).toBeNull();
});

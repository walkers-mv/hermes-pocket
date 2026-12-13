/**
 * Wave 2 triggers in the tree: reconcile at start-up / reconnect and on foreground
 * (throttled), none while offline, the background job registered while paired, and unpair
 * cancels every armed alarm.
 */
import { act, render } from '@testing-library/react-native';
import { AppState } from 'react-native';
import type { Alarms } from '../../lib/alarms'; // lane wiki-alarms' wrapper (type only)
import { resetWikiSyncForTesting, wikiSync } from '@/lib/wikiSync';
import { FOREGROUND_GAP_MS, WikiSyncHost } from '../WikiSyncHost';

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('@/lib/wikiBackground', () => ({ setBackgroundSync: jest.fn(async () => undefined) }));
const mockStore = new Map<string, unknown>();
jest.mock('@/lib/cache', () => ({
  cache: {
    wiki: (k: string) => (mockStore.has(k) ? JSON.parse(JSON.stringify(mockStore.get(k))) : null),
    setWiki: (k: string, v: unknown) => mockStore.set(k, JSON.parse(JSON.stringify(v))),
    forgetWiki: (k: string) => mockStore.delete(k),
  },
}));
let mockApp: { client: unknown; conn: string; creds: unknown; reportError: jest.Mock };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));
const { setBackgroundSync } = jest.requireMock('@/lib/wikiBackground') as { setBackgroundSync: jest.Mock };

let appStateCb: ((s: string) => void) | null = null;
const fake = () =>
  ({
    supported: true,
    arm: jest.fn(async (items: unknown[]) => ({ armed: items.length, exact: true })),
    cancelAll: jest.fn(async () => undefined),
    armedKeys: jest.fn(async () => []),
    canScheduleExact: jest.fn(async () => true),
    openExactAlarmSettings: jest.fn(async () => undefined),
    startupError: jest.fn(async () => null),
    notificationsEnabled: jest.fn(async () => true),
    notShown: jest.fn(async () => ({ count: 0, lastAt: null })),
    clearNotShown: jest.fn(async () => undefined),
    openNotificationSettings: jest.fn(async () => undefined),
  }) as unknown as jest.Mocked<Alarms>;
let alarms: ReturnType<typeof fake>;

beforeEach(() => {
  mockStore.clear();
  alarms = fake();
  resetWikiSyncForTesting(undefined, alarms);
  setBackgroundSync.mockClear();
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((_: string, cb: (s: string) => void) => {
    appStateCb = cb;
    return { remove: () => (appStateCb = null) };
  }) as never);
});
afterEach(() => jest.restoreAllMocks());

const client = () => ({ request: jest.fn(async () => ({ items: [] })) });
const flush = () => act(async () => {});

it('reconciles at start-up and on foreground (at most once a minute); registers the background job', async () => {
  const c = client();
  mockApp = { client: c, conn: 'ok', creds: { token: 't' }, reportError: jest.fn() };
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  await render(<WikiSyncHost />);
  await flush();
  expect(c.request).toHaveBeenCalledTimes(1);
  expect(setBackgroundSync).toHaveBeenCalledWith(true);
  await act(async () => appStateCb!('active'));
  expect(c.request).toHaveBeenCalledTimes(1); // throttled
  expect(alarms.canScheduleExact).toHaveBeenCalled(); // permission re-read on every foreground
  now.mockReturnValue(1_000_000 + FOREGROUND_GAP_MS + 1);
  await act(async () => appStateCb!('background'));
  await act(async () => appStateCb!('active'));
  await flush();
  expect(c.request).toHaveBeenCalledTimes(2);
});

it('offline: no fetch (the module keeps firing from its own copy)', async () => {
  const c = client();
  mockApp = { client: c, conn: 'offline', creds: { token: 't' }, reportError: jest.fn() };
  await render(<WikiSyncHost />);
  await flush();
  expect(c.request).not.toHaveBeenCalled();
});

it('unpair: cancels every alarm and unregisters the background job', async () => {
  const c = client();
  mockApp = { client: c, conn: 'ok', creds: { token: 't' }, reportError: jest.fn() };
  const r = await render(<WikiSyncHost />);
  await flush();
  mockApp = { client: null, conn: 'ok', creds: null, reportError: jest.fn() };
  await r.rerender(<WikiSyncHost />);
  await flush();
  expect(alarms.cancelAll).toHaveBeenCalledTimes(1);
  expect(setBackgroundSync).toHaveBeenLastCalledWith(false);
  expect(wikiSync.state().tasks).toBeNull();
});

it('a fetch error goes to reportError (the 401 path)', async () => {
  const err = new Error('boom');
  const c = { request: jest.fn(async () => Promise.reject(err)) };
  mockApp = { client: c, conn: 'ok', creds: { token: 't' }, reportError: jest.fn() };
  await render(<WikiSyncHost />);
  await flush();
  expect(mockApp.reportError).toHaveBeenCalledWith(err);
});

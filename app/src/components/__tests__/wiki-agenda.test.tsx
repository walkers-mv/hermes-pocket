/**
 * Wave 2 (K18) Agenda screen + D21 explainer/banner: groups, tick → POST /done with
 * page_id, 409/404 → "Open the page", read-only, offline from the persisted set with
 * "last synced", the explainer's trigger and buttons, the persistent banner.
 * No task text in console.* (spy).
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import { ApiError } from '@/lib/api';
import type { Alarms } from '../../lib/alarms'; // lane wiki-alarms' wrapper (type only)
import { localDate, addDays } from '@/lib/wikiReconcile';
import { resetWikiSyncForTesting, wikiSync } from '@/lib/wikiSync';
import AgendaScreen from '../../app/wiki/agenda';
import { AlarmsExplainer, AlarmsLateBanner, NotificationsExplainer, NotificationsOffBanner } from '../WikiSync';

const SECRET = 'SECRET_TODO_agenda';
const mockPush = jest.fn();
jest.mock('expo-router', () => ({ router: { push: (...a: unknown[]) => mockPush(...a) }, Stack: { Screen: () => null } }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
type MockAlarms = jest.Mocked<Alarms>;
let mockAlarms: MockAlarms | null = null;
/** The wrapper wikiSync arms through (wikiBackground injects the real one at app start). */
function setAlarms(a: MockAlarms) {
  mockAlarms = a;
  resetWikiSyncForTesting(undefined, a);
}
const mockStore = new Map<string, unknown>();
jest.mock('@/lib/cache', () => ({
  cache: {
    wiki: (k: string) => (mockStore.has(k) ? JSON.parse(JSON.stringify(mockStore.get(k))) : null),
    setWiki: (k: string, v: unknown) => mockStore.set(k, JSON.parse(JSON.stringify(v))),
    forgetWiki: (k: string) => mockStore.delete(k),
  },
}));
let mockApp: { client: unknown; conn: string; reportError: jest.Mock };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const today = localDate(Date.now());
const key = (n: number) => `tk_${n.toString(16).padStart(16, '0')}`;
const wire = (n: number, extra: Record<string, unknown> = {}) => ({ key: key(n), page_id: `pg_p${n}`, page_title: 'House', root: 'notes', text: `${SECRET} ${n}`, done: false, date: null, time: null, alarm: false, every: null, ...extra });
const ITEMS = [
  wire(1, { date: addDays(today, -3) }),
  wire(2, { date: today }),
  wire(3, { date: addDays(today, 2), time: '23:30', alarm: true }),
  wire(4),
  wire(5, { date: addDays(today, 20) }),
];

function fakeAlarms(exact: boolean, notif: boolean = true) {
  return {
    supported: true,
    arm: jest.fn(async (items: unknown[]) => ({ armed: items.length, exact })),
    cancelAll: jest.fn(async () => undefined),
    armedKeys: jest.fn(async () => []),
    canScheduleExact: jest.fn(async () => exact),
    openExactAlarmSettings: jest.fn(async () => undefined),
    startupError: jest.fn(async () => null),
    notificationsEnabled: jest.fn(async () => notif),
    notShown: jest.fn(async () => ({ count: 0, lastAt: null })),
    clearNotShown: jest.fn(async () => undefined),
    openNotificationSettings: jest.fn(async () => undefined),
  } as unknown as MockAlarms;
}

function bridge(onDone?: (path: string, body: unknown) => unknown) {
  const request = jest.fn(async (path: string, init?: { method?: string; body?: unknown }) => {
    if (path.startsWith('/wiki/tasks?')) return { items: ITEMS, count: ITEMS.length, warnings: 0 };
    if (init?.method === 'POST' && /^\/wiki\/tasks\/tk_\w+\/done$/.test(path)) return onDone ? onDone(path, init.body) : { ok: true };
    throw new Error(`unexpected ${path}`);
  });
  return { request };
}

let spies: jest.SpyInstance[] = [];
beforeEach(() => {
  mockStore.clear();
  mockPush.mockClear();
  setAlarms(fakeAlarms(true));
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => jest.spyOn(console, k));
});
afterEach(() => {
  expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain(SECRET);
  jest.restoreAllMocks();
});

it('groups overdue / today / next 7 days / undated; later items are left out', async () => {
  mockApp = { client: bridge(), conn: 'ok', reportError: jest.fn() };
  await render(<AgendaScreen />);
  expect(await screen.findByText(`${SECRET} 1`)).toBeTruthy();
  expect(screen.getByText('Overdue · 1')).toBeTruthy();
  expect(screen.getByText('Today · 1')).toBeTruthy();
  expect(screen.getByText('Next 7 days · 1')).toBeTruthy();
  expect(screen.getByText('Undated · 1')).toBeTruthy();
  expect(screen.queryByText(`${SECRET} 5`)).toBeNull();
  expect(screen.getByTestId('agenda-synced')).toHaveTextContent(/^Synced/);
  // Tapping the text opens the page.
  await fireEvent.press(screen.getByTestId(`agenda-open-${key(4)}`));
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/wiki/[id]', params: { id: 'pg_p4' } });
});

it('tick → POST /wiki/tasks/{key}/done {done, page_id}; the item leaves the list', async () => {
  const b = bridge();
  mockApp = { client: b, conn: 'ok', reportError: jest.fn() };
  await render(<AgendaScreen />);
  await screen.findByText(`${SECRET} 2`);
  await fireEvent.press(screen.getByTestId(`agenda-tick-${key(2)}`));
  await waitFor(() => expect(screen.queryByText(`${SECRET} 2`)).toBeNull());
  const post = b.request.mock.calls.find(([p]) => p.endsWith('/done'))!;
  expect(post[0]).toBe(`/wiki/tasks/${key(2)}/done`);
  expect(post[1]).toEqual({ method: 'POST', body: { done: true, page_id: 'pg_p2' } });
});

async function expectOpenThePage(err: ApiError) {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  mockApp = {
    client: bridge(() => {
      throw err;
    }),
    conn: 'ok',
    reportError: jest.fn(),
  };
  await render(<AgendaScreen />);
  await screen.findByText(`${SECRET} 3`);
  await fireEvent.press(screen.getByTestId(`agenda-tick-${key(3)}`));
  await waitFor(() => expect(alert).toHaveBeenCalled());
  const [title, , buttons] = alert.mock.calls[0];
  expect(title).toBe('This todo changed on the box');
  const open = (buttons as { text: string; onPress?: () => void }[]).find((x) => x.text === 'Open the page')!;
  await act(async () => open.onPress!());
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/wiki/[id]', params: { id: 'pg_p3' } });
  expect(screen.getByText(`${SECRET} 3`)).toBeTruthy(); // not ticked here
  expect(mockApp.reportError).not.toHaveBeenCalled();
}

it('409 task_moved → "Open the page", which opens it', () => expectOpenThePage(new ApiError('Conflict', 409, 'http', { code: 'task_moved' })));
it('404 task_not_found → "Open the page" too', () => expectOpenThePage(new ApiError('Not found', 404, 'not_found', { code: 'task_not_found' })));

it('403 read_only_page → read-only note, item kept', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  mockApp = {
    client: bridge(() => {
      throw new ApiError('Forbidden', 403, 'unauthorized', { code: 'read_only_page' });
    }),
    conn: 'ok',
    reportError: jest.fn(),
  };
  await render(<AgendaScreen />);
  await screen.findByText(`${SECRET} 4`);
  await fireEvent.press(screen.getByTestId(`agenda-tick-${key(4)}`));
  await waitFor(() => expect(alert).toHaveBeenCalledWith('Read-only', expect.any(String)));
  expect(screen.getByText(`${SECRET} 4`)).toBeTruthy();
});

it('offline: the persisted set with "last synced", ticking disabled, no fetch', async () => {
  // A previous online sync left the list on the phone.
  await wikiSync.reconcile(bridge());
  resetWikiSyncForTesting();
  const b = bridge();
  mockApp = { client: b, conn: 'offline', reportError: jest.fn() };
  await render(<AgendaScreen />);
  expect(screen.getByText(`${SECRET} 1`)).toBeTruthy();
  expect(screen.getByTestId('agenda-synced')).toHaveTextContent(/^Offline, last synced .*Ticking needs a connection\./);
  await fireEvent.press(screen.getByTestId(`agenda-tick-${key(1)}`));
  expect(b.request).not.toHaveBeenCalled();
  expect(screen.getByText(`${SECRET} 1`)).toBeTruthy();
});

it('offline and never synced: says so', async () => {
  mockApp = { client: bridge(), conn: 'offline', reportError: jest.fn() };
  await render(<AgendaScreen />);
  expect(screen.getByTestId('agenda-never')).toHaveTextContent(/loads once you’re connected/);
});

describe('D21 explainer + banner', () => {
  const timed = { request: jest.fn(async () => ({ items: [wire(9, { date: addDays(today, 2), time: '09:00' })] })) };

  it('appears the first time a timed todo is armed with exact off; Allow opens the settings page; banner persists', async () => {
    setAlarms(fakeAlarms(false));
    await render(
      <>
        <AlarmsExplainer />
        <AlarmsLateBanner />
      </>,
    );
    expect(screen.queryByTestId('alarms-explainer')).toBeNull();
    expect(screen.queryByTestId('alarms-late')).toBeNull();
    await act(() => wikiSync.reconcile(timed));
    expect(screen.getByTestId('alarms-explainer')).toBeTruthy();
    expect(screen.getByTestId('alarms-late')).toHaveTextContent('Alarms may be late. Tap to allow exact alarms.');
    await fireEvent.press(screen.getByTestId('alarms-explainer-allow'));
    expect(mockAlarms!.openExactAlarmSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('alarms-explainer')).toBeNull();
    expect(screen.getByTestId('alarms-late')).toBeTruthy();
    // Not again on the next reconcile.
    await act(() => wikiSync.reconcile(timed));
    expect(screen.queryByTestId('alarms-explainer')).toBeNull();
    // The banner also opens the settings page.
    await fireEvent.press(screen.getByTestId('alarms-late'));
    expect(mockAlarms!.openExactAlarmSettings).toHaveBeenCalledTimes(2);
  });

  it('"Not now" dismisses for good; never shown when exact is allowed', async () => {
    setAlarms(fakeAlarms(false));
    await render(<AlarmsExplainer />);
    await act(() => wikiSync.reconcile(timed));
    await fireEvent.press(screen.getByTestId('alarms-explainer-later'));
    expect(screen.queryByTestId('alarms-explainer')).toBeNull();
    expect(mockStore.get('alarms-explained:v1')).toBe(true);
    expect(mockAlarms!.openExactAlarmSettings).not.toHaveBeenCalled();
  });

  it('exact allowed: no explainer, no banner', async () => {
    setAlarms(fakeAlarms(true));
    await render(
      <>
        <AlarmsExplainer />
        <AlarmsLateBanner />
      </>,
    );
    await act(() => wikiSync.reconcile(timed));
    expect(screen.queryByTestId('alarms-explainer')).toBeNull();
    expect(screen.queryByTestId('alarms-late')).toBeNull();
  });
});

describe('R3: notifications off', () => {
  const timed = { request: jest.fn(async () => ({ items: [wire(9, { date: addDays(today, 2), time: '09:00' })] })) };
  const both = (
    <>
      <NotificationsExplainer />
      <NotificationsOffBanner />
    </>
  );

  it('first timed todo armed with notifications off → asks with an explanation; the banner stays', async () => {
    setAlarms(fakeAlarms(true, false));
    const ask = jest.fn(async () => 'denied' as const);
    wikiSync.useNotificationRequest(ask);
    await render(both);
    expect(screen.queryByTestId('notif-explainer')).toBeNull();
    await act(() => wikiSync.reconcile(timed));
    expect(screen.getByTestId('notif-explainer')).toHaveTextContent(/Android hides them/);
    expect(screen.getByTestId('notif-off')).toHaveTextContent("Reminders can't show: notifications are off. Tap to turn them on.");
    await fireEvent.press(screen.getByTestId('notif-explainer-allow'));
    expect(ask).toHaveBeenCalledTimes(1);
    // Denied: no settings page pushed on them, sheet gone for good, banner stays.
    expect(mockAlarms!.openNotificationSettings).not.toHaveBeenCalled();
    expect(screen.queryByTestId('notif-explainer')).toBeNull();
    expect(screen.getByTestId('notif-off')).toBeTruthy();
    await act(() => wikiSync.reconcile(timed));
    expect(screen.queryByTestId('notif-explainer')).toBeNull();
  });

  it('denied twice (never ask again) → the banner opens the notification settings', async () => {
    setAlarms(fakeAlarms(true, false));
    wikiSync.useNotificationRequest(async () => 'never_ask_again');
    await render(both);
    await act(() => wikiSync.reconcile(timed));
    await fireEvent.press(screen.getByTestId('notif-off'));
    expect(mockAlarms!.openNotificationSettings).toHaveBeenCalledTimes(1);
  });

  it('granted → banner goes away, no settings page', async () => {
    setAlarms(fakeAlarms(true, false));
    wikiSync.useNotificationRequest(async () => {
      mockAlarms!.notificationsEnabled.mockResolvedValue(true);
      return 'granted';
    });
    await render(both);
    await act(() => wikiSync.reconcile(timed));
    await fireEvent.press(screen.getByTestId('notif-explainer-allow'));
    await waitFor(() => expect(screen.queryByTestId('notif-off')).toBeNull());
    expect(mockAlarms!.openNotificationSettings).not.toHaveBeenCalled();
  });

  it('only the exact-alarm sheet shows first when both are off', async () => {
    setAlarms(fakeAlarms(false, false));
    await render(
      <>
        <AlarmsExplainer />
        <NotificationsExplainer />
      </>,
    );
    await act(() => wikiSync.reconcile(timed));
    expect(screen.getByTestId('alarms-explainer')).toBeTruthy();
    expect(screen.queryByTestId('notif-explainer')).toBeNull();
    await fireEvent.press(screen.getByTestId('alarms-explainer-later'));
    expect(screen.getByTestId('notif-explainer')).toBeTruthy();
  });

  it('notifications on, or no timed todo: no sheet, no banner', async () => {
    setAlarms(fakeAlarms(true, true));
    await render(both);
    await act(() => wikiSync.reconcile(timed));
    expect(screen.queryByTestId('notif-explainer')).toBeNull();
    expect(screen.queryByTestId('notif-off')).toBeNull();
    setAlarms(fakeAlarms(true, false));
    await act(() => wikiSync.reconcile({ request: jest.fn(async () => ({ items: [wire(9)] })) }));
    expect(screen.queryByTestId('notif-off')).toBeNull();
  });

  it('the Agenda screen shows the banner next to "Alarms may be late" and checks on open', async () => {
    setAlarms(fakeAlarms(false, false));
    mockApp = { client: timed, conn: 'ok', reportError: jest.fn() };
    await render(<AgendaScreen />);
    await waitFor(() => expect(screen.getByTestId('notif-off')).toBeTruthy());
    expect(screen.getByTestId('alarms-late')).toBeTruthy();
    expect(mockAlarms!.notificationsEnabled).toHaveBeenCalled();
  });
});

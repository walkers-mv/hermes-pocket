/**
 * Side drawer on the chat list (docs/design/drawer-nav-spec.md): open from the
 * header, close by X / scrim / Android back / navigation (close BEFORE route),
 * row order, the unread badge on Notifications, and the panel's geometry.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import * as RN from 'react-native';
import { StyleSheet } from 'react-native';
import { useState } from 'react';
import { MainDrawer } from '../MainDrawer';
import SessionsScreen from '../../app/index';

const log: string[] = [];
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    router: { push: (href: string) => log.push(`push ${href}`), dismissTo: (href: string) => log.push(`dismissTo ${href}`) },
    Stack: { Screen: ({ options }: { options: { headerLeft?: () => unknown } }) => options.headerLeft?.() ?? null },
    useFocusEffect: (cb: () => void | (() => void)) => useEffect(cb, [cb]),
  };
});
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 24, bottom: 0, left: 0, right: 0 }) };
});
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
jest.mock('@/lib/cache', () => ({ cache: { sessions: () => [], setSessions: () => {}, forgetSession: () => {} } }));

let unreadCount = 3;
const mockRequest = jest.fn(async (path: string) => {
  if (path.startsWith('/sessions?')) return { object: 'list', data: [{ id: 's1', title: 'Garden plan', last_active: 300 }], has_more: false };
  if (path === '/runs?active=1') return { data: [] };
  if (path.startsWith('/notifications?'))
    return { data: Array.from({ length: 4 }, (_, i) => ({ read_at: i < unreadCount ? null : 5 })), has_more: false };
  throw new Error('unexpected');
});
const mockApp = {
  client: { request: mockRequest, createSession: jest.fn(), deleteSession: jest.fn(), renameSession: jest.fn() },
  conn: 'ok',
  reportError: jest.fn(),
  outbox: { dropSession: jest.fn() },
};
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

/** The drawer with the parent's open state, logging onClose into the same log as router.push. */
function Harness({ badge = null as string | null, initial = true, active = undefined as 'chats' | 'kanban' | undefined }) {
  const [open, setOpen] = useState(initial);
  return (
    <>
      <RN.Pressable testID="opener" onPress={() => setOpen(true)} />
      <RN.Text testID="state">{open ? 'open' : 'closed'}</RN.Text>
      <MainDrawer
        open={open}
        badge={badge}
        active={active}
        onClose={() => {
          log.push('close');
          setOpen(false);
        }}
      />
    </>
  );
}

const ROWS = ['Chats', 'Notifications', 'Scheduled', 'Kanban', 'Library', 'Agents', 'Wiki', 'Settings'];

beforeEach(() => {
  log.length = 0;
  unreadCount = 3;
  mockRequest.mockClear();
});
afterEach(() => jest.restoreAllMocks());

it('renders nothing while closed', async () => {
  await render(<Harness initial={false} />);
  expect(screen.queryByTestId('drawer-panel')).toBeNull();
  expect(screen.queryByText('Notifications')).toBeNull();
});

it('rows in the spec order, Chats active, a menu-labelled modal panel', async () => {
  await render(<Harness />);
  const panel = screen.getByTestId('drawer-panel');
  expect(panel.props.accessibilityViewIsModal).toBe(true);
  expect(panel.props.accessibilityLabel).toBe('Main menu');
  // Document order inside the panel: close button, the seven rows, then Settings (after spacer + divider).
  const labels = within(panel)
    .getAllByRole('button')
    .map((b) => b.props.accessibilityLabel);
  expect(labels).toEqual(['Close menu', ...ROWS]);
  expect(screen.getByTestId('drawer-chats').props.accessibilityState).toEqual({ selected: true });
  expect(screen.getByTestId('drawer-wiki').props.accessibilityState).toEqual({ selected: false });
});

it.each([
  ['close button', () => fireEvent.press(screen.getByTestId('drawer-close'))],
  ['scrim tap', () => fireEvent.press(screen.getByTestId('drawer-scrim', { includeHiddenElements: true }))],
  ['Android back', () => fireEvent(screen.getByTestId('drawer-modal'), 'requestClose')],
])('closes on %s (animated out, then unmounted)', async (_name, act_) => {
  await render(<Harness />);
  await act(async () => {
    await act_();
  });
  expect(log).toEqual(['close']);
  expect(screen.getByTestId('state')).toHaveTextContent('closed');
  await waitFor(() => expect(screen.queryByTestId('drawer-panel')).toBeNull());
});

it.each([
  ['notifications', '/inbox'],
  ['scheduled', '/jobs'],
  ['kanban', '/kanban'],
  ['library', '/artifacts'],
  ['agents', '/agent'],
  ['wiki', '/wiki'],
  ['settings', '/settings'],
])('%s closes the drawer first, then routes to %s', async (row, href) => {
  await render(<Harness />);
  await fireEvent.press(screen.getByTestId(`drawer-${row}`));
  expect(log).toEqual(['close', `push ${href}`]);
  // Gone at once: no exit animation over the next screen.
  expect(screen.queryByTestId('drawer-panel')).toBeNull();
});

it('Chats just closes (already on /)', async () => {
  await render(<Harness />);
  await fireEvent.press(screen.getByTestId('drawer-chats'));
  expect(log).toEqual(['close']);
});

describe('hosted by the Kanban board', () => {
  it('Kanban row is active, Chats is not', async () => {
    await render(<Harness active="kanban" />);
    expect(screen.getByTestId('drawer-kanban').props.accessibilityState).toEqual({ selected: true });
    expect(screen.getByTestId('drawer-chats').props.accessibilityState).toEqual({ selected: false });
  });

  it('Kanban just closes; Chats closes then goes back to the chat list', async () => {
    await render(<Harness active="kanban" />);
    await fireEvent.press(screen.getByTestId('drawer-kanban'));
    expect(log).toEqual(['close']);
    await fireEvent.press(screen.getByTestId('opener'));
    await fireEvent.press(screen.getByTestId('drawer-chats'));
    expect(log).toEqual(['close', 'close', 'dismissTo /']);
  });
});

it('unread badge on the Notifications row only, and in its label', async () => {
  await render(<Harness badge="3" />);
  expect(screen.getByTestId('inbox-badge')).toHaveTextContent('3');
  expect(screen.getByTestId('drawer-notifications')).toContainElement(screen.getByTestId('inbox-badge'));
  expect(screen.getByTestId('drawer-notifications').props.accessibilityLabel).toBe('Notifications, 3 unread');
  expect(screen.getAllByTestId('inbox-badge')).toHaveLength(1);
});

it('no badge when nothing is unread', async () => {
  await render(<Harness badge={null} />);
  expect(screen.queryByTestId('inbox-badge')).toBeNull();
  expect(screen.getByTestId('drawer-notifications').props.accessibilityLabel).toBe('Notifications');
});

it('render note (dark): 300px panel on the drawer token, 1px border, 52px rows r12, active row tokens, scrim 0.6', async () => {
  jest.spyOn(RN, 'useColorScheme').mockReturnValue('dark');
  await render(<Harness badge="2" />);
  // Let the open animation land.
  await waitFor(() =>
    expect(StyleSheet.flatten(screen.getByTestId('drawer-panel').props.style).transform).toEqual([{ translateX: 0 }]),
  );
  const panel = StyleSheet.flatten(screen.getByTestId('drawer-panel').props.style);
  expect(panel).toMatchObject({
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    width: 300,
    backgroundColor: '#1A1A1A',
    borderRightWidth: 1,
    borderRightColor: '#2A2A2A',
    paddingHorizontal: 12,
    paddingTop: 24 + 8,
    paddingBottom: 24,
    gap: 4,
  });
  const chats = StyleSheet.flatten(screen.getByTestId('drawer-chats').props.style);
  expect(chats).toMatchObject({ height: 52, borderRadius: 12, paddingHorizontal: 14, gap: 16, backgroundColor: '#263056' });
  expect(StyleSheet.flatten(screen.getByText('Chats').props.style)).toMatchObject({ color: '#C9D4FF', fontSize: 16, fontWeight: '500' });
  expect(StyleSheet.flatten(screen.getByText('Wiki').props.style)).toMatchObject({ color: '#ECEBE8' });
  expect(StyleSheet.flatten(screen.getByTestId('drawer-scrim', { includeHiddenElements: true }).props.style).backgroundColor).toBe('rgba(0,0,0,0.6)');
  expect(StyleSheet.flatten(screen.getByText('Hermes').props.style)).toMatchObject({ fontSize: 24, fontWeight: '700' });
});

it('narrow screens cap the panel at 85% of the width', async () => {
  jest.spyOn(RN.Dimensions, 'get').mockReturnValue({ width: 320, height: 640, scale: 2, fontScale: 1 });
  await render(<Harness />);
  expect(StyleSheet.flatten(screen.getByTestId('drawer-panel').props.style).width).toBe(272);
});

describe('on the chat list', () => {
  it('hamburger carries an unread dot and says so in its label', async () => {
    await render(<SessionsScreen />);
    await screen.findByText('Garden plan');
    await waitFor(() => expect(screen.getByTestId('menu-unread-dot')).toBeTruthy());
    const menu = screen.getByTestId('header-menu');
    expect(menu.props.accessibilityLabel).toBe('Open menu, 3 unread');
    expect(menu).toContainElement(screen.getByTestId('menu-unread-dot'));
    const dot = StyleSheet.flatten(screen.getByTestId('menu-unread-dot').props.style);
    expect(dot).toMatchObject({ position: 'absolute', width: 9, height: 9 });
  });

  it('no dot and a plain label when nothing is unread', async () => {
    unreadCount = 0;
    await render(<SessionsScreen />);
    await screen.findByText('Garden plan');
    await waitFor(() => expect(mockRequest.mock.calls.some(([p]) => p.startsWith('/notifications?'))).toBe(true));
    await act(async () => {});
    expect(screen.queryByTestId('menu-unread-dot')).toBeNull();
    expect(screen.getByTestId('header-menu').props.accessibilityLabel).toBe('Open menu');
  });

  it('hamburger opens the drawer over the still-mounted list; picking a row closes then routes', async () => {
    await render(<SessionsScreen />);
    expect(await screen.findByText('Garden plan')).toBeTruthy();
    const menu = screen.getByTestId('header-menu');
    expect(screen.queryByTestId('drawer-panel')).toBeNull();

    await fireEvent.press(menu);
    expect(screen.getByTestId('drawer-panel')).toBeTruthy();
    expect(screen.getByText('Garden plan')).toBeTruthy(); // list not unmounted
    await waitFor(() => expect(screen.getByTestId('inbox-badge')).toHaveTextContent('3'));

    await fireEvent.press(screen.getByTestId('drawer-agents'));
    expect(log).toEqual(['push /agent']);
    expect(screen.queryByTestId('drawer-panel')).toBeNull();
    expect(screen.getByText('Garden plan')).toBeTruthy();
  });

  it('back closes it without navigating', async () => {
    await render(<SessionsScreen />);
    await screen.findByText('Garden plan');
    await fireEvent.press(screen.getByTestId('header-menu'));
    await fireEvent(screen.getByTestId('drawer-modal'), 'requestClose');
    await waitFor(() => expect(screen.queryByTestId('drawer-panel')).toBeNull());
    expect(log).toEqual([]);
  });
});

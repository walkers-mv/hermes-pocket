/**
 * W3b-A Agent screen states: patches red, partial errors (a failed part shows
 * Unavailable, the rest renders), Telegram status only, devices revoke behind a
 * confirm and never for this phone, older bridge.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import { ApiError } from '@/lib/api';
import AgentScreen from '../../app/agent';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({ router: { push: (...a: unknown[]) => mockPush(...a) } }));
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
let mockApp: { client: unknown; conn: string; reportError: jest.Mock };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const STATUS = {
  bridge: { version: '1.8.0', commit: 'abcdef1234', started_at: 1_700_000_000, undeployed: false, chat_path: 'runs' },
  gateway: { state: 'running', version: '0.19.0', active_agents: 0, busy: false, platforms: { telegram: { state: 'connected' } } },
  patches: [
    { name: 'cancel-on-disconnect', applied: true, detail: null },
    { name: 'rewind', applied: true, detail: null },
  ],
  model: { default: 'deepseek-v4.1-flash', fallbacks: ['deepseek-v4-pro'], routes: {} },
  jobs: { total: 3, paused: 1 },
  devices: [
    { id: 'me', name: 'My Pixel', last_seen: 1_700_000_000, this_device: true },
    { id: 'old', name: 'Old phone', last_seen: 1_600_000_000, this_device: false },
  ],
};

function client(status: unknown, onDelete: (p: string) => Promise<unknown> = async () => null) {
  const request = jest.fn(async (path: string, init?: { method?: string }) => {
    if (init?.method === 'DELETE') return onDelete(path);
    if (path === '/agent/status') {
      if (status instanceof Error) throw status;
      return status;
    }
    throw new Error(`unexpected ${path}`);
  });
  return { request, baseUrl: 'https://box' };
}

beforeEach(() => {
  mockPush.mockClear();
  jest.restoreAllMocks();
});

it('all good: patches ok, Telegram, model and fallbacks, jobs; no revoke on this phone', async () => {
  mockApp = { conn: 'ok', reportError: jest.fn(), client: client(STATUS) };
  await render(<AgentScreen />);
  expect(await screen.findByText('All 2 patches applied.')).toBeTruthy();
  expect(screen.getByText('connected')).toBeTruthy();
  expect(screen.getByText('deepseek-v4.1-flash')).toBeTruthy();
  expect(screen.getByText('deepseek-v4-pro')).toBeTruthy();
  expect(screen.getByText('3 total, 1 paused')).toBeTruthy();
  expect(screen.getByText('My Pixel (this phone)')).toBeTruthy();
  expect(screen.queryByTestId('revoke-me')).toBeNull();
  expect(screen.getByTestId('revoke-old')).toBeTruthy();
  expect(screen.queryByTestId('partial-errors')).toBeNull();
  // D11: no Telegram switch anywhere
  expect(screen.queryByRole('switch')).toBeNull();
});

it('a patch not applied turns the banner red with the re-apply hint', async () => {
  const s = { ...STATUS, patches: [STATUS.patches[0], { name: 'rewind', applied: false, detail: 'hunk failed' }] };
  mockApp = { conn: 'ok', reportError: jest.fn(), client: client(s) };
  await render(<AgentScreen />);
  const banner = await screen.findByTestId('patch-banner');
  expect(banner.props.style).toEqual(expect.arrayContaining([expect.objectContaining({ backgroundColor: '#C92A2A' })]));
  expect(screen.getByText(/1 of 2 patches not applied\. Re-apply after a hermes update\./)).toBeTruthy();
  expect(screen.getByText('Not applied: rewind')).toBeTruthy();
  expect(screen.getByText('NOT applied')).toBeTruthy();
  expect(screen.getByText('hunk failed')).toBeTruthy();
});

it('partial errors: failed parts say Unavailable, the rest still renders', async () => {
  const s = { ...STATUS, gateway: null, patches: null, errors: { gateway: 'upstream 502', patches: 'timed out' } };
  mockApp = { conn: 'ok', reportError: jest.fn(), client: client(s) };
  await render(<AgentScreen />);
  expect(await screen.findByTestId('partial-errors')).toBeTruthy();
  expect(screen.getByText(/Some parts couldn’t be read: gateway, patches\./)).toBeTruthy();
  expect(screen.getByText('Unavailable: upstream 502')).toBeTruthy();
  expect(screen.getByText('Couldn’t check the Hermes patches.')).toBeTruthy();
  expect(screen.getByText('deepseek-v4.1-flash')).toBeTruthy();
  expect(screen.getByText('Old phone')).toBeTruthy();
});

it('Telegram error shows as status text', async () => {
  const s = { ...STATUS, gateway: { ...STATUS.gateway, platforms: { telegram: { state: 'fatal', error: 'token rejected' } } } };
  mockApp = { conn: 'ok', reportError: jest.fn(), client: client(s) };
  await render(<AgentScreen />);
  expect(await screen.findByText('fatal: token rejected')).toBeTruthy();
});

it('revoke asks first, then DELETEs and drops the row', async () => {
  const onDelete = jest.fn(async () => null);
  mockApp = { conn: 'ok', reportError: jest.fn(), client: client(STATUS, onDelete) };
  const alert = jest.spyOn(Alert, 'alert');
  await render(<AgentScreen />);
  await fireEvent.press(await screen.findByTestId('revoke-old'));
  expect(onDelete).not.toHaveBeenCalled();
  const buttons = alert.mock.calls[0][2]!;
  expect(alert.mock.calls[0][0]).toBe('Revoke device?');
  await act(async () => {
    await buttons.find((b) => b.text === 'Revoke')!.onPress!();
  });
  expect(onDelete).toHaveBeenCalledWith('/devices/old');
  await waitFor(() => expect(screen.queryByText('Old phone')).toBeNull());
});

it('revoke cancelled: nothing sent', async () => {
  const onDelete = jest.fn(async () => null);
  mockApp = { conn: 'ok', reportError: jest.fn(), client: client(STATUS, onDelete) };
  const alert = jest.spyOn(Alert, 'alert');
  await render(<AgentScreen />);
  await fireEvent.press(await screen.findByTestId('revoke-old'));
  expect(alert.mock.calls[0][2]!.find((b) => b.text === 'Cancel')!.style).toBe('cancel');
  expect(onDelete).not.toHaveBeenCalled();
  expect(screen.getByText('Old phone')).toBeTruthy();
});

it('older bridge without the route: explains, keeps the read-only links', async () => {
  mockApp = { conn: 'ok', reportError: jest.fn(), client: client(new ApiError('Not Found', 404, 'not_found')) };
  await render(<AgentScreen />);
  expect(await screen.findByText(/doesn’t have the Agent status yet/)).toBeTruthy();
  expect(mockApp.reportError).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByText('About you'));
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/agent/doc', params: { which: 'user' } });
});


describe('HARDEN R1: rules status', () => {
  const rules = (enforced: boolean | null, state: string, reason: string) => ({ enforced, state, reason, deny_rules: 2 });

  it('enforced: false → red banner + a red "NOT enforced" row with the reason', async () => {
    const reason = '2 Block rule(s) in config.yaml, but Hermes has no approval_rules.deny';
    mockApp = { conn: 'ok', reportError: jest.fn(), client: client({ ...STATUS, rules: rules(false, 'not_enforced', reason), alerts: [{ id: 'rules_not_enforced', level: 'red' }] }) };
    await render(<AgentScreen />);
    const banner = await screen.findByTestId('rules-banner');
    expect(banner).toHaveTextContent(/Block rules NOT enforced/);
    expect(banner).toHaveTextContent(/approval_rules\.deny/);
    expect(screen.getAllByText('Block rules NOT enforced').length).toBe(2); // banner title + row value
  });

  it('enforced → a plain row, no banner', async () => {
    mockApp = { conn: 'ok', reportError: jest.fn(), client: client({ ...STATUS, rules: rules(true, 'enforced', 'Hermes enforces 2 Block rule(s)') }) };
    await render(<AgentScreen />);
    expect(await screen.findByText('Block rules enforced')).toBeTruthy();
    expect(screen.queryByTestId('rules-banner')).toBeNull();
  });

  it('an older bridge without `rules`: no row, no banner', async () => {
    mockApp = { conn: 'ok', reportError: jest.fn(), client: client(STATUS) };
    await render(<AgentScreen />);
    await screen.findByText('All 2 patches applied.');
    expect(screen.queryByText('Approval rules')).toBeNull();
    expect(screen.queryByTestId('rules-banner')).toBeNull();
  });
});

/**
 * 401 hardening, through the real AppProvider: reportError(401) must not sign
 * out unless GET /health rejects the same token twice, a few seconds apart.
 */
import { act, render, waitFor } from '@testing-library/react-native';
import { useEffect } from 'react';
import { ApiError } from '../api';
import { AppProvider, useApp } from '../AppContext';
import { SIGNED_OUT_NOTICE } from '../authConfirm';
import { REVOKED_NOTICE } from '../signOutNotice';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: { addEventListener: (cb: (s: { isConnected: boolean }) => void) => (cb({ isConnected: true }), () => {}) },
}));
const mockOrder: string[] = [];
const mockClear = jest.fn(async () => {
  mockOrder.push('clear');
});
const mockSaveUrl = jest.fn(async (u: string) => {
  mockOrder.push(`save ${u}`);
});
const mockSaveUnrevoked = jest.fn(async (_d: unknown) => {});
jest.mock('../auth', () => ({
  loadCredentials: async () => ({ baseUrl: 'https://box', token: 'tok-A', user: 'alice', deviceId: '1', deviceName: 'pixel', pairedAt: 1 }),
  clearCredentials: () => mockClear(),
  saveCredentials: async () => {},
  saveBridgeUrl: (u: string) => mockSaveUrl(u),
  saveUnrevokedDevice: (d: unknown) => mockSaveUnrevoked(d),
  loadUnrevokedDevice: async () => null,
}));
jest.mock('../cache', () => ({
  cache: { unseal: jest.fn(), clear: jest.fn() },
  sqliteOutboxStore: { load: () => [], save: () => {} },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fetchMock: jest.Mock = require('expo/fetch').fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let ctx: ReturnType<typeof useApp> | null = null;
const setCtx = (c: ReturnType<typeof useApp>) => {
  ctx = c;
};
function Probe() {
  const c = useApp();
  useEffect(() => setCtx(c));
  return null;
}

/**
 * /health answers 200 until arm() is called (the provider polls on start, maybe
 * more than once); then the scripted statuses, then 200 again.
 */
function healthScript(after: number[]) {
  const queue: number[] = [];
  const seen: { status: number; auth: string | undefined }[] = [];
  fetchMock.mockImplementation(async (url: string, init: any) => {
    if (!url.endsWith('/health')) return json({}, 404);
    if (!armed.on) return json({ status: 'ok', upstream: { reachable: true } });
    const status = queue.length ? queue.shift()! : 200;
    seen.push({ status, auth: init.headers.Authorization });
    return status === 200 ? json({ status: 'ok', upstream: { reachable: true } }) : json({ detail: 'Invalid device token' }, status);
  });
  armed.arm = () => {
    armed.on = true;
    queue.push(...after);
  };
  return seen;
}
const armed = { on: false, arm: () => {} };

async function mount() {
  await render(
    <AppProvider>
      <Probe />
    </AppProvider>,
  );
  await waitFor(() => expect(ctx?.creds?.token).toBe('tok-A'));
  await waitFor(() => expect(ctx?.conn).toBe('ok'));
  armed.arm();
}

const unauthorized = () => new ApiError('Invalid device token', 401, 'unauthorized');

describe('reportError on 401', () => {
  beforeEach(() => {
    ctx = null;
    armed.on = false;
    mockClear.mockClear();
    fetchMock.mockReset();
  });

  it('single 401 (health still accepts the token) → stays paired', async () => {
    const seen = healthScript([200]);
    await mount();
    await act(async () => ctx!.reportError(unauthorized()));
    await waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(ctx!.creds?.token).toBe('tok-A');
    expect(ctx!.authNotice).toBeNull();
    expect(mockClear).not.toHaveBeenCalled();
  });

  it('a 401 followed by one 401 and then a 200 → stays paired', async () => {
    const seen = healthScript([401, 200]);
    await mount();
    await act(async () => ctx!.reportError(unauthorized()));
    await waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(2), { timeout: 6000 });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(ctx!.creds).not.toBeNull();
    expect(mockClear).not.toHaveBeenCalled();
  }, 10_000);

  it('confirmed (health 401 twice, seconds apart, same token) → signs out and says why', async () => {
    const seen = healthScript([401, 401]);
    await mount();
    const t0 = Date.now();
    await act(async () => ctx!.reportError(unauthorized()));
    await waitFor(() => expect(ctx!.creds).toBeNull(), { timeout: 6000 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2500);
    expect(ctx!.authNotice).toBe(SIGNED_OUT_NOTICE);
    expect(mockClear).toHaveBeenCalledTimes(1);
    expect(seen.slice(0, 2)).toEqual([
      { status: 401, auth: 'Bearer tok-A' },
      { status: 401, auth: 'Bearer tok-A' },
    ]);
  }, 10_000);

  it('a burst of 401s runs one confirmation', async () => {
    const seen = healthScript([401, 401]);
    await mount();
    await act(async () => {
      for (let i = 0; i < 5; i++) ctx!.reportError(unauthorized());
    });
    await waitFor(() => expect(ctx!.creds).toBeNull(), { timeout: 6000 });
    expect(seen).toHaveLength(2); // exactly two confirmation probes for five 401s
    expect(mockClear).toHaveBeenCalledTimes(1);
  }, 10_000);
});

/** Every non-health request the provider makes, in order. */
function recordRequests(devicesMe: number | 'network') {
  const seen: { url: string; method: string; auth: string | undefined }[] = [];
  fetchMock.mockImplementation(async (url: string, init: any) => {
    if (url.endsWith('/health')) return json({ status: 'ok', upstream: { reachable: true } });
    seen.push({ url, method: init.method, auth: init.headers.Authorization });
    if (url.endsWith('/devices/me')) {
      mockOrder.push(`revoke ${url}`);
      if (devicesMe === 'network') throw new TypeError('Network request failed');
      return devicesMe === 204 ? new Response(null, { status: 204 }) : json(devicesMe < 300 ? { revoked: true } : { error: { code: 'not_found', message: 'Not Found' } }, devicesMe);
    }
    return json({}, 404);
  });
  return seen;
}

describe('unpair revokes the token on the bridge (APP-06)', () => {
  beforeEach(() => {
    ctx = null;
    mockOrder.length = 0;
    mockClear.mockClear();
    mockSaveUrl.mockClear();
    fetchMock.mockReset();
  });

  it.each([200, 204, 404, 'network'] as const)('DELETE /devices/me with the bearer, then local clear (bridge answers %s)', async (outcome) => {
    const seen = recordRequests(outcome);
    await render(
      <AppProvider>
        <Probe />
      </AppProvider>,
    );
    await waitFor(() => expect(ctx?.creds?.token).toBe('tok-A'));
    await act(async () => ctx!.signOut());
    expect(ctx!.creds).toBeNull();
    expect(seen).toEqual([{ url: 'https://box/devices/me', method: 'DELETE', auth: 'Bearer tok-A' }]);
    expect(mockOrder).toEqual(['revoke https://box/devices/me', 'clear']);
  });

  // R8: the outcome is shown, and a token that may still work is named (id + name, never the token).
  it.each([
    [200, 'revoked'],
    [401, 'revoked'],
    [404, 'unsupported'],
    [500, 'failed'],
    ['network', 'failed'],
  ] as const)('bridge answers %s → the pair screen says %s', async (answer, outcome) => {
    recordRequests(answer);
    mockSaveUnrevoked.mockClear();
    await render(
      <AppProvider>
        <Probe />
      </AppProvider>,
    );
    await waitFor(() => expect(ctx?.creds?.token).toBe('tok-A'));
    await act(async () => ctx!.signOut());
    const notice = ctx!.authNotice!;
    expect(notice).not.toContain('tok-A');
    expect(mockSaveUnrevoked).toHaveBeenCalledTimes(1);
    if (outcome === 'revoked') {
      expect(notice).toBe(REVOKED_NOTICE);
      expect(mockSaveUnrevoked).toHaveBeenCalledWith(null);
    } else {
      expect(notice).toMatch(/^Signed out on this phone, but /);
      expect(notice).toContain('device 1 (“pixel”) on box');
      expect(notice).toContain('hermes-mobile devices revoke 1');
      expect(notice).toContain(outcome === 'unsupported' ? 'too old' : 'could not be reached');
      expect(mockSaveUnrevoked).toHaveBeenCalledWith({ outcome, deviceId: '1', deviceName: 'pixel', host: 'box' });
    }
  });
});

describe('changing the bridge address re-pairs (APP-04)', () => {
  beforeEach(() => {
    ctx = null;
    mockOrder.length = 0;
    mockClear.mockClear();
    mockSaveUrl.mockClear();
    fetchMock.mockReset();
  });

  it('never sends the token to the new host; revokes on the old one, clears, then stores the new address', async () => {
    const seen = recordRequests(200);
    const hosts: string[] = [];
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init: any) => {
      hosts.push(`${new URL(url).host} ${init.headers.Authorization ?? '-'}`);
      return inner(url, init);
    });
    await render(
      <AppProvider>
        <Probe />
      </AppProvider>,
    );
    await waitFor(() => expect(ctx?.creds?.token).toBe('tok-A'));
    await act(async () => ctx!.changeBridge('https://elsewhere.example'));
    expect(ctx!.creds).toBeNull();
    expect(ctx!.pairUrl).toBe('https://elsewhere.example');
    expect(hosts.some((h) => h.startsWith('elsewhere.example'))).toBe(false);
    expect(seen).toEqual([{ url: 'https://box/devices/me', method: 'DELETE', auth: 'Bearer tok-A' }]);
    // The new address is stored only after the token is gone, so a kill in between can't pair them.
    expect(mockOrder).toEqual(['revoke https://box/devices/me', 'clear', 'save https://elsewhere.example']);
  });
});

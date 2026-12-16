/**
 * RD lane `launcher`: tests for `lib/launch.ts`
 * - `sendFromHome` (C4 send)
 * - `startScreen` preference persistence + default `'chats'`
 * - `isDeepLinkUrl`
 * - `useStartScreenRedirect` (once per process, never on deep link / share / notification / pref off)
 */
import { act, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';
import {
  DEFAULT_START_SCREEN,
  getStartScreen,
  isDeepLinkUrl,
  parseStartScreen,
  resetLaunchStateForTests,
  sendFromHome,
  setStartScreen,
  useStartScreen,
  useStartScreenRedirect,
  type StartScreenRedirectOpts,
} from '../launch';

const mockKvStore = new Map<string, string>();
jest.mock('expo-sqlite', () => ({
  openDatabaseSync: jest.fn(() => ({
    execSync: jest.fn(),
    getFirstSync: jest.fn((_sql: string, params: string[]) => {
      const v = mockKvStore.get(params[0]);
      return v !== undefined ? { v } : null;
    }),
    runSync: jest.fn((_sql: string, params: string[]) => {
      mockKvStore.set(params[0], params[1]);
    }),
  })),
}));

const mockReplace = jest.fn();
const mockPush = jest.fn();
let mockPathname = '/';
let mockNavKey: string | undefined = 'root-nav-1';
jest.mock('expo-router', () => ({
  router: {
    replace: (...a: unknown[]) => mockReplace(...a),
    push: (...a: unknown[]) => mockPush(...a),
  },
  usePathname: () => mockPathname,
  useRootNavigationState: () => (mockNavKey ? { key: mockNavKey } : undefined),
}));

let mockHasShareIntent = false;
jest.mock('expo-share-intent', () => ({
  useShareIntent: () => ({ hasShareIntent: mockHasShareIntent }),
}));

let mockInitialUrl: string | null = null;
jest.mock('expo-linking', () => ({
  getInitialURL: jest.fn(async () => mockInitialUrl),
}));

let mockApp = { ready: true, creds: { baseUrl: 'https://box.tail1234.ts.net', token: 'tok' } as unknown | null };
jest.mock('../AppContext', () => ({
  useApp: () => mockApp,
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockKvStore.clear();
  resetLaunchStateForTests();
  mockPathname = '/';
  mockNavKey = 'root-nav-1';
  mockHasShareIntent = false;
  mockInitialUrl = null;
  mockApp = { ready: true, creds: { baseUrl: 'https://box.tail1234.ts.net', token: 'tok' } };
});

describe('sendFromHome (C4)', () => {
  it('creates a session and pushes /session/[id] with draft and send=1', async () => {
    const createSession = jest.fn(async () => ({
      id: 'sess_42',
      title: null,
      preview: null,
      source: null,
      messageCount: 0,
      startedAt: null,
      lastActive: null,
    }));
    const nav = { push: jest.fn() };
    const session = await sendFromHome('  Check the cameras  ', { client: { createSession }, router: nav });
    expect(session?.id).toBe('sess_42');
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(nav.push).toHaveBeenCalledWith({
      pathname: '/session/[id]',
      params: { id: 'sess_42', title: '', draft: 'Check the cameras', send: '1' },
    });
  });

  it('forwards optional toolsets as CSV', async () => {
    const createSession = jest.fn(async () => ({
      id: 'sess_43',
      title: 'T',
      preview: null,
      source: null,
      messageCount: 0,
      startedAt: null,
      lastActive: null,
    }));
    const nav = { push: jest.fn() };
    await sendFromHome('Hello', { client: { createSession }, router: nav, toolsets: ['web', 'home'] });
    expect(nav.push).toHaveBeenCalledWith({
      pathname: '/session/[id]',
      params: { id: 'sess_43', title: 'T', draft: 'Hello', send: '1', toolsets: 'web,home' },
    });
  });

  it('ignores blank text without creating a session', async () => {
    const createSession = jest.fn();
    const nav = { push: jest.fn() };
    expect(await sendFromHome('   \n\t  ', { client: { createSession }, router: nav })).toBeNull();
    expect(createSession).not.toHaveBeenCalled();
    expect(nav.push).not.toHaveBeenCalled();
  });
});

describe('startScreen preference', () => {
  it('defaults to chats and parses unknown values safely', () => {
    expect(DEFAULT_START_SCREEN).toBe('chats');
    expect(getStartScreen()).toBe('chats');
    expect(parseStartScreen('launcher')).toBe('launcher');
    expect(parseStartScreen('chats')).toBe('chats');
    expect(parseStartScreen('other')).toBe('chats');
    expect(parseStartScreen(null)).toBe('chats');
  });

  it('persists to sqlite and notifies useStartScreen subscribers', async () => {
    let current = '';
    function Reader() {
      const [pref] = useStartScreen();
      current = pref;
      return React.createElement(Text, null, pref);
    }
    await render(React.createElement(Reader));
    expect(current).toBe('chats');

    await act(async () => {
      setStartScreen('launcher');
    });
    expect(current).toBe('launcher');
    expect(mockKvStore.get('start-screen:v1')).toBe('launcher');

    // Simulate a fresh cold start reading back from SQLite:
    resetLaunchStateForTests();
    expect(getStartScreen()).toBe('launcher');
  });
});

describe('isDeepLinkUrl', () => {
  it('recognizes deep links, shortcuts, and notification URLs', () => {
    expect(isDeepLinkUrl('hermes://session/abc')).toBe(true);
    expect(isDeepLinkUrl('hermes://inbox/evt_1')).toBe(true);
    expect(isDeepLinkUrl('hermes://shortcut/voice')).toBe(true);
    expect(isDeepLinkUrl('hermes://shortcut/launcher')).toBe(true);
    expect(isDeepLinkUrl('hermes://kanban/task_1')).toBe(true);
    expect(isDeepLinkUrl('hermes://wiki/note_1')).toBe(true);
    expect(isDeepLinkUrl('exp://100.64.0.9:8081/--/session/abc')).toBe(true);
  });

  it('returns false for empty or bare launch URLs', () => {
    expect(isDeepLinkUrl(null)).toBe(false);
    expect(isDeepLinkUrl(undefined)).toBe(false);
    expect(isDeepLinkUrl('')).toBe(false);
    expect(isDeepLinkUrl('hermes://')).toBe(false);
    expect(isDeepLinkUrl('hermes:///')).toBe(false);
    expect(isDeepLinkUrl('exp://100.64.0.9:8081')).toBe(false);
    expect(isDeepLinkUrl('exp://100.64.0.9:8081/--/')).toBe(false);
  });
});

describe('useStartScreenRedirect', () => {
  function Harness({ opts }: { opts?: StartScreenRedirectOpts }) {
    useStartScreenRedirect(opts);
    return null;
  }

  it('does nothing when startScreen is chats (default)', async () => {
    await render(React.createElement(Harness));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('replaces / with /launcher once on a plain cold start when pref is launcher', async () => {
    setStartScreen('launcher');
    const { unmount } = await render(React.createElement(Harness));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledTimes(1));
    expect(mockReplace).toHaveBeenCalledWith('/launcher');

    // Remounting in the same process must NOT redirect a second time.
    await unmount();
    await render(React.createElement(Harness));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(mockReplace).toHaveBeenCalledTimes(1);
  });

  it.each([
    'hermes://session/abc',
    'hermes://inbox/evt_1',
    'hermes://kanban/t_1',
    'hermes://wiki/p_1',
    'hermes://shortcut/new',
    'hermes://shortcut/voice',
  ])('never redirects when cold-started by deep link %s', async (url) => {
    setStartScreen('launcher');
    mockInitialUrl = url;
    await render(React.createElement(Harness));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('never redirects when initial pathname is not /', async () => {
    setStartScreen('launcher');
    mockPathname = '/session/abc';
    await render(React.createElement(Harness));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('never redirects when a share intent is active', async () => {
    setStartScreen('launcher');
    mockHasShareIntent = true;
    await render(React.createElement(Harness));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('never redirects when unpaired', async () => {
    setStartScreen('launcher');
    mockApp = { ready: true, creds: null };
    await render(React.createElement(Harness));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('waits until ready and navReady before redirecting', async () => {
    setStartScreen('launcher');
    mockApp = { ready: false, creds: null };
    mockNavKey = undefined;
    const { rerender } = await render(React.createElement(Harness));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(mockReplace).not.toHaveBeenCalled();

    mockApp = { ready: true, creds: { baseUrl: 'https://box.tail1234.ts.net', token: 'tok' } };
    mockNavKey = 'root-nav-1';
    await rerender(React.createElement(Harness));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/launcher'));
  });
});

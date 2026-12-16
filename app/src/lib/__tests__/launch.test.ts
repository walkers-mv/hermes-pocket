/**
 * RD lane `launcher`: tests for `lib/launch.ts`
 * - `sendFromHome` (C4 send)
 * - `startScreen` preference persistence + default `'chats'`
 * - `isDeepLinkUrl` (including Expo dev-client URLs)
 * - `useStartScreenRedirect` (once per process, `pending` while resolving URL, never on deep link /
 *   notification / share intent, AND never consumes the native share singleton before ShareIntentHandler mounts)
 */
import { act, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';
import { ShareIntentHandler } from '@/components/ShareIntentHandler';
import { takeShare } from '../share';
import {
  DEFAULT_START_SCREEN,
  getStartScreen,
  hasPendingShareIntent,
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

/**
 * Simulates the real Android `ExpoShareIntentModule` singleton:
 * - `hasShareIntent('')` is a read-only peek of `isPending` (does NOT consume `intent`).
 * - `getShareIntent('')` emits `onChange` once, clears `isPending`, and nulls `intent`
 *   (so a second consumer would lose the share if anyone called `useShareIntent()` early).
 */
type ShareListener = (e: { value: { text: string; webUrl: null; files: null } }) => void;
const mockShareNative: {
  isPending: boolean;
  intentText: string | null;
  listeners: Set<ShareListener>;
  getShareIntentCalls: number;
  hasShareIntent: jest.Mock<boolean, []>;
  getShareIntent: jest.Mock<void, []>;
  clearShareIntent: jest.Mock<void, []>;
} = {
  isPending: false,
  intentText: null,
  listeners: new Set<ShareListener>(),
  getShareIntentCalls: 0,
  hasShareIntent: jest.fn((): boolean => mockShareNative.isPending),
  getShareIntent: jest.fn((): void => {
    mockShareNative.getShareIntentCalls++;
    mockShareNative.isPending = false;
    if (mockShareNative.intentText !== null) {
      const text = mockShareNative.intentText;
      mockShareNative.intentText = null;
      for (const fn of [...mockShareNative.listeners]) {
        fn({ value: { text, webUrl: null, files: null } });
      }
    }
  }),
  clearShareIntent: jest.fn((): void => {
    mockShareNative.intentText = null;
  }),
};

jest.mock('expo-share-intent', () => ({
  ShareIntentModule: {
    hasShareIntent: () => mockShareNative.hasShareIntent(),
    getShareIntent: () => mockShareNative.getShareIntent(),
    clearShareIntent: () => mockShareNative.clearShareIntent(),
  },
  useShareIntent: () => {
    const { useEffect, useState } = jest.requireActual('react') as typeof import('react');
    const [text, setText] = useState<string | null>(null);
    useEffect(() => {
      const onChange: ShareListener = (e) => setText(e.value.text);
      mockShareNative.listeners.add(onChange);
      mockShareNative.getShareIntent();
      return () => {
        mockShareNative.listeners.delete(onChange);
      };
    }, []);
    return {
      hasShareIntent: text !== null,
      shareIntent: text !== null ? { text, webUrl: null, files: null } : { text: null, webUrl: null, files: null },
      resetShareIntent: () => {
        mockShareNative.clearShareIntent();
        setText(null);
      },
    };
  },
}));

let mockInitialUrl: string | null = null;
let mockGetInitialUrlImpl: () => Promise<string | null> = async () => mockInitialUrl;
jest.mock('expo-linking', () => ({
  getInitialURL: jest.fn(() => mockGetInitialUrlImpl()),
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
  mockShareNative.isPending = false;
  mockShareNative.intentText = null;
  mockShareNative.listeners.clear();
  mockShareNative.getShareIntentCalls = 0;
  mockInitialUrl = null;
  mockGetInitialUrlImpl = async () => mockInitialUrl;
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
      params: { id: 'sess_42', title: '', draft: 'Check the cameras', send: '1', handoff: expect.stringMatching(/^h_[a-z0-9_]{8,}$/) },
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
      params: { id: 'sess_43', title: 'T', draft: 'Hello', send: '1', toolsets: 'web,home', handoff: expect.any(String) },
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

  it('returns false for empty, bare, or Expo dev-client bootstrap URLs', () => {
    expect(isDeepLinkUrl(null)).toBe(false);
    expect(isDeepLinkUrl(undefined)).toBe(false);
    expect(isDeepLinkUrl('')).toBe(false);
    expect(isDeepLinkUrl('hermes://')).toBe(false);
    expect(isDeepLinkUrl('hermes:///')).toBe(false);
    expect(isDeepLinkUrl('exp://100.64.0.9:8081')).toBe(false);
    expect(isDeepLinkUrl('exp://100.64.0.9:8081/--/')).toBe(false);
    expect(isDeepLinkUrl('exp+hermes-pocket://expo-development-client/?url=http%3A%2F%2F100.64.0.9%3A8081')).toBe(false);
  });
});

describe('useStartScreenRedirect', () => {
  let lastPending = false;
  function Harness({ opts }: { opts?: StartScreenRedirectOpts }) {
    const { pending } = useStartScreenRedirect(opts);
    lastPending = pending;
    return null;
  }

  it('does nothing and is immediately non-pending when startScreen is chats (default)', async () => {
    await render(React.createElement(Harness));
    expect(lastPending).toBe(false);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('reports pending while getInitialURL resolves, then replaces / with /launcher once', async () => {
    setStartScreen('launcher');
    let resolveUrl!: (u: string | null) => void;
    mockGetInitialUrlImpl = () => new Promise<string | null>((r) => (resolveUrl = r));

    const { unmount } = await render(React.createElement(Harness));
    expect(lastPending).toBe(true);
    expect(mockReplace).not.toHaveBeenCalled();

    await act(async () => {
      resolveUrl(null);
    });
    await waitFor(() => expect(lastPending).toBe(false));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledTimes(1));
    expect(mockReplace).toHaveBeenCalledWith('/launcher');

    // Remounting in the same process must NOT redirect a second time.
    await unmount();
    await render(React.createElement(Harness));
    expect(lastPending).toBe(false);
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

  it('never redirects and never consumes the native share before ShareIntentHandler mounts', async () => {
    setStartScreen('launcher');
    mockShareNative.isPending = true;
    mockShareNative.intentText = 'Shared article text';
    expect(hasPendingShareIntent()).toBe(true);

    // Mirrors RootStack: useStartScreenRedirect runs BEFORE `if (!ready)`,
    // while ShareIntentHandler only mounts AFTER `ready` becomes true.
    function RootLike() {
      const { pending } = useStartScreenRedirect();
      lastPending = pending;
      if (!mockApp.ready || pending) return null;
      return React.createElement(ShareIntentHandler, { paired: mockApp.creds !== null });
    }

    mockApp = { ready: false, creds: null };
    mockNavKey = undefined;
    const { rerender } = await render(React.createElement(RootLike));

    // Must NOT have called getShareIntent before ShareIntentHandler exists!
    expect(mockShareNative.getShareIntentCalls).toBe(0);
    expect(mockShareNative.intentText).toBe('Shared article text');
    expect(mockReplace).not.toHaveBeenCalled();

    // Now credentials load and ShareIntentHandler mounts:
    mockApp = { ready: true, creds: { baseUrl: 'https://box.tail1234.ts.net', token: 'tok' } };
    mockNavKey = 'root-nav-1';
    await rerender(React.createElement(RootLike));

    // ShareIntentHandler receives the untouched share and pushes /share; redirect never fires.
    await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
    const pushArg = mockPush.mock.calls[0][0] as { pathname: string; params: { key: string } };
    expect(pushArg.pathname).toBe('/share');
    expect(takeShare(pushArg.params.key)?.text).toBe('Shared article text');
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('never redirects when explicit hasShareIntent option is true', async () => {
    setStartScreen('launcher');
    await render(React.createElement(Harness, { opts: { hasShareIntent: true } }));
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

  it('resolves getInitialURL while ready=false, then redirects once ready and navReady', async () => {
    setStartScreen('launcher');
    mockApp = { ready: false, creds: null };
    mockNavKey = undefined;
    const { rerender } = await render(React.createElement(Harness));
    await waitFor(() => expect(lastPending).toBe(false));
    expect(mockReplace).not.toHaveBeenCalled();

    mockApp = { ready: true, creds: { baseUrl: 'https://box.tail1234.ts.net', token: 'tok' } };
    mockNavKey = 'root-nav-1';
    await rerender(React.createElement(Harness));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/launcher'));
  });
});

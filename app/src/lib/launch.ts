/**
 * RD lane `launcher`:
 * - `sendFromHome(text, opts)`: C4 home send (createSession → push `/session/[id]` with `{draft, send:'1'}`).
 * - `startScreen` preference (`'chats' | 'launcher'`, default `'chats'`), stored locally in SQLite
 *   (`hermes-prefs.db`, separate from `hermes-cache.db` so unpairing preserves phone preferences).
 * - `useStartScreenRedirect()`: once per process on a cold start to `/`, with no deep link,
 *   notification link or share intent, replaces `/` with `/launcher` when `startScreen === 'launcher'`.
 *   Never mounts `useShareIntent()` (which consumes and clears the native share singleton); instead
 *   peeks read-only via `ShareIntentModule.hasShareIntent('')` so `ShareIntentHandler` still receives
 *   the cold-start share intact.
 *
 * Never logs message text or prompts.
 */
import { newHandoffId } from './handoff';
import * as Linking from 'expo-linking';
import { router as expoRouter, usePathname, useRootNavigationState } from 'expo-router';
import { ShareIntentModule } from 'expo-share-intent';
import * as SQLite from 'expo-sqlite';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { BridgeClient } from './api';
import { useApp } from './AppContext';
import type { Session } from './protocol';

export type StartScreen = 'chats' | 'launcher';

export const DEFAULT_START_SCREEN: StartScreen = 'chats';
const PREF_KEY = 'start-screen:v1';

// ------------------------------------------------------------------ C4 send

type PushRouter = {
  push(href: { pathname: '/session/[id]'; params: Record<string, string> }): void;
};

export type SendFromHomeOpts = {
  client: Pick<BridgeClient, 'createSession'>;
  router?: PushRouter;
  /** Optional narrowed toolsets for the first turn (C4 `toolsets` CSV param). */
  toolsets?: readonly string[];
};

/**
 * C4: create a new session on the bridge and push `/session/[id]` with `{draft, send:'1'}`.
 * Returns the created session, or null if `text` is blank (nothing created).
 */
export async function sendFromHome(text: string, opts: SendFromHomeOpts): Promise<Session | null> {
  const draft = text.trim();
  if (!draft) return null;
  const session = await opts.client.createSession();
  const params: Record<string, string> = {
    id: session.id,
    title: session.title ?? '',
    draft,
    send: '1',
    // F6: an opaque id the chat dedupes this handoff by (never the text).
    handoff: newHandoffId(),
  };
  if (opts.toolsets && opts.toolsets.length > 0) {
    params.toolsets = opts.toolsets.join(',');
  }
  const nav = opts.router ?? expoRouter;
  nav.push({ pathname: '/session/[id]', params });
  return session;
}

// ------------------------------------------------------ startScreen preference

export function parseStartScreen(raw: unknown): StartScreen {
  return raw === 'launcher' ? 'launcher' : 'chats';
}

let db: SQLite.SQLiteDatabase | null = null;
function conn(): SQLite.SQLiteDatabase {
  if (!db) {
    db = SQLite.openDatabaseSync('hermes-prefs.db');
    db.execSync('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL);');
  }
  return db;
}

let cached: StartScreen | null = null;
const listeners = new Set<() => void>();

function loadStartScreen(): StartScreen {
  try {
    const row = conn().getFirstSync<{ v: string }>('SELECT v FROM kv WHERE k = ?', [PREF_KEY]);
    return row ? parseStartScreen(row.v) : DEFAULT_START_SCREEN;
  } catch {
    return DEFAULT_START_SCREEN;
  }
}

function saveStartScreen(value: StartScreen): void {
  try {
    conn().runSync('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', [PREF_KEY, value]);
  } catch {
    // best-effort
  }
}

export function getStartScreen(): StartScreen {
  if (cached === null) cached = loadStartScreen();
  return cached;
}

export function setStartScreen(next: StartScreen): void {
  const value = parseStartScreen(next);
  if (cached === value) {
    saveStartScreen(value);
    return;
  }
  cached = value;
  saveStartScreen(value);
  for (const fn of listeners) fn();
}

export function subscribeStartScreen(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useStartScreen(): [StartScreen, (next: StartScreen) => void] {
  const value = useSyncExternalStore(subscribeStartScreen, getStartScreen, () => DEFAULT_START_SCREEN);
  const update = useCallback((next: StartScreen) => setStartScreen(next), []);
  return [value, update];
}

// ------------------------------------------------------- cold-start redirect

/**
 * True if an initial URL carries a deep link, shortcut, or notification target.
 * Plain app launches return null/empty (or in dev, a bare `exp://host:port` or
 * `exp+<scheme>://expo-development-client...` launcher URL).
 */
export function isDeepLinkUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^hermes:\/\//i.test(trimmed)) {
    const rest = trimmed.slice('hermes://'.length).replace(/^\/+|\/+$/g, '');
    return rest.length > 0;
  }
  // Expo dev-client bootstrap URL (not a deep link into an app route).
  if (/^exp\+[a-z0-9+.-]+:\/\/expo-development-client(?:[/?#].*)?$/i.test(trimmed)) {
    return false;
  }
  const expMatch = /^exps?:\/\/[^/]+(?:\/--\/(.*))?$/i.exec(trimmed);
  if (expMatch) {
    return Boolean(expMatch[1] && expMatch[1].replace(/^\/+|\/+$/g, '').length > 0);
  }
  return true;
}

/**
 * Read-only peek for a pending cold-start Android share intent.
 * Calls `ShareIntentModule.hasShareIntent('')` which only reads `ExpoShareIntentSingleton.isPending`
 * without calling `getShareIntent` or clearing the intent singleton, leaving `ShareIntentHandler`
 * free to consume and route the share normally.
 */
export function hasPendingShareIntent(): boolean {
  try {
    return ShareIntentModule?.hasShareIntent?.('') === true;
  } catch {
    return false;
  }
}

let coldStartHandled = false;

/** Test helper: reset cached pref, db handle and the once-per-process redirect gate. */
export function resetLaunchStateForTests(initial?: StartScreen): void {
  cached = initial ?? null;
  db = null;
  coldStartHandled = false;
}

export type StartScreenRedirectOpts = {
  /** Override for tests; defaults to `useApp().ready`. */
  ready?: boolean;
  /** Override for tests; defaults to `useApp().creds !== null`. */
  paired?: boolean;
  /** Optional caller-supplied share flag; otherwise peeks read-only via `hasPendingShareIntent()`. */
  hasShareIntent?: boolean;
  /** Override for tests; defaults to `usePathname()`. */
  pathname?: string;
  /** Override for tests; defaults to `Boolean(useRootNavigationState()?.key)`. */
  navReady?: boolean;
  /** Override for tests; defaults to `Linking.getInitialURL`. */
  getInitialURL?: () => Promise<string | null>;
  /** Override for tests; defaults to `expo-router`'s `router`. */
  router?: { replace(href: '/launcher'): void };
};

type CheckPhase = 'checking' | 'go' | 'skip';

/**
 * Cold-start redirect for `app/_layout.tsx` (`RootStack`).
 *
 * Returns `{ pending }`: true only while `startScreen === 'launcher'` and the async
 * `getInitialURL()` check is in flight (runs in parallel with `loadCredentials()`, before
 * `<Stack>` mounts, so `RootStack` can keep its boot spinner up while `pending` is true).
 * Once resolved, a synchronous `useLayoutEffect` replaces `/` with `/launcher` before paint.
 *
 * Never calls `useShareIntent()`, never redirects deep links, notification taps, or share
 * intents, and fires at most once per process.
 */
export function useStartScreenRedirect(opts: StartScreenRedirectOpts = {}): { pending: boolean } {
  const app = useApp();
  const currentPath = usePathname();
  const navKey = useRootNavigationState()?.key;

  const ready = opts.ready ?? app.ready;
  const paired = opts.paired ?? app.creds !== null;
  const pathname = opts.pathname ?? currentPath;
  const navReady = opts.navReady ?? Boolean(navKey);
  const getInitialURL = opts.getInitialURL ?? Linking.getInitialURL;
  const navRouter = opts.router ?? expoRouter;
  const explicitShare = opts.hasShareIntent;

  const checkShare = useCallback(
    () => (explicitShare !== undefined ? explicitShare : hasPendingShareIntent()),
    [explicitShare],
  );

  const [phase, setPhase] = useState<CheckPhase>(() => {
    if (coldStartHandled) return 'skip';
    if (getStartScreen() !== 'launcher') return 'skip';
    if (explicitShare === true || (explicitShare === undefined && hasPendingShareIntent())) return 'skip';
    return 'checking';
  });

  const latestRef = useRef({ checkShare, pathname, paired });
  useEffect(() => {
    latestRef.current = { checkShare, pathname, paired };
  });

  // Step 1: inspect getInitialURL() immediately (in parallel with AppProvider's loadCredentials).
  useEffect(() => {
    if (phase !== 'checking') return;
    let cancelled = false;
    void Promise.resolve()
      .then(() => getInitialURL())
      .then(
        (url) => {
          if (cancelled) return;
          if (coldStartHandled || isDeepLinkUrl(url) || latestRef.current.checkShare()) {
            coldStartHandled = true;
            setPhase('skip');
            return;
          }
          setPhase('go');
        },
        () => {
          // Fail closed: if we can't inspect the initial URL, don't hijack navigation.
          if (!cancelled) {
            coldStartHandled = true;
            setPhase('skip');
          }
        },
      );
    return () => {
      cancelled = true;
    };
  }, [phase, getInitialURL]);

  // Step 2: once ready & navigator mounted, decide synchronously before paint.
  useLayoutEffect(() => {
    if (coldStartHandled) return;
    if (!ready || !navReady) return;
    if (phase === 'skip') {
      coldStartHandled = true;
      return;
    }
    if (phase !== 'go') return;

    coldStartHandled = true;
    if (!paired || checkShare() || pathname !== '/' || getStartScreen() !== 'launcher') {
      return;
    }
    navRouter.replace('/launcher');
  }, [phase, ready, navReady, paired, checkShare, pathname, navRouter]);

  return { pending: phase === 'checking' };
}

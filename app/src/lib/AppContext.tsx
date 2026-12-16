import NetInfo from '@react-native-community/netinfo';
import Constants from 'expo-constants';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { clearHandoffs } from './handoff';
import { ApiError, BridgeClient } from './api';
import { createAuthFailureHandler } from './authConfirm';
import {
  clearCredentials,
  loadCredentials,
  loadUnrevokedDevice,
  saveBridgeUrl,
  saveCredentials,
  saveUnrevokedDevice,
  type Credentials,
} from './auth';
import { cache, sqliteOutboxStore } from './cache';
import { deriveState, pollDelayMs, type ConnState } from './connectivity';
import { Outbox } from './outbox';
import { push } from './push';
import type { Health } from './protocol';
import { signOutOutcome, unrevokedNotice, type RevokeOutcome } from './signOutNotice';

type AppCtx = {
  ready: boolean;
  creds: Credentials | null;
  client: BridgeClient | null;
  conn: ConnState;
  outbox: Outbox;
  /** Bumps when the outbox changes so screens re-render queued items. */
  outboxVersion: number;
  touchOutbox: () => void;
  signIn: (c: Credentials) => Promise<void>;
  /**
   * Unpair THIS device locally: abort in-flight streams, drop the token and
   * pairing metadata, wipe the session/message cache and the outbox. The bridge
   * URL is kept so re-pairing only needs a new code.
   *
   * APP-06: before the token is deleted from this phone it is revoked on the
   * bridge (DELETE /devices/me, best-effort: an unreachable or older bridge
   * leaves the device row active until `hermes-mobile devices revoke <id>` runs
   * on the box).
   */
  signOut: () => Promise<void>;
  /**
   * APP-04: move to a different bridge address. The device token is never sent
   * to an address it wasn't paired with, so this unpairs (revoking the token on
   * the current bridge) and leaves `url` as the address the pair screen offers.
   */
  changeBridge: (url: string) => Promise<void>;
  /** The address changeBridge moved to, for the pair screen to prefill (null otherwise). */
  pairUrl: string | null;
  /** Last /health result: a Health, 'error' if the probe failed, null before the first probe. */
  health: Health | 'error' | null;
  /** Wall-clock ms of the last finished health probe. */
  healthAt: number | null;
  /** Register an in-flight stream so unpair can abort it. Returns the unregister fn. */
  trackStream: (ctrl: AbortController) => () => void;
  /**
   * Call on any API error; nudges a health re-check. A 401/403 signs out only
   * after GET /health rejects the same token twice, a few seconds apart
   * (authConfirm.ts): a single 401 never unpairs.
   */
  reportError: (e: unknown) => void;
  /**
   * Shown on the pair screen: why the app last signed itself out, or (R8) what an
   * unpair really did (revoked, or not, with the device id/name to revoke by hand). Null otherwise.
   */
  authNotice: string | null;
  recheck: () => void;
};

const Ctx = createContext<AppCtx | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [creds, setCreds] = useState<Credentials | null>(null);
  const [networkUp, setNetworkUp] = useState<boolean | null>(null);
  const [health, setHealthRaw] = useState<Health | 'error' | null>(null);
  const [healthAt, setHealthAt] = useState<number | null>(null);
  const setHealth = useCallback((h: Health | 'error' | null) => {
    setHealthRaw(h);
    setHealthAt(h === null ? null : Date.now());
  }, []);
  const streams = useRef(new Set<AbortController>());
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [pairUrl, setPairUrl] = useState<string | null>(null);
  const credsRef = useRef<Credentials | null>(null);
  useEffect(() => {
    credsRef.current = creds;
  }, [creds]);
  const [outboxVersion, setOutboxVersion] = useState(0);
  const [tick, setTick] = useState(0);
  const outbox = useMemo(() => new Outbox(sqliteOutboxStore), []);
  const client = useMemo(() => (creds ? new BridgeClient(creds.baseUrl, creds.token) : null), [creds]);
  const conn = deriveState(networkUp, client ? health : null);
  const connRef = useRef(conn);
  useEffect(() => {
    connRef.current = conn;
  }, [conn]);

  useEffect(() => {
    loadCredentials()
      .then(async (c) => {
        setCreds(c);
        // R8: an earlier unpair that could not revoke its token: say so again (id/name only).
        const u = c ? null : await loadUnrevokedDevice().catch(() => null);
        if (u) setAuthNotice(unrevokedNotice(u));
      })
      .finally(() => setReady(true));
  }, []);

  // Push (D5): hand the native module its copy of the pairing, or clear it.
  // signOut also unpairs push explicitly, before the token is gone.
  useEffect(() => {
    if (!ready) return;
    const sync = creds
      ? push.sync({ baseUrl: creds.baseUrl, token: creds.token, deviceName: creds.deviceName ?? Constants.deviceName ?? 'phone' })
      : push.sync(null);
    sync.catch(() => {
      /* state stays as the controller last saw it; Settings shows it */
    });
  }, [ready, creds]);

  useEffect(
    () =>
      NetInfo.addEventListener((s) => {
        setNetworkUp(s.isConnected);
        setTick((t) => t + 1);
      }),
    [],
  );

  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') return;
      setTick((t) => t + 1);
      push.recheck();
    });
    return () => sub.remove();
  }, []);

  // Health polling: immediately on change, then on an interval that depends on state.
  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const probe = async () => {
      try {
        const h = await client.health();
        if (!cancelled) setHealth(h);
      } catch {
        if (!cancelled) setHealth('error');
      }
      if (!cancelled) timer = setTimeout(probe, pollDelayMs(connRef.current));
    };
    probe();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [client, tick, setHealth]);

  const signIn = useCallback(
    async (c: Credentials) => {
      await saveCredentials(c);
      await saveUnrevokedDevice(null).catch(() => undefined);
      cache.unseal();
      setAuthNotice(null);
      setPairUrl(null);
      setHealth(null);
      setCreds(c);
    },
    [setHealth],
  );

  const trackStream = useCallback((ctrl: AbortController) => {
    streams.current.add(ctrl);
    return () => {
      streams.current.delete(ctrl);
    };
  }, []);

  const signOutWith = useCallback(
    async (revoke: boolean) => {
      const was = credsRef.current;
      // Stop reading first so nothing lands in a cache we are about to wipe.
      // Closing the connection does NOT cancel the run: the bridge detaches it
      // and it finishes on the box (runs outlive connections). No explicit cancel
      // here unless the owner/Hermes decide unpair should stop in-flight turns.
      for (const ctrl of streams.current) ctrl.abort();
      streams.current.clear();
      // Drop the client before awaiting the keystore so no new request starts.
      setCreds(null);
      setHealth(null);
      outbox.clear();
      cache.clear();
      clearHandoffs(); // F6: forget send-on-open handoff ids with the account
      // Drop the endpoint at ntfy and the bridge and delete the native token copy.
      await push.unpair().catch(() => undefined);
      // APP-06: revoke the token on the bridge it was paired with (never a new
      // address), after push has used it to drop the endpoint. Best-effort.
      let outcome: RevokeOutcome | null = null;
      if (revoke && was) outcome = await new BridgeClient(was.baseUrl, was.token).revokeSelf().catch(() => 'failed' as const);
      await clearCredentials();
      // R8: say what really happened. If the token may still work, keep the device's
      // id and name (never the token) so the user can revoke it by hand, even after a restart.
      if (outcome && was) {
        const { notice, unrevoked } = signOutOutcome(outcome, was);
        await saveUnrevokedDevice(unrevoked).catch(() => undefined);
        setAuthNotice(notice);
      }
    },
    [outbox, setHealth],
  );

  const signOut = useCallback(() => signOutWith(true), [signOutWith]);

  const changeBridge = useCallback(
    async (url: string) => {
      // The pair screen mounts as soon as creds go: hand it the new address now,
      // but store it only after the token is deleted, so a kill in between can
      // never leave the old token stored next to the new address.
      setPairUrl(url);
      await signOutWith(true);
      await saveBridgeUrl(url);
    },
    [signOutWith],
  );

  // Built on the first 401 (it only reads refs from inside its callbacks).
  const authFailure = useRef<(() => Promise<boolean>) | null>(null);

  const reportError = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.isAuth) {
        authFailure.current ??= createAuthFailureHandler({
          currentToken: () => credsRef.current?.token ?? null,
          probeWith: async (token) => {
            const c = credsRef.current;
            if (!c || c.token !== token) return 'other';
            try {
              await new BridgeClient(c.baseUrl, token).health();
              return 'ok';
            } catch (err) {
              return err instanceof ApiError && err.isAuth ? 'unauthorized' : 'other';
            }
          },
          signOut: (notice) => {
            setAuthNotice(notice);
            // The bridge has already rejected this token twice: nothing to revoke.
            void signOutWith(false);
          },
          onKept: () => setTick((t) => t + 1),
        });
        void authFailure.current();
        return;
      }
      if (e instanceof ApiError && (e.code === 'network' || e.code === 'interrupted')) setTick((t) => t + 1);
    },
    [signOutWith],
  );

  const value: AppCtx = {
    ready,
    creds,
    client,
    conn,
    outbox,
    outboxVersion,
    touchOutbox: () => setOutboxVersion((v) => v + 1),
    signIn,
    signOut,
    changeBridge,
    pairUrl,
    health,
    healthAt,
    trackStream,
    reportError,
    authNotice,
    recheck: () => setTick((t) => t + 1),
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useApp(): AppCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error('useApp outside AppProvider');
  return v;
}

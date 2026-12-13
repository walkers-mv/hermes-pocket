/**
 * 401 hardening: a single 401 is not proof the pairing is gone.
 *
 * App 1.3.0 signed out on any 401, so a bridge-side race (H1: shared SQLite
 * connection, valid tokens rejected under parallel requests) wiped pairings.
 * Now a 401 only starts a confirmation: GET /health with the same token, twice,
 * a few seconds apart. Only if BOTH answer 401/403 is the device signed out.
 * Anything else (200, a network error, a 5xx) keeps the pairing.
 */

export type ProbeResult = 'ok' | 'unauthorized' | 'other';

export type ConfirmOptions = {
  /** One GET /health with the token that got the 401. */
  probe: () => Promise<ProbeResult>;
  /** Gap between the two probes. */
  gapMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

export const CONFIRM_GAP_MS = 3_000;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** True only when two probes, `gapMs` apart, are both rejected. Stops at the first probe that isn't. */
export async function confirmUnauthorized({ probe, gapMs = CONFIRM_GAP_MS, sleep = defaultSleep }: ConfirmOptions): Promise<boolean> {
  if ((await probe()) !== 'unauthorized') return false;
  await sleep(gapMs);
  return (await probe()) === 'unauthorized';
}

/**
 * One confirmation at a time per token: a burst of parallel 401s (the H1
 * pattern) runs one check, and every caller gets its answer.
 */
export function createAuthConfirmer(run: (token: string) => Promise<boolean>) {
  const inflight = new Map<string, Promise<boolean>>();
  return (token: string): Promise<boolean> => {
    const existing = inflight.get(token);
    if (existing) return existing;
    const p = run(token).finally(() => inflight.delete(token));
    inflight.set(token, p);
    return p;
  };
}

export const SIGNED_OUT_NOTICE =
  'This phone was signed out because the bridge rejected its device token twice in a row (checked a few seconds apart). It may have been revoked on the box. Pair again with a new code.';

export type AuthFailureDeps = {
  /** The token in use now (null once signed out). */
  currentToken: () => string | null;
  /** GET /health with exactly this token. */
  probeWith: (token: string) => Promise<ProbeResult>;
  /** Called once, only after a confirmed rejection of the token still in use. */
  signOut: (notice: string) => void;
  /** Not confirmed: keep the pairing (the caller may re-check health). */
  onKept?: () => void;
  gapMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * What reportError does with a 401/403. Resolves to true if it signed out.
 * The token is pinned when the error is reported: if the user re-paired (or
 * already signed out) while the check ran, nothing happens.
 */
export function createAuthFailureHandler(deps: AuthFailureDeps): () => Promise<boolean> {
  const confirm = createAuthConfirmer((token) =>
    confirmUnauthorized({ probe: () => deps.probeWith(token), gapMs: deps.gapMs, sleep: deps.sleep }),
  );
  let signedOut: string | null = null; // parallel callers share one check: sign out once
  return async () => {
    const token = deps.currentToken();
    if (!token) return false;
    const confirmed = await confirm(token);
    if (confirmed && deps.currentToken() === token && signedOut !== token) {
      signedOut = token;
      deps.signOut(SIGNED_OUT_NOTICE);
      return true;
    }
    if (!confirmed) deps.onKept?.();
    return false;
  };
}

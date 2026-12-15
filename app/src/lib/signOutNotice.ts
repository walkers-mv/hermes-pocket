/**
 * R8: what unpairing actually did, said on the pair screen afterwards. revokeSelf()
 * tells success from failure; a sign-out that could not revoke leaves a token that may
 * still work on the bridge, so the user gets the device's id and name (never the
 * token) to revoke it by hand.
 */

export type RevokeOutcome = 'revoked' | 'unsupported' | 'failed';

/** Non-secret identity of a pairing whose token may still be valid. */
export type UnrevokedDevice = {
  outcome: Exclude<RevokeOutcome, 'revoked'>;
  /** Bridge device id from POST /pair; null for phones paired before 1.1.0. */
  deviceId: string | null;
  deviceName: string | null;
  /** The bridge's host (no path, no credentials). */
  host: string | null;
};

export const REVOKED_NOTICE = 'Unpaired. This phone’s token was revoked on the bridge.';

export function bridgeHost(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).host || null;
  } catch {
    return null;
  }
}

/** The pair-screen message for a device whose token could not be revoked. */
export function unrevokedNotice(d: UnrevokedDevice): string {
  const name = d.deviceName ? `“${d.deviceName}”` : null;
  const who = d.deviceId ? `device ${d.deviceId}${name ? ` (${name})` : ''}` : name ? `the device ${name}` : 'this phone’s device';
  const where = d.host ? ` on ${d.host}` : '';
  const why =
    d.outcome === 'unsupported'
      ? 'this bridge is too old to revoke a token from the app, so the token still works'
      : 'the bridge could not be reached to revoke its token, so the token may still work';
  const cmd = d.deviceId ? `hermes-mobile devices revoke ${d.deviceId}` : 'hermes-mobile devices list, then hermes-mobile devices revoke <id>';
  return `Signed out on this phone, but ${why}. Revoke ${who}${where} from another paired phone (Agent tab → Devices) or on the box: ${cmd}`;
}

/** The notice after an unpair, and the record to keep when the token may still be valid. */
export function signOutOutcome(
  outcome: RevokeOutcome,
  creds: { baseUrl: string; deviceId: string | null; deviceName: string | null },
): { notice: string; unrevoked: UnrevokedDevice | null } {
  if (outcome === 'revoked') return { notice: REVOKED_NOTICE, unrevoked: null };
  const unrevoked: UnrevokedDevice = { outcome, deviceId: creds.deviceId, deviceName: creds.deviceName, host: bridgeHost(creds.baseUrl) };
  return { notice: unrevokedNotice(unrevoked), unrevoked };
}

/** Parse a stored UnrevokedDevice (JSON), or null if absent/garbled. */
export function parseUnrevoked(raw: string | null): UnrevokedDevice | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || (v.outcome !== 'failed' && v.outcome !== 'unsupported')) return null;
    const str = (x: unknown) => (typeof x === 'string' && x ? x : null);
    return { outcome: v.outcome, deviceId: str(v.deviceId), deviceName: str(v.deviceName), host: str(v.host) };
  } catch {
    return null;
  }
}

import { confirmUnauthorized, createAuthFailureHandler, CONFIRM_GAP_MS, SIGNED_OUT_NOTICE, type ProbeResult } from '../authConfirm';

/** Probes answer from a script, in order; records when they ran. */
function scripted(results: ProbeResult[]) {
  const calls: string[] = [];
  const probeWith = jest.fn(async (token: string) => {
    calls.push(token);
    const r = results.shift();
    if (!r) throw new Error('unexpected probe');
    return r;
  });
  return { probeWith, calls };
}

const noSleep = jest.fn(async (_ms: number) => {});

function handler(results: ProbeResult[], token: { v: string | null } = { v: 'tok-A' }) {
  const s = scripted(results);
  const signOut = jest.fn();
  const onKept = jest.fn();
  const sleep = jest.fn(async (_ms: number) => {});
  const h = createAuthFailureHandler({ currentToken: () => token.v, probeWith: s.probeWith, signOut, onKept, sleep });
  return { h, signOut, onKept, sleep, ...s, token };
}

describe('401 confirmation', () => {
  beforeEach(() => noSleep.mockClear());

  it('single 401 (health then answers 200) → no sign-out', async () => {
    const t = handler(['ok']);
    expect(await t.h()).toBe(false);
    expect(t.signOut).not.toHaveBeenCalled();
    expect(t.onKept).toHaveBeenCalledTimes(1);
    expect(t.calls).toEqual(['tok-A']);
  });

  it('first health 401, second 200 → no sign-out', async () => {
    const t = handler(['unauthorized', 'ok']);
    expect(await t.h()).toBe(false);
    expect(t.signOut).not.toHaveBeenCalled();
    expect(t.probeWith).toHaveBeenCalledTimes(2);
  });

  it('confirmed: two health 401s a few seconds apart → sign-out, with the notice', async () => {
    const t = handler(['unauthorized', 'unauthorized']);
    expect(await t.h()).toBe(true);
    expect(t.signOut).toHaveBeenCalledTimes(1);
    expect(t.signOut).toHaveBeenCalledWith(SIGNED_OUT_NOTICE);
    expect(t.sleep).toHaveBeenCalledWith(CONFIRM_GAP_MS);
    expect(CONFIRM_GAP_MS).toBeGreaterThanOrEqual(2000);
    expect(t.calls).toEqual(['tok-A', 'tok-A']); // the same token both times
  });

  it('a network error or 5xx on either probe keeps the pairing', async () => {
    for (const script of [['other'], ['unauthorized', 'other']] as ProbeResult[][]) {
      const t = handler(script);
      expect(await t.h()).toBe(false);
      expect(t.signOut).not.toHaveBeenCalled();
    }
  });

  it('a burst of parallel 401s (the H1 race) runs one check and signs out once', async () => {
    const t = handler(['unauthorized', 'unauthorized']);
    const out = await Promise.all([t.h(), t.h(), t.h(), t.h(), t.h()]);
    expect(t.probeWith).toHaveBeenCalledTimes(2);
    expect(t.signOut).toHaveBeenCalledTimes(1);
    expect(out.filter(Boolean)).toHaveLength(1);
  });

  it('a burst that does not confirm keeps the pairing, probing only twice', async () => {
    const t = handler(['unauthorized', 'ok']);
    await Promise.all([t.h(), t.h(), t.h()]);
    expect(t.probeWith).toHaveBeenCalledTimes(2);
    expect(t.signOut).not.toHaveBeenCalled();
  });

  it('re-paired while checking (token changed) → the new pairing is not signed out', async () => {
    const token = { v: 'tok-A' as string | null };
    const signOut = jest.fn();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = createAuthFailureHandler({
      currentToken: () => token.v,
      probeWith: async () => 'unauthorized',
      signOut,
      sleep: () => gate,
    });
    const p = h();
    token.v = 'tok-B';
    release();
    expect(await p).toBe(false);
    expect(signOut).not.toHaveBeenCalled();
  });

  it('no token (already signed out) → nothing to do', async () => {
    const t = handler([], { v: null });
    expect(await t.h()).toBe(false);
    expect(t.probeWith).not.toHaveBeenCalled();
  });

  it('a later, separate 401 is checked again', async () => {
    const t = handler(['ok', 'unauthorized', 'unauthorized']);
    expect(await t.h()).toBe(false);
    expect(await t.h()).toBe(true);
    expect(t.signOut).toHaveBeenCalledTimes(1);
  });

  it('confirmUnauthorized stops at the first probe that is not a 401', async () => {
    const probe = jest.fn(async (): Promise<ProbeResult> => 'ok');
    expect(await confirmUnauthorized({ probe, sleep: noSleep })).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(noSleep).not.toHaveBeenCalled();
  });
});

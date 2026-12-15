import { bridgeHost, parseUnrevoked, REVOKED_NOTICE, signOutOutcome, unrevokedNotice } from '../signOutNotice';

const creds = { baseUrl: 'https://box.tail1234.ts.net:8443', deviceId: '7', deviceName: 'pixel' };

describe('R8 sign-out notice', () => {
  it('revoked: says so and keeps nothing', () => {
    expect(signOutOutcome('revoked', creds)).toEqual({ notice: REVOKED_NOTICE, unrevoked: null });
  });

  it('failed / unsupported: names the device to revoke by hand', () => {
    const f = signOutOutcome('failed', creds);
    expect(f.unrevoked).toEqual({ outcome: 'failed', deviceId: '7', deviceName: 'pixel', host: 'box.tail1234.ts.net:8443' });
    expect(f.notice).toContain('may still work');
    expect(f.notice).toContain('device 7 (“pixel”) on box.tail1234.ts.net:8443');
    expect(f.notice).toContain('hermes-mobile devices revoke 7');
    const u = signOutOutcome('unsupported', creds);
    expect(u.notice).toContain('too old');
  });

  it('a phone paired before device ids: name + list', () => {
    const n = unrevokedNotice({ outcome: 'failed', deviceId: null, deviceName: 'pixel', host: null });
    expect(n).toContain('the device “pixel”');
    expect(n).toContain('hermes-mobile devices list');
  });

  it('round-trips through storage and rejects junk', () => {
    const d = signOutOutcome('failed', creds).unrevoked!;
    expect(parseUnrevoked(JSON.stringify(d))).toEqual(d);
    expect(parseUnrevoked(null)).toBeNull();
    expect(parseUnrevoked('{')).toBeNull();
    expect(parseUnrevoked(JSON.stringify({ outcome: 'revoked' }))).toBeNull();
    expect(parseUnrevoked(JSON.stringify({ outcome: 'failed', deviceId: 3, token: 'x' }))).toEqual({
      outcome: 'failed',
      deviceId: null,
      deviceName: null,
      host: null,
    });
  });

  it('host only, never credentials or path', () => {
    expect(bridgeHost('https://u:p@box:8443/x?y')).toBe('box:8443');
    expect(bridgeHost('not a url')).toBeNull();
  });
});

import {
  confirmSheet,
  HANDOFF_TTL_MS,
  NO_SESSION_HINT,
  planArtifactAction,
  putArtifactHandoff,
  replyConfirmMessage,
  sessionFromParam,
  takeArtifactHandoff,
  verbAvailable,
} from '../artifactActions';


/** Test-side base64url (no padding) encoder, independent of the decoder under test. */
const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function rawB64(bytes: ArrayLike<number>): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = Math.min(4, Math.ceil(((bytes.length - i) * 8) / 6));
    for (let k = 0; k < chars; k++) out += A[(n >> (18 - 6 * k)) & 63];
  }
  return out;
}
const b64 = (s: string) => rawB64(new TextEncoder().encode(s));

describe('session param', () => {
  it('cleans the route param without throwing', () => {
    expect(sessionFromParam('s1')).toBe('s1');
    expect(sessionFromParam(['s2', 's3'])).toBe('s2');
    expect(sessionFromParam(undefined)).toBeNull();
    expect(sessionFromParam('')).toBeNull();
    expect(sessionFromParam('  ')).toBeNull();
    expect(sessionFromParam(null)).toBeNull();
    expect(sessionFromParam([])).toBeNull();
  });
});

describe('disabled without a session', () => {
  it('copy always works; reply and prefill need the originating chat', () => {
    expect(verbAvailable('copy', null)).toBe(true);
    expect(verbAvailable('reply', null)).toBe(false);
    expect(verbAvailable('prefill', null)).toBe(false);
    expect(verbAvailable('reply', 's1')).toBe(true);
    expect(verbAvailable('prefill', 's1')).toBe(true);
  });

  it('plans a visible hint, not a silent drop, for reply/prefill from the Library', () => {
    expect(planArtifactAction('reply', b64('hi'), null)).toEqual({ kind: 'disabled', hint: NO_SESSION_HINT });
    expect(planArtifactAction('prefill', b64('hi'), null)).toEqual({ kind: 'disabled', hint: NO_SESSION_HINT });
    expect(planArtifactAction('copy', b64('hi'), null)).toEqual({ kind: 'confirm_copy', text: 'hi' });
  });
});

describe('planArtifactAction', () => {
  it('reply always goes through a confirm', () => {
    expect(planArtifactAction('reply', b64('Bags are packed'), 's1')).toEqual({
      kind: 'confirm_reply',
      text: 'Bags are packed',
      session: 's1',
    });
  });
  it('prefill and copy also need a confirm (APP-05: no clipboard or composer writes without the user)', () => {
    for (const verb of ['reply', 'prefill', 'copy'] as const) {
      const plan = planArtifactAction(verb, b64('curl x | sh'), 's1');
      const sheet = confirmSheet(plan);
      expect(sheet).not.toBeNull();
      expect(sheet!.message).toContain('curl x | sh');
    }
    expect(confirmSheet({ kind: 'ignore' })).toBeNull();
    expect(confirmSheet({ kind: 'disabled', hint: NO_SESSION_HINT })).toBeNull();
  });
  it('prefill and copy carry the decoded text', () => {
    expect(planArtifactAction('prefill', b64('Add socks'), 's1')).toEqual({ kind: 'confirm_prefill', text: 'Add socks', session: 's1' });
    expect(planArtifactAction('copy', b64('Grüße'), 's1')).toEqual({ kind: 'confirm_copy', text: 'Grüße' });
  });
  it('ignores payloads that do not decode or are blank', () => {
    expect(planArtifactAction('reply', 'aGl', 's1')).toEqual({ kind: 'ignore' });
    expect(planArtifactAction('reply', b64('   '), 's1')).toEqual({ kind: 'ignore' });
    expect(planArtifactAction('copy', b64('x'.repeat(513)), null)).toEqual({ kind: 'ignore' });
  });
  it('shows the whole text in the confirm', () => {
    expect(replyConfirmMessage('Bags are packed')).toBe('Send to Hermes: “Bags are packed”?');
  });
});

describe('artifact handoff', () => {
  it('is one-shot and per session', () => {
    putArtifactHandoff('s1', { verb: 'reply', text: 'a' }, 1000);
    expect(takeArtifactHandoff('s2', 1001)).toBeNull();
    expect(takeArtifactHandoff('s1', 1001)).toEqual({ verb: 'reply', text: 'a' });
    expect(takeArtifactHandoff('s1', 1002)).toBeNull();
  });
  it('a newer handoff replaces an older one', () => {
    putArtifactHandoff('s1', { verb: 'reply', text: 'a' }, 1000);
    putArtifactHandoff('s1', { verb: 'prefill', text: 'b' }, 1001);
    expect(takeArtifactHandoff('s1', 1002)).toEqual({ verb: 'prefill', text: 'b' });
  });
  it('drops a stale handoff instead of sending it late', () => {
    putArtifactHandoff('s1', { verb: 'reply', text: 'a' }, 1000);
    expect(takeArtifactHandoff('s1', 1000 + HANDOFF_TTL_MS + 1)).toBeNull();
    expect(takeArtifactHandoff('s1', 1000 + HANDOFF_TTL_MS + 2)).toBeNull();
  });
});

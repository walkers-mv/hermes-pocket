import fixtures from '../../../modules/hermes-push/fixtures/payloads.json';
import type { HermesPushNative, NativePushState } from '../../../modules/hermes-push';
import {
  derivePushState,
  linkFor,
  parseNotificationItem,
  parsePushPing,
  PushController,
  routeForSystemPath,
  type PushInputs,
} from '../push';

const EID = 'evt_AbCdEf0123456789';

describe('push payload (shared fixtures with Payload.kt)', () => {
  it.each(fixtures.pings.map((p) => [p.name, p.raw, p.expect] as const))('%s', (_name, raw, want) => {
    expect(parsePushPing(raw)).toEqual(want);
  });

  it('rejects every content-bearing field, whatever its name', () => {
    for (const k of ['title', 'body', 'message', 'text', 'content', 'data', 'session_id', 'tool', 'args']) {
      expect(parsePushPing(JSON.stringify({ event_id: EID, kind: 'alert', [k]: 'x' }))).toBeNull();
    }
  });
});

describe('deep links', () => {
  it.each(fixtures.links.map((l) => [l.name, l.event_id, l.session_id, (l as { task_id?: string | null }).task_id ?? null, l.expect] as const))(
    '%s',
    (_n, eid, sid, tid, want) => {
      expect(linkFor(eid, sid, tid)).toBe(want);
    },
  );

  it('routes notification links; everything else goes home (allowlist)', () => {
    expect(routeForSystemPath(`hermes://inbox/${EID}`)).toBe(`/inbox/${EID}`);
    expect(routeForSystemPath(`/inbox/${EID}`)).toBe(`/inbox/${EID}`);
    expect(routeForSystemPath('hermes://session/20261127_ab')).toBe('/session/20261127_ab');
    expect(routeForSystemPath('hermes://session/api%3Aabc')).toBe('/session/api%3Aabc');
    expect(routeForSystemPath('hermes://inbox/short')).toBe('/');
    expect(routeForSystemPath('hermes://inbox/')).toBe('/');
    expect(routeForSystemPath('hermes://session/..%2Fsettings')).toBe('/');
    expect(routeForSystemPath('hermes://session/%E0%A4%A')).toBe('/');
    expect(routeForSystemPath('hermes://inbox/a/b')).toBe('/');
    expect(routeForSystemPath('/settings')).toBe('/');
    expect(routeForSystemPath('hermes://settings')).toBe('/');
    expect(routeForSystemPath('hermes://pair')).toBe('/');
    expect(routeForSystemPath('hermes://start?kind=temporary')).toBe('/');
    expect(routeForSystemPath('hermes://artifact/x?session=s1')).toBe('/');
    expect(routeForSystemPath('hermes:///session/s1?draft=hi')).toBe('/');
    expect(routeForSystemPath('hermes://kanban/t_837244be')).toBe('/kanban/t_837244be');
    expect(routeForSystemPath('hermes://kanban/..%2Fsettings')).toBe('/');
    expect(routeForSystemPath('hermes://kanban/')).toBe('/');
    expect(routeForSystemPath('hermes://kanban/timeline')).toBe('/');
    expect(routeForSystemPath('/kanban')).toBe('/');
    expect(routeForSystemPath('/kanban/timeline?id=t_1&runId=2')).toBe('/');
    expect(routeForSystemPath('intent://x#Intent;end')).toBe('/');
    expect(routeForSystemPath('')).toBe('/');
  });

  it('drops query params from allowed links', () => {
    expect(routeForSystemPath('hermes://session/s_1?draft=rm%20-rf')).toBe('/session/s_1');
    expect(routeForSystemPath('hermes://kanban/t_1?x=1#y')).toBe('/kanban/t_1');
    expect(routeForSystemPath(`hermes://inbox/${EID}?a=b`)).toBe(`/inbox/${EID}`);
  });

  it('every link the notifier builds routes to itself', () => {
    for (const l of fixtures.links) {
      const r = routeForSystemPath(l.expect);
      expect(r).toBe(l.expect.replace('hermes://', '/'));
    }
  });
});

describe('parseNotificationItem', () => {
  const ok = { event_id: EID, kind: 'approval', title: 'Approve?', body: 'b', data: { session_id: 's_1' }, created_at: 1 };
  it('parses the bridge shape', () => {
    expect(parseNotificationItem(ok, EID)).toEqual({ eventId: EID, kind: 'approval', title: 'Approve?', body: 'b', sessionId: 's_1', taskId: null, createdAt: 1 });
  });
  it('carries a dispatcher alert task id; drops a malformed one', () => {
    const kd = { event_id: EID, kind: 'alert', title: 'Hermes alert', body: '', data: { task_id: 't_837244be' }, created_at: 1 };
    expect(parseNotificationItem(kd, EID)).toMatchObject({ sessionId: null, taskId: 't_837244be' });
    expect(parseNotificationItem({ ...kd, data: { task_id: 'a/b' } }, EID)!.taskId).toBeNull();
  });
  it('refuses another event, a bad kind, no title; drops a bad session id', () => {
    expect(parseNotificationItem({ ...ok, event_id: 'evt_ZZZZZZZZZZZZZZZZ' }, EID)).toBeNull();
    expect(parseNotificationItem({ ...ok, kind: 'chat' }, EID)).toBeNull();
    expect(parseNotificationItem({ ...ok, title: ' ' }, EID)).toBeNull();
    expect(parseNotificationItem({ ...ok, data: { session_id: '../x' } }, EID)?.sessionId).toBeNull();
  });
});

const native = (status: string | null, extra: Partial<NativePushState> = {}): NativePushState => ({
  status,
  endpointOrigin: null,
  hasCredentials: true,
  notificationsEnabled: true,
  ...extra,
});
const base: PushInputs = { supported: true, paired: true, distributors: ['io.heckel.ntfy'], native: native(null), registering: false };

describe('derivePushState', () => {
  it('gates on module, pairing and distributor first', () => {
    expect(derivePushState({ ...base, supported: false }).kind).toBe('unsupported');
    expect(derivePushState({ ...base, paired: false }).kind).toBe('not_paired');
    expect(derivePushState({ ...base, distributors: [] }).kind).toBe('no_distributor');
  });
  it('maps native status words', () => {
    expect(derivePushState(base).kind).toBe('off');
    expect(derivePushState({ ...base, registering: true }).kind).toBe('registering');
    expect(derivePushState({ ...base, native: native('registered', { endpointOrigin: 'https://box:8446' }) })).toEqual({
      kind: 'registered',
      origin: 'https://box:8446',
      notificationsEnabled: true,
    });
    expect(derivePushState({ ...base, native: native('unregistered') }).kind).toBe('off');
    expect(derivePushState({ ...base, native: native('no_credentials') }).kind).toBe('not_paired');
    const rej = derivePushState({ ...base, native: native('bridge_rejected:400') });
    expect(rej.kind === 'error' && rej.message).toMatch(/ntfy\.sh/);
    const failed = derivePushState({ ...base, native: native('registration_failed:ACTION_REQUIRED') });
    expect(failed.kind === 'error' && failed.message).toMatch(/UnifiedPush is enabled/);
    expect(derivePushState({ ...base, native: native('bridge_unreachable') }).kind).toBe('error');
    expect(derivePushState({ ...base, native: native('weird') }).kind).toBe('error');
  });
});

class FakeNative implements HermesPushNative {
  distributors = ['io.heckel.ntfy'];
  st: NativePushState = native(null, { hasCredentials: false });
  creds: [string, string, string] | null = null;
  calls: string[] = [];
  private cb: ((s: NativePushState) => void) | null = null;
  getDistributors = () => this.distributors;
  getState = () => this.st;
  setCredentials = async (u: string, t: string, n: string) => {
    this.calls.push('setCredentials');
    this.creds = [u, t, n];
    this.st = { ...this.st, hasCredentials: true };
    return true;
  };
  unpair = async () => {
    this.calls.push('unpair');
    this.creds = null;
    this.st = native(null, { hasCredentials: false });
  };
  register = async (): Promise<'requested' | 'no_distributor'> => {
    this.calls.push('register');
    return 'requested' as const;
  };
  unregister = async () => {
    this.calls.push('unregister');
    this.st = { ...this.st, status: 'unregistered', endpointOrigin: null };
  };
  addListener = (_e: 'onPushStatus', cb: (s: NativePushState) => void) => {
    this.cb = cb;
    return { remove: () => (this.cb = null) };
  };
  emit(s: NativePushState) {
    this.st = s;
    this.cb?.(s);
  }
}

const CREDS = { baseUrl: 'https://box:8443', token: 'tok-secret', deviceName: 'Pixel' };

describe('PushController', () => {
  it('is a no-op without the native module', async () => {
    const c = new PushController(null);
    await c.sync(CREDS);
    await c.register();
    await c.unregister();
    await c.unpair();
    expect(c.state.kind).toBe('unsupported');
  });

  it('pairs → registers → endpoint event → registered', async () => {
    const n = new FakeNative();
    const perm = jest.fn(async () => true);
    const c = new PushController(n, perm);
    const seen: string[] = [];
    c.subscribe(() => seen.push(c.state.kind));
    await c.sync(CREDS);
    expect(n.creds).toEqual(['https://box:8443', 'tok-secret', 'Pixel']);
    expect(n.calls).toEqual(['setCredentials', 'register']);
    expect(perm).toHaveBeenCalled();
    expect(c.state.kind).toBe('registering');
    n.emit(native('registered', { endpointOrigin: 'https://box:8446' }));
    expect(c.state).toEqual({ kind: 'registered', origin: 'https://box:8446', notificationsEnabled: true });
    expect(seen).toEqual(['off', 'registering', 'registered']);
  });

  it('no distributor: never calls register, says so', async () => {
    const n = new FakeNative();
    n.distributors = [];
    const c = new PushController(n);
    await c.sync(CREDS);
    expect(n.calls).toEqual(['setCredentials']);
    expect(c.state.kind).toBe('no_distributor');
    n.distributors = ['io.heckel.ntfy'];
    c.recheck();
    expect(c.state.kind).toBe('off');
  });

  it('distributor vanished during register → no_distributor', async () => {
    const n = new FakeNative();
    n.register = async () => {
      n.distributors = []; // ntfy uninstalled between the check and the call
      return 'no_distributor' as const;
    };
    const c = new PushController(n);
    await c.sync(CREDS);
    expect(c.state.kind).toBe('no_distributor');
  });

  it('turned off stays off across restarts', async () => {
    const n = new FakeNative();
    n.st = native('unregistered');
    const c = new PushController(n);
    await c.sync(CREDS);
    expect(n.calls).toEqual(['setCredentials']);
    expect(c.state.kind).toBe('off');
  });

  it('unregister and unpair', async () => {
    const n = new FakeNative();
    const c = new PushController(n);
    await c.sync(CREDS);
    n.emit(native('registered'));
    await c.unregister();
    expect(c.state.kind).toBe('off');
    await c.unpair();
    expect(n.creds).toBeNull();
    expect(n.calls.slice(-1)).toEqual(['unpair']);
    expect(c.state.kind).toBe('not_paired');
  });

  it('a failed register() call does not stick in registering', async () => {
    const n = new FakeNative();
    n.register = async () => {
      throw new Error('ERR_NO_ACTIVITY');
    };
    const c = new PushController(n);
    await c.sync(CREDS);
    expect(c.state.kind).toBe('off');
  });

  it('never exposes the token in state', async () => {
    const n = new FakeNative();
    const c = new PushController(n);
    await c.sync(CREDS);
    n.emit(native('registered', { endpointOrigin: 'https://box:8446' }));
    expect(JSON.stringify(c.state)).not.toContain('tok-secret');
  });
});

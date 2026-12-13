/**
 * W3-A temporary chat: create (POST {temporary:true}), close (204 / 404 = purged),
 * the leave-confirm flow, list marking and the phone-side forget.
 */
import { ApiError } from '../api';
import { asChatSession, parseChatList } from '../chatlist';
import {
  closeTemporaryChat,
  createErrorText,
  createTemporaryChat,
  expiryText,
  leaveTemporaryChat,
  staleTemporary,
  TEMP_COPY,
  temporaryFromParams,
} from '../temporary';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-router', () => ({ router: {}, useNavigation: jest.fn(), usePreventRemove: jest.fn() }));
jest.mock('../cache', () => ({ cache: { sessions: () => [] } }));

const client = (impl: (path: string, init: { method?: string; body?: unknown }) => unknown) => ({
  request: jest.fn(async (path: string, init: { method?: string; body?: unknown } = {}) => impl(path, init)),
});

it('the banner copy says what happens (and never "off the record")', () => {
  expect(TEMP_COPY.banner).toBe('Deleted when you close it or after 24 h. Memory and skills are off. Your model provider still sees it.');
  expect(JSON.stringify(TEMP_COPY)).not.toMatch(/off the record/i);
});

describe('create', () => {
  it('POSTs /sessions {temporary:true} and returns a marked chat', async () => {
    const c = client(() => ({ id: 't1', title: null, temporary: true, expires_at: 1_800_000_000 }));
    const s = await createTemporaryChat(c);
    expect(c.request).toHaveBeenCalledWith('/sessions', { method: 'POST', body: { temporary: true } });
    expect(s).toMatchObject({ id: 't1', temporary: true, expiresAt: 1_800_000_000 });
  });

  it('a bridge that ignored the flag is an error, not a silent ordinary chat', async () => {
    const c = client(() => ({ id: 'n1', title: null }));
    const e = await createTemporaryChat(c).catch((x) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(createErrorText(e)).toBe(TEMP_COPY.unsupported);
  });

  it('501 (no runs path / run_toolsets) gets the plain explanation', () => {
    expect(createErrorText(new ApiError('Bridge error 501', 501, 'http'))).toBe(TEMP_COPY.unsupported);
    expect(createErrorText(new ApiError('Bridge error 500', 500, 'http'))).toBe('Bridge error 500');
  });
});

describe('close', () => {
  it('POSTs /sessions/{id}/close', async () => {
    const c = client(() => null);
    await closeTemporaryChat(c, 'a b');
    expect(c.request).toHaveBeenCalledWith('/sessions/a%20b/close', { method: 'POST', body: {} });
  });

  it('404 = already purged = success; other errors throw', async () => {
    await expect(closeTemporaryChat(client(() => { throw new ApiError('gone', 404, 'not_found'); }), 't')).resolves.toBeUndefined();
    await expect(closeTemporaryChat(client(() => { throw new ApiError('boom', 500, 'http'); }), 't')).rejects.toThrow('boom');
  });
});

describe('leaving a temporary chat', () => {
  const run = (choice: 'cancel' | 'keep' | 'close', close: () => Promise<void> = async () => {}) => {
    const forget = jest.fn();
    const onError = jest.fn();
    const closeFn = jest.fn(close);
    const p = leaveTemporaryChat({ ask: async () => choice, close: closeFn, forget, onError });
    return { p, forget, onError, closeFn };
  };

  it('cancel stays; nothing is closed', async () => {
    const r = run('cancel');
    expect(await r.p).toBe(false);
    expect(r.closeFn).not.toHaveBeenCalled();
  });

  it('keep leaves without closing (the TTL still applies)', async () => {
    const r = run('keep');
    expect(await r.p).toBe(true);
    expect(r.closeFn).not.toHaveBeenCalled();
    expect(r.forget).not.toHaveBeenCalled();
  });

  it('close: POST close first, then forget locally, then leave', async () => {
    const r = run('close');
    expect(await r.p).toBe(true);
    expect(r.closeFn).toHaveBeenCalledTimes(1);
    expect(r.forget).toHaveBeenCalledTimes(1);
  });

  it('close failed: stay on the chat, keep the local copy, say so', async () => {
    const r = run('close', async () => {
      throw new ApiError('Network request failed', null, 'network');
    });
    expect(await r.p).toBe(false);
    expect(r.forget).not.toHaveBeenCalled();
    expect(r.onError.mock.calls[0][0]).toMatch(/wasn’t deleted.*after 24 h/);
  });
});

describe('list marking and forgetting', () => {
  it('GET /sessions items carry temporary + expires_at (epoch seconds)', () => {
    const { sessions } = parseChatList({
      data: [
        { id: 't', temporary: true, expires_at: 1000 },
        { id: 'n', expires_at: 1000 },
      ],
    });
    expect(sessions.map((s) => [s.id, s.temporary, s.expiresAt])).toEqual([
      ['t', true, 1000],
      ['n', false, null],
    ]);
    expect(asChatSession({ id: 'x', title: null, preview: null, source: null, messageCount: 0, startedAt: null, lastActive: null })).toMatchObject({
      temporary: false,
      expiresAt: null,
    });
  });

  it('expiry text', () => {
    expect(expiryText(null, 0)).toBeNull();
    expect(expiryText(30, 0)).toBe('deleting soon');
    expect(expiryText(20 * 60, 0)).toBe('deletes in 20 min');
    expect(expiryText(5 * 3600, 0)).toBe('deletes in 5 h');
  });

  it('forgets cached temporary chats that expired or vanished from the fresh list', () => {
    const cached = [
      { id: 'expired', temporary: true, expiresAt: 50 },
      { id: 'gone', temporary: true, expiresAt: 500 },
      { id: 'alive', temporary: true, expiresAt: 500 },
      { id: 'normal', temporary: false, expiresAt: null },
    ];
    expect(staleTemporary(cached, [{ id: 'expired' }, { id: 'alive' }, { id: 'normal' }], 100)).toEqual(['expired', 'gone']);
    expect(staleTemporary(cached, null, 100)).toEqual(['expired']);
  });

  it('the chat screen learns it is temporary from params, else from the cached list', () => {
    expect(temporaryFromParams('t', '1', '1234')).toEqual({ temporary: true, expiresAt: 1234 });
    expect(temporaryFromParams('t', '1', undefined)).toEqual({ temporary: true, expiresAt: null });
    const cached = () => [{ id: 't', temporary: true, expiresAt: 99 }];
    expect(temporaryFromParams('t', undefined, undefined, cached)).toEqual({ temporary: true, expiresAt: 99 });
    expect(temporaryFromParams('other', undefined, undefined, cached)).toEqual({ temporary: false, expiresAt: null });
  });
});

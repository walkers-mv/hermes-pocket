/**
 * W3-A temporary chat (D9). Contract ("W3 wire details" 5 and 7):
 *   POST /sessions {temporary: true} → the session + temporary: true, expires_at (epoch seconds);
 *        501 when the box can't narrow toolsets (needs the runs path + run_toolsets).
 *   GET /sessions items carry the same two fields.
 *   POST /sessions/{id}/close → 204; 404 = already purged (success here).
 * The bridge drops memory, session_search and skills for its turns and deletes it in Hermes
 * on close or at the TTL. The phone forgets its local copy at the same moments.
 */
import { router, useNavigation, usePreventRemove } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { ApiError, type BridgeClient } from './api';
import { cache } from './cache';
import { parseChatSession, type ChatSession } from './chatlist';

export const TEMP_COPY = {
  banner: 'Deleted when you close it or after 24 h. Memory and skills are off. Your model provider still sees it.',
  option: 'Temporary chat',
  optionDetail: 'Deleted when you close it or after 24 h',
  badge: 'Temporary',
  closeTitle: 'Close this temporary chat?',
  closeBody: 'Closing deletes it from the box and this phone. This can’t be undone.',
  closeConfirm: 'Close and delete',
  keep: 'Keep for now',
  unsupported: 'Your box can’t make temporary chats yet (it needs the runs chat path and the toolsets patch).',
};

export async function createTemporaryChat(client: Pick<BridgeClient, 'request'>): Promise<ChatSession> {
  const raw = await client.request('/sessions', { method: 'POST', body: { temporary: true } });
  const s = parseChatSession(raw);
  if (!s) throw new ApiError('Bridge did not return a session', null, 'bad_response');
  // A bridge that ignored the flag made an ordinary chat: say so instead of pretending.
  if (!s.temporary) throw new ApiError(TEMP_COPY.unsupported, null, 'bad_response', { code: 'temporary_ignored' });
  return s;
}

/** The text for a failed create. */
export function createErrorText(e: unknown): string {
  if (e instanceof ApiError && (e.status === 501 || e.status === 405 || e.serverCode === 'temporary_ignored')) return TEMP_COPY.unsupported;
  return e instanceof Error ? e.message : 'Try again when connected.';
}

/** Close = delete now. 204 or 404 (already purged) both mean it's gone. */
export async function closeTemporaryChat(client: Pick<BridgeClient, 'request'>, id: string): Promise<void> {
  try {
    await client.request(`/sessions/${encodeURIComponent(id)}/close`, { method: 'POST', body: {} });
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return;
    throw e;
  }
}

/** "deletes in 5 h" / "deletes in 20 min" / "deleting soon". */
export function expiryText(expiresAt: number | null, nowSec: number = Date.now() / 1000): string | null {
  if (expiresAt === null) return null;
  const left = expiresAt - nowSec;
  if (left <= 60) return 'deleting soon';
  if (left < 3600) return `deletes in ${Math.ceil(left / 60)} min`;
  return `deletes in ${Math.round(left / 3600)} h`;
}

/**
 * Temporary chats the phone should forget now: those the last list marked temporary that
 * are past their expiry, or missing from a fresh full list (purged on the box).
 */
export function staleTemporary(
  cached: { id: string; temporary?: boolean; expiresAt?: number | null }[],
  fresh: { id: string }[] | null,
  nowSec: number = Date.now() / 1000,
): string[] {
  const live = fresh ? new Set(fresh.map((s) => s.id)) : null;
  return cached
    .filter((s) => s.temporary === true)
    .filter((s) => (s.expiresAt != null && s.expiresAt <= nowSec) || (live !== null && !live.has(s.id)))
    .map((s) => s.id);
}

export type CloseChoice = 'cancel' | 'keep' | 'close';

/**
 * Leaving a temporary chat: ask first, then (on "close") delete it on the box and forget it here.
 * `ask` shows the confirm; `forget` drops the phone's cache and outbox for it.
 * Resolves true when the screen may leave.
 */
export async function leaveTemporaryChat(opts: {
  ask: () => Promise<CloseChoice>;
  close: () => Promise<void>;
  forget: () => void;
  onError: (message: string) => void;
}): Promise<boolean> {
  const choice = await opts.ask();
  if (choice === 'cancel') return false;
  if (choice === 'keep') return true;
  try {
    await opts.close();
  } catch (e) {
    opts.onError(
      e instanceof ApiError && e.code === 'network'
        ? 'Couldn’t reach the box, so the chat wasn’t deleted. It will still be deleted after 24 h.'
        : `Couldn’t delete the chat: ${e instanceof Error ? e.message : 'unknown error'}. It will still be deleted after 24 h.`,
    );
    return false;
  }
  opts.forget();
  return true;
}

/** The confirm shown when leaving a temporary chat (Android's Alert allows three buttons). */
export function askClose(): Promise<CloseChoice> {
  return new Promise((resolve) => {
    Alert.alert(
      TEMP_COPY.closeTitle,
      `${TEMP_COPY.closeBody}\n\n“${TEMP_COPY.keep}” leaves it on the box until it expires.`,
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve('cancel') },
        { text: TEMP_COPY.keep, onPress: () => resolve('keep') },
        { text: TEMP_COPY.closeConfirm, style: 'destructive', onPress: () => resolve('close') },
      ],
      { cancelable: true, onDismiss: () => resolve('cancel') },
    );
  });
}

/**
 * Guard a temporary chat screen: back (header, gesture, hardware) asks first, and
 * "Close and delete" POSTs /close before the screen goes. Returns `requestClose`
 * for a header Close button (it goes through the same guard).
 */
export function useTemporaryLeave(opts: {
  active: boolean;
  client: Pick<BridgeClient, 'request'> | null;
  sessionId: string;
  forget: () => void;
  onError: (message: string) => void;
}): { requestClose: () => void } {
  // The blocked navigation action, once the user chose to leave: the guard turns off, then it's re-sent.
  const [leaveWith, setLeaveWith] = useState<{ action: unknown } | null>(null);
  const busy = useRef(false);
  const { client, sessionId, forget, onError } = opts;
  usePreventRemove(opts.active && leaveWith === null, ({ data }) => {
    if (busy.current) return;
    busy.current = true;
    void leaveTemporaryChat({
      ask: askClose,
      close: async () => {
        if (!client) throw new ApiError('Not connected', null, 'network');
        await closeTemporaryChat(client, sessionId);
      },
      forget,
      onError,
    }).then((ok) => {
      busy.current = false;
      if (ok) setLeaveWith({ action: data.action });
    });
  });
  const navigation = useNavigation();
  useEffect(() => {
    if (leaveWith) navigation.dispatch(leaveWith.action as Parameters<typeof navigation.dispatch>[0]);
  }, [leaveWith, navigation]);
  const requestClose = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, []);
  return { requestClose };
}

/**
 * Is the open chat temporary? The chat list passes `temporary=1` (+ `expiresAt`); a chat
 * opened another way (a push, the run strip) falls back to the last cached list.
 */
export function temporaryFromParams(
  id: string,
  tempParam: string | undefined,
  expiresParam: string | undefined,
  cached: () => { id: string; temporary?: boolean; expiresAt?: number | null }[] = () => cache.sessions(),
): { temporary: boolean; expiresAt: number | null } {
  if (tempParam === '1') {
    const n = Number(expiresParam);
    return { temporary: true, expiresAt: expiresParam && Number.isFinite(n) ? n : null };
  }
  const hit = cached().find((s) => s.id === id);
  return hit?.temporary === true ? { temporary: true, expiresAt: hit.expiresAt ?? null } : { temporary: false, expiresAt: null };
}

/**
 * W3-A temporary chat UI: the persistent banner, the chat-list option + marking,
 * and the leave guard (back → confirm → POST /close → leave).
 */
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import { ApiError } from '@/lib/api';
import { TEMP_COPY, useTemporaryLeave } from '@/lib/temporary';
import SessionsScreen from '../../app/(tabs)/index';
import { TemporaryBanner } from '../TemporaryBanner';

const mockPush = jest.fn();
const mockDispatch = jest.fn();
let mockPrevent: { active: boolean; cb: ((o: { data: { action: unknown } }) => void) | undefined } = { active: false, cb: undefined };
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    router: { push: (...a: unknown[]) => mockPush(...a), back: jest.fn(), canGoBack: () => true, replace: jest.fn() },
    Stack: { Screen: ({ options }: { options: { headerRight?: () => unknown } }) => options.headerRight?.() ?? null },
    useFocusEffect: (cb: () => void | (() => void)) => useEffect(cb, [cb]),
    useNavigation: () => ({ dispatch: mockDispatch }),
    usePreventRemove: (active: boolean, cb: (o: { data: { action: unknown } }) => void) => {
      mockPrevent = { active, cb };
    },
  };
});
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
jest.mock('expo-sqlite', () => ({ openDatabaseSync: jest.fn() }));
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
const mockForget = jest.fn();
let mockCachedSessions: unknown[] = [];
jest.mock('@/lib/cache', () => ({
  cache: { sessions: () => mockCachedSessions, setSessions: () => {}, forgetSession: (id: string) => mockForget(id) },
}));

const NOW = Math.floor(Date.now() / 1000);
let listData: unknown[] = [];
let createReply: unknown = null;
const mockRequest = jest.fn(async (path: string, init: { method?: string; body?: unknown } = {}) => {
  if (path.startsWith('/sessions?')) return { object: 'list', data: listData, has_more: false };
  if (path === '/sessions' && init.method === 'POST') {
    if (createReply instanceof Error) throw createReply;
    return createReply;
  }
  if (path === '/runs?active=1') return { data: [] };
  if (path.startsWith('/notifications?')) return { data: [], has_more: false };
  throw new ApiError('Not Found', 404, 'not_found');
});
const mockApp = {
  client: { request: mockRequest, createSession: jest.fn(), deleteSession: jest.fn(), renameSession: jest.fn() },
  conn: 'ok',
  reportError: jest.fn(),
  outbox: { dropSession: jest.fn() },
};
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

beforeEach(() => {
  jest.clearAllMocks();
  listData = [{ id: 's1', title: 'Garden plan', source: 'api_server', last_active: NOW - 10 }];
  mockCachedSessions = [];
  createReply = null;
});

describe('banner', () => {
  it('shows the exact copy and the time left', async () => {
    await render(<TemporaryBanner expiresAt={NOW + 5 * 3600} />);
    expect(screen.getByTestId('temporary-banner')).toHaveTextContent(TEMP_COPY.banner, { exact: false });
    expect(screen.getByTestId('temporary-banner')).toHaveTextContent(/deletes in 5 h/);
  });
});

describe('chat list', () => {
  it('"Temporary" creates with {temporary:true} and opens it marked', async () => {
    createReply = { id: 't9', title: null, temporary: true, expires_at: NOW + 86400 };
    await render(<SessionsScreen />);
    await screen.findByText('Garden plan');
    await act(async () => {
      await fireEvent.press(screen.getByTestId('new-temporary-chat'));
    });
    expect(mockRequest).toHaveBeenCalledWith('/sessions', { method: 'POST', body: { temporary: true } });
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/session/[id]',
      params: { id: 't9', title: '', temporary: '1', expiresAt: String(NOW + 86400) },
    });
    expect(mockApp.client.createSession).not.toHaveBeenCalled();
  });

  it('a 501 explains why instead of making an ordinary chat', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    createReply = new ApiError('Bridge error 501', 501, 'http');
    await render(<SessionsScreen />);
    await screen.findByText('Garden plan');
    await act(async () => {
      await fireEvent.press(screen.getByTestId('new-temporary-chat'));
    });
    expect(alert).toHaveBeenCalledWith('Couldn’t start a temporary chat', TEMP_COPY.unsupported);
    expect(mockPush).not.toHaveBeenCalled();
    alert.mockRestore();
  });

  it('temporary rows carry a badge and their expiry; ordinary rows don’t', async () => {
    listData = [...listData, { id: 't1', title: 'Scratch', source: 'api_server', last_active: NOW, temporary: true, expires_at: NOW + 3 * 3600 }];
    await render(<SessionsScreen />);
    await screen.findByText('Scratch');
    expect(screen.getByTestId('row-t1')).toHaveTextContent(/Temporary/);
    expect(screen.getByTestId('row-t1')).toHaveTextContent(/deletes in 3 h/);
    expect(screen.getByTestId('row-s1')).not.toHaveTextContent(/Temporary/);
  });

  it('forgets a cached temporary chat that the box has purged', async () => {
    mockCachedSessions = [{ id: 'old-temp', title: 'x', temporary: true, expiresAt: NOW + 100 }];
    await render(<SessionsScreen />);
    await screen.findByText('Garden plan');
    await waitFor(() => expect(mockForget).toHaveBeenCalledWith('old-temp'));
    expect(mockApp.outbox.dropSession).toHaveBeenCalledWith('old-temp');
    expect(mockForget).not.toHaveBeenCalledWith('s1');
  });
});

describe('leave guard', () => {
  const setup = async (active = true, request = jest.fn(async () => null)) => {
    const forget = jest.fn();
    const onError = jest.fn();
    const hook = await renderHook(() => useTemporaryLeave({ active, client: { request }, sessionId: 't1', forget, onError }));
    return { hook, forget, onError, request };
  };
  const pressInAlert = (label: string) => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, buttons) => {
      buttons?.find((b) => b.text === label)?.onPress?.();
    });
    return alert;
  };

  it('ordinary chats are not guarded', async () => {
    await setup(false);
    expect(mockPrevent.active).toBe(false);
  });

  it('back → "Close and delete" → POST /close, forget, then the blocked action runs', async () => {
    const alert = pressInAlert(TEMP_COPY.closeConfirm);
    const { forget, request } = await setup();
    expect(mockPrevent.active).toBe(true);
    await act(async () => {
      mockPrevent.cb?.({ data: { action: { type: 'GO_BACK' } } });
    });
    await waitFor(() => expect(mockDispatch).toHaveBeenCalledWith({ type: 'GO_BACK' }));
    expect(request).toHaveBeenCalledWith('/sessions/t1/close', { method: 'POST', body: {} });
    expect(forget).toHaveBeenCalled();
    expect(mockPrevent.active).toBe(false);
    alert.mockRestore();
  });

  it('back → Cancel stays and closes nothing', async () => {
    const alert = pressInAlert('Cancel');
    const { request } = await setup();
    await act(async () => {
      mockPrevent.cb?.({ data: { action: { type: 'GO_BACK' } } });
    });
    expect(request).not.toHaveBeenCalled();
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockPrevent.active).toBe(true);
    alert.mockRestore();
  });

  it('back → "Keep for now" leaves without closing', async () => {
    const alert = pressInAlert(TEMP_COPY.keep);
    const { request, forget } = await setup();
    await act(async () => {
      mockPrevent.cb?.({ data: { action: { type: 'GO_BACK' } } });
    });
    await waitFor(() => expect(mockDispatch).toHaveBeenCalled());
    expect(request).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    alert.mockRestore();
  });

  it('close fails: stays on the chat and reports it', async () => {
    const alert = pressInAlert(TEMP_COPY.closeConfirm);
    const failing = jest.fn(async () => {
      throw new ApiError('Bridge error 500', 500, 'http');
    });
    const { onError, forget } = await setup(true, failing);
    await act(async () => {
      mockPrevent.cb?.({ data: { action: { type: 'GO_BACK' } } });
    });
    await waitFor(() => expect(onError).toHaveBeenCalled());
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
    alert.mockRestore();
  });
});

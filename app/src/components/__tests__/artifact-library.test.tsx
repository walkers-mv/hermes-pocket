/**
 * W3b-A Library tabs: Pages / Files / Images / Pinned with thumbnails, pin/unpin
 * (optimistic, reverted on failure), open, offline cache, and the 1.7.0 scan
 * fallback on a bridge without /library.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert, Linking } from 'react-native';
import { ApiError } from '@/lib/api';
import type { Library } from '@/lib/artifacts';
import type { LibraryItem, LibraryTab } from '@/lib/library';
import type { Message } from '@/lib/protocol';
import LibraryScreen from '../../app/artifacts';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({ router: { push: (...a: unknown[]) => mockPush(...a) }, useLocalSearchParams: () => ({}) }));
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
let mockCachedTabs: Partial<Record<LibraryTab, LibraryItem[]>> = {};
let mockCachedLib: Library | null = null;
jest.mock('@/lib/cache', () => ({
  cache: {
    artifactLibrary: () => mockCachedLib,
    setArtifactLibrary: () => {},
    libraryTab: (t: LibraryTab) => mockCachedTabs[t] ?? null,
    setLibraryTab: (t: LibraryTab, items: LibraryItem[]) => {
      mockCachedTabs[t] = items;
    },
  },
}));
let mockApp: { client: unknown; conn: string; reportError: jest.Mock };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const BASE = 'https://box';
const page = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind: 'artifact',
  title: id.replace('.html', ''),
  mime: 'text/html',
  size: 4300,
  created_at: Math.floor(Date.now() / 1000) - 60,
  session_id: 's1',
  url: `/a/${id}/`,
  pinned: false,
  ...extra,
});
const upload = (id: string, mime: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind: 'upload',
  title: `${id}.${mime.split('/')[1]}`,
  mime,
  size: 2048,
  created_at: Math.floor(Date.now() / 1000) - 60,
  session_id: 's1',
  url: `/u/tok/${id}`,
  thumb_url: mime.startsWith('image/') ? `/u/tok/${id}?thumb=1` : undefined,
  pinned: false,
  ...extra,
});

function fakeBridge(data: Record<LibraryTab, unknown[]>, opts: { pinFails?: boolean } = {}) {
  const pins: [string, string][] = [];
  const request = jest.fn(async (path: string, init?: { method?: string }) => {
    const m = /^\/library\?tab=(\w+)/.exec(path);
    if (m) return { items: data[m[1] as LibraryTab], next_cursor: null };
    if (/\/pin$/.test(path)) {
      pins.push([init?.method ?? 'GET', path]);
      if (opts.pinFails) throw new ApiError('Bridge error 500', 500);
      return null;
    }
    throw new Error(`unexpected ${path}`);
  });
  return { client: { baseUrl: BASE, request, listSessions: jest.fn(), messages: jest.fn() }, pins, request };
}

const DATA: Record<LibraryTab, unknown[]> = {
  pages: [page('energy.html'), page('budget.html', { pinned: true })],
  files: [upload('rep', 'application/pdf')],
  images: [upload('cat', 'image/jpeg')],
  pinned: [page('budget.html', { pinned: true })],
};

beforeEach(() => {
  mockCachedTabs = {};
  mockCachedLib = null;
  mockPush.mockClear();
  jest.restoreAllMocks();
});

it('Pages first, then each tab loads its own list; images get thumbnails', async () => {
  const b = fakeBridge(DATA);
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<LibraryScreen />);
  expect(await screen.findByText('energy')).toBeTruthy();
  expect(screen.getAllByText(/Page · 4\.1 KB/)).toHaveLength(2);
  expect(b.request).toHaveBeenCalledWith('/library?tab=pages&limit=50');
  expect(b.request).toHaveBeenCalledTimes(1);

  await fireEvent.press(screen.getByTestId('tab-files'));
  expect(await screen.findByText('rep.pdf')).toBeTruthy();
  expect(screen.getByText(/PDF · 2\.0 KB/)).toBeTruthy();

  await fireEvent.press(screen.getByTestId('tab-images'));
  expect(await screen.findByText('cat.jpeg')).toBeTruthy();
  const thumb = screen.getByTestId('library-thumb');
  expect(thumb.props.source).toEqual({ uri: `${BASE}/u/tok/cat?thumb=1` });

  await fireEvent.press(screen.getByTestId('tab-pinned'));
  expect(await screen.findByText('budget')).toBeTruthy();
  expect(screen.queryByText('energy')).toBeNull();
});

it('pin: optimistic, PUT, and the item shows up in Pinned', async () => {
  const b = fakeBridge({ ...DATA, pinned: [page('budget.html', { pinned: true })] });
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<LibraryScreen />);
  const star = await screen.findByTestId('pin-artifact-energy.html');
  expect(star.props.accessibilityLabel).toBe('Pin energy');
  await fireEvent.press(star);
  await waitFor(() => expect(b.pins).toEqual([['PUT', '/library/artifact/energy.html/pin']]));
  expect(screen.getByTestId('pin-artifact-energy.html').props.accessibilityLabel).toBe('Unpin energy');
});

it('unpin from the Pinned tab removes the row; a failure puts it back', async () => {
  const b = fakeBridge(DATA, { pinFails: true });
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  await render(<LibraryScreen />);
  await screen.findByText('energy');
  await fireEvent.press(screen.getByTestId('tab-pinned'));
  await screen.findByText('budget');
  await act(async () => {
    fireEvent.press(screen.getByTestId('pin-artifact-budget.html'));
  });
  expect(b.pins).toEqual([['DELETE', '/library/artifact/budget.html/pin']]);
  await waitFor(() => expect(alert).toHaveBeenCalledWith('Couldn’t unpin', 'Bridge error 500'));
  expect(screen.getByText('budget')).toBeTruthy();
  expect(screen.getByTestId('pin-artifact-budget.html').props.accessibilityLabel).toBe('Unpin budget');
});

it('open: a page goes to the artifact viewer, a file to its signed link', async () => {
  const b = fakeBridge(DATA);
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
  await render(<LibraryScreen />);
  await fireEvent.press(await screen.findByText('energy'));
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/artifact/[id]', params: { id: 'energy.html' } });
  await fireEvent.press(screen.getByTestId('tab-files'));
  await fireEvent.press(await screen.findByText('rep.pdf'));
  await waitFor(() => expect(open).toHaveBeenCalledWith(`${BASE}/u/tok/rep`));
});

it('offline: shows the cached tab without fetching', async () => {
  mockCachedTabs = { pages: [{ id: 'old.html', kind: 'artifact', title: 'old', mime: 'text/html', size: 10, createdAt: 1, sessionId: null, thumbUrl: null, url: null, pinned: false }] };
  const b = fakeBridge(DATA);
  mockApp = { conn: 'unreachable', reportError: jest.fn(), client: b.client };
  await render(<LibraryScreen />);
  expect(screen.getByText('old')).toBeTruthy();
  expect(screen.getByText(/Saved list/)).toBeTruthy();
  expect(b.request).not.toHaveBeenCalled();
});

it('empty tab explains itself', async () => {
  const b = fakeBridge({ pages: [], files: [], images: [], pinned: [] });
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<LibraryScreen />);
  await fireEvent.press(screen.getByTestId('tab-pinned'));
  expect(await screen.findByText(/Nothing pinned/)).toBeTruthy();
});

it('older bridge without /library: Pages falls back to the chat scan, other tabs say update, no pin', async () => {
  const request = jest.fn(async () => {
    throw new ApiError('Not Found', 404, 'not_found');
  });
  const client = {
    baseUrl: BASE,
    request,
    listSessions: async () => ({ sessions: [{ id: 'a', title: 'Energy', preview: null, source: null, messageCount: 1, startedAt: 20, lastActive: 20 }], hasMore: false }),
    messages: async (): Promise<Message[]> => [
      { id: '1', role: 'assistant', content: '', toolName: null, timestamp: 19, artifacts: [{ id: 'energy.html', name: 'energy.html', kind: 'file', size: 4300, modifiedAt: 19 }] },
    ],
  };
  mockApp = { conn: 'ok', reportError: jest.fn(), client };
  await render(<LibraryScreen />);
  expect(await screen.findByText('energy')).toBeTruthy();
  expect(screen.getByText(/older bridge/)).toBeTruthy();
  expect(screen.queryByTestId('pin-artifact-energy.html')).toBeNull();
  expect(mockApp.reportError).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByTestId('tab-images'));
  expect(await screen.findByTestId('library-unsupported')).toBeTruthy();
});

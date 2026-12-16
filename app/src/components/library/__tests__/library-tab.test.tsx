/**
 * RD Library tab (C2) against a fake bridge: search debounce + min length, the type
 * filter (B7 `types`), the fallback without B7, the agenda strip count, the recent
 * grid's tile kinds (B8 + B9) and its fallback, and the per-type lists.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import LibraryScreen from '../../../app/(tabs)/library';

const mockPush = jest.fn();
jest.mock('expo-router', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { useEffect } = require('react');
  return {
    router: { push: (...a: unknown[]) => mockPush(...a) },
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
    useNavigation: () => ({ setOptions: jest.fn() }),
  };
});
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fetchMock: jest.Mock = require('expo/fetch').fetch;
let mockApp: Record<string, unknown>;
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const notFound = () => json({ detail: 'Not Found' }, 404);

let hasB7: boolean;
let hasB8: boolean;
let recentOverride: unknown = null;
let libraryFails = false;
const seen: string[] = [];

const recent = {
  items: [
    { type: 'artifact', id: 'uptime.html', title: 'Frigate uptime, 7 days', preview: '', preview_text: 'Uptime 99.2% over seven days', updated_at: 300, session_id: 's1' },
    { type: 'artifact', id: 'chart.png', title: 'Camera chart', preview: '', thumb_url: '/a/tok/chart.png', updated_at: 290, mime: 'image/png' },
    { type: 'note', id: 'pg_irrigation', title: 'Irrigation plan', preview: 'Drip lines on the south beds', root: 'home', path: 'garden/irrigation.md', updated_at: 200 },
    { type: 'skill', id: 'ha-lights', title: 'ha-lights', preview: 'Turn Home Assistant lights on and off', updated_at: 100 },
  ],
};

beforeEach(() => {
  mockPush.mockClear();
  seen.length = 0;
  hasB7 = true;
  hasB8 = true;
  recentOverride = null;
  libraryFails = false;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    const path = url.replace('https://box', '');
    seen.push(path);
    if (path.startsWith('/search?')) {
      if (!hasB7) return notFound();
      const types = new URLSearchParams(path.split('?')[1]).get('types')!.split(',');
      const all = [
        { type: 'artifact', id: 'uptime.html', title: 'Frigate uptime', snippet: 'frigate restarts', updated_at: 1 },
        { type: 'note', id: 'pg_frigate', title: 'Frigate setup', snippet: 'frigate config', root: 'home', path: 'frigate.md', updated_at: 2 },
        { type: 'skill', id: 'frigate-ops', title: 'frigate-ops', snippet: 'Restart frigate', updated_at: 3 },
        { type: 'agent', id: 'memory', title: 'Memory', snippet: 'frigate lives on the NAS', updated_at: 4 },
      ];
      return json({ items: all.filter((i) => types.includes(i.type)), truncated: false });
    }
    if (path.startsWith('/library/recent')) return hasB8 ? json(recentOverride ?? recent) : notFound();
    if (path.startsWith('/library?')) {
      if (libraryFails) return json({ error: { code: 'boom', message: 'Library broke' } }, 500);
      return json({
        items: [
          { id: 'uptime.html', kind: 'artifact', title: 'Frigate uptime', mime: 'text/html', created_at: 300, session_id: 's1', url: '/a/t/', pinned: false },
          { id: 'energy.html', kind: 'artifact', title: 'Energy', mime: 'text/html', created_at: 200, url: '/a/t2/', pinned: true },
          { id: 'photo.jpg', kind: 'upload', title: 'Photo', mime: 'image/jpeg', created_at: 100, thumb_url: '/u/t/photo-thumb.jpg', url: '/u/t/photo.jpg', pinned: false },
        ],
        next_cursor: null,
      });
    }
    if (path.startsWith('/wiki/tasks?')) return json({ items: [
      { key: 'tk_0123456789abcdef', page_id: 'pg_a', page_title: 'Chores', text: 'Water the beds', done: false, date: '2026-12-15' },
      { key: 'tk_1123456789abcdef', page_id: 'pg_a', page_title: 'Chores', text: 'Call the vet', done: false, date: '2026-12-15' },
    ] });
    if (path.startsWith('/wiki/search?')) return json({ items: [{ id: 'pg_frigate', root: 'home', title: 'Frigate setup', path: 'frigate.md', snippet: 'frigate config' }] });
    if (path === '/wiki/roots') return json({ items: [{ id: 'home', title: 'Home', scope: 'personal', writable: true }] });
    if (path === '/agent/skills') return json({ object: 'list', data: [{ name: 'frigate-ops', description: 'Restart frigate', category: 'ops' }, { name: 'ha-lights', description: 'Lights' }] });
    if (path === '/agent/memory') return json({ memory: { text: 'The NVR (frigate) lives on the NAS.', mtime: 5 }, user: { text: 'Likes tea', mtime: 5 }, persona: null });
    return notFound();
  });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { BridgeClient } = require('@/lib/api');
  mockApp = { creds: { baseUrl: 'https://box', token: 'tok' }, client: new BridgeClient('https://box', 'tok'), health: null, conn: 'ok', reportError: jest.fn() };
});

afterEach(() => jest.useRealTimers());

const searches = () => seen.filter((p) => p.startsWith('/search?') || p.startsWith('/wiki/search?'));

describe('Library tab', () => {
  it('All: agenda strip with today’s count, then the recent grid with each tile kind', async () => {
    await render(<LibraryScreen />);
    await waitFor(() => expect(screen.getByTestId('library-agenda-text').props.children).toBe('Agenda · 2 due today'));
    expect(seen.some((p) => /^\/wiki\/tasks\?from=\d{4}-\d\d-\d\d&to=\d{4}-\d\d-\d\d&open=1$/.test(p))).toBe(true);
    await waitFor(() => expect(screen.getByTestId('library-recent')).toBeTruthy());
    // B9 text preview, image thumbnail, note preview + root/path, skill description.
    expect(within(screen.getByTestId('tile-preview-uptime.html')).getByText('Uptime 99.2% over seven days')).toBeTruthy();
    expect(screen.getByTestId('tile-thumb-chart.png').props.source).toEqual({ uri: 'https://box/a/tok/chart.png' });
    const note = screen.getByTestId('tile-note-pg_irrigation');
    expect(within(note).getByText('Drip lines on the south beds')).toBeTruthy();
    expect(within(note).getByText(/^home\/garden\/ · edited/)).toBeTruthy();
    expect(within(screen.getByTestId('tile-skill-ha-lights')).getByText('Turn Home Assistant lights on and off')).toBeTruthy();
    // Newest first.
    const order = within(screen.getByTestId('library-recent')).getAllByTestId(/^tile-(artifact|note|skill)-[^-]+(-[^-]+)?$/).map((n) => n.props.testID);
    expect(order).toEqual(['tile-artifact-uptime.html', 'tile-artifact-chart.png', 'tile-note-pg_irrigation', 'tile-skill-ha-lights']);
    expect(screen.queryByTestId('library-recent-partial')).toBeNull();

    await fireEvent.press(screen.getByTestId('library-agenda'));
    expect(mockPush).toHaveBeenLastCalledWith('/wiki/agenda');
    await fireEvent.press(screen.getByTestId('tile-note-pg_irrigation'));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/wiki/[id]', params: { id: 'pg_irrigation' } });
    await fireEvent.press(screen.getByTestId('tile-artifact-uptime.html'));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/artifact/[id]', params: { id: 'uptime.html' } });
    for (const [id, href] of [['library-artifacts', '/artifacts'], ['library-wiki', '/wiki'], ['library-skills', '/agent/skills'], ['library-agent', '/agent']]) {
      await fireEvent.press(screen.getByTestId(id));
      expect(mockPush).toHaveBeenLastCalledWith(href);
    }
  });

  it('recent without B8: artifacts from /library with a hint', async () => {
    hasB8 = false;
    await render(<LibraryScreen />);
    await waitFor(() => expect(screen.getByTestId('library-recent-partial')).toBeTruthy());
    expect(screen.getByTestId('tile-artifact-uptime.html')).toBeTruthy();
    expect(screen.queryByTestId('tile-note-pg_irrigation')).toBeNull();
  });

  it('search: debounced 300 ms, needs 2 characters, one request for the last query', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    await render(<LibraryScreen />);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    await fireEvent.changeText(screen.getByTestId('library-search'), 'f');
    expect(screen.getByText('Type at least 2 characters.')).toBeTruthy();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(400);
    });
    expect(searches()).toEqual([]);
    await fireEvent.changeText(screen.getByTestId('library-search'), 'fr');
    await fireEvent.changeText(screen.getByTestId('library-search'), 'fri');
    await act(async () => {
      await jest.advanceTimersByTimeAsync(299);
    });
    expect(searches()).toEqual([]);
    expect(screen.getByTestId('library-searching')).toBeTruthy();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5);
    });
    expect(searches()).toEqual(['/search?q=fri&types=artifact,note,skill,agent&limit=50']);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    const rows = within(screen.getByTestId('library-results')).getAllByTestId(/^entry-/).map((n) => n.props.testID);
    expect(rows).toEqual(['entry-artifact-uptime.html', 'entry-note-pg_frigate', 'entry-skill-frigate-ops', 'entry-agent-memory']);
  });

  it('search: a type chip narrows the query (types=) and the results; results open their screens', async () => {
    await render(<LibraryScreen />);
    await fireEvent.changeText(screen.getByTestId('library-search'), 'frigate');
    await waitFor(() => expect(screen.getByTestId('library-results')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('library-chip-note'));
    await waitFor(() => expect(searches()).toContain('/search?q=frigate&types=note&limit=50'));
    await waitFor(() => expect(within(screen.getByTestId('library-results')).getAllByTestId(/^entry-/)).toHaveLength(1));
    await fireEvent.press(screen.getByTestId('entry-note-pg_frigate'));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/wiki/[id]', params: { id: 'pg_frigate' } });
    await fireEvent.press(screen.getByTestId('library-chip-agent'));
    await waitFor(() => expect(screen.getByTestId('entry-agent-memory')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('entry-agent-memory'));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/agent/doc', params: { which: 'memory' } });
  });

  it('search without B7: wiki search + client-side match of library, skills and agent docs', async () => {
    hasB7 = false;
    await render(<LibraryScreen />);
    await fireEvent.changeText(screen.getByTestId('library-search'), 'frigate');
    await waitFor(() => expect(screen.getByTestId('library-search-fallback')).toBeTruthy());
    const rows = within(screen.getByTestId('library-results')).getAllByTestId(/^entry-/).map((n) => n.props.testID);
    expect(rows).toEqual(['entry-note-pg_frigate', 'entry-artifact-uptime.html', 'entry-skill-frigate-ops', 'entry-agent-memory']);
    expect(seen).toContain('/wiki/search?q=frigate&limit=50');
    // A second query doesn't re-ask B7 or reload the sources.
    await fireEvent.changeText(screen.getByTestId('library-search'), 'energy');
    await waitFor(() => expect(screen.getByTestId('entry-artifact-energy.html')).toBeTruthy());
    expect(seen.filter((p) => p.startsWith('/search?'))).toHaveLength(1);
    expect(seen.filter((p) => p === '/agent/memory')).toHaveLength(1);
  });

  it('type lists without a query: artifacts (+ All artifacts), notes roots, skills, agent docs', async () => {
    await render(<LibraryScreen />);
    await fireEvent.press(screen.getByTestId('library-chip-artifact'));
    await waitFor(() => expect(screen.getByTestId('library-item-energy.html')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('library-art-pinned'));
    await waitFor(() => expect(seen.some((p) => p.startsWith('/library?tab=pinned'))).toBe(true));
    await fireEvent.press(screen.getByTestId('library-artifacts'));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/artifacts', params: { tab: 'pinned' } });

    await fireEvent.press(screen.getByTestId('library-chip-note'));
    await waitFor(() => expect(screen.getByTestId('library-root-home')).toBeTruthy());
    expect(screen.getByTestId('library-agenda')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('library-root-home'));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/wiki', params: { root: 'home' } });

    await fireEvent.press(screen.getByTestId('library-chip-skill'));
    await waitFor(() => expect(screen.getByTestId('library-skill-ha-lights')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('library-chip-agent'));
    await fireEvent.press(screen.getByTestId('library-doc-user'));
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/agent/doc', params: { which: 'user' } });
    await fireEvent.press(screen.getByTestId('library-agent'));
    expect(mockPush).toHaveBeenLastCalledWith('/agent');
  });
  it('offline: search, artifacts and skills say so instead of spinning', async () => {
    mockApp.conn = 'unreachable';
    await render(<LibraryScreen />);
    await fireEvent.changeText(screen.getByTestId('library-search'), 'frigate');
    expect(screen.getByTestId('library-search-offline')).toBeTruthy();
    expect(screen.queryByTestId('library-searching')).toBeNull();
    await fireEvent.changeText(screen.getByTestId('library-search'), '');
    await fireEvent.press(screen.getByTestId('library-chip-artifact'));
    expect(screen.getByTestId('library-artifacts-offline')).toBeTruthy();
    expect(screen.getByTestId('library-artifacts')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('library-chip-skill'));
    expect(screen.getByTestId('library-skills-offline')).toBeTruthy();
    expect(seen).toEqual([]);
  });

  it('B8 artifact tile uses `preview` when preview_text is absent', async () => {
    recentOverride = { items: [{ type: 'artifact', id: 'notes.html', title: 'Notes page', preview: 'Plain words from the page', updated_at: 9 }] };
    await render(<LibraryScreen />);
    await waitFor(() => expect(within(screen.getByTestId('tile-preview-notes.html')).getByText('Plain words from the page')).toBeTruthy());
  });

  it('artifacts: image rows get a thumbnail; a failed load offers Retry', async () => {
    await render(<LibraryScreen />);
    await fireEvent.press(screen.getByTestId('library-chip-artifact'));
    await waitFor(() => expect(screen.getByTestId('library-item-photo.jpg-thumb')).toBeTruthy());
    expect(screen.queryByTestId('library-item-energy.html-thumb')).toBeNull();
    libraryFails = true;
    await fireEvent.press(screen.getByTestId('library-art-files'));
    await waitFor(() => expect(screen.getByTestId('library-artifacts-error')).toBeTruthy());
    libraryFails = false;
    await fireEvent.press(screen.getByTestId('library-artifacts-error-retry'));
    await waitFor(() => expect(screen.getByTestId('library-item-energy.html')).toBeTruthy());
  });
});

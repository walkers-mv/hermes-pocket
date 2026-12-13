/**
 * W1-A6 editor + autosave (fake timers): dirty on typing, one PUT after 1.5 s
 * idle with the current etag, the new etag kept, leaving flushes, a failed save
 * keeps the text and offers retry, 409 → "Changed on the box" with Load theirs /
 * Keep mine / Copy mine, never a silent overwrite. Plus the toolbar.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import { parseRoots } from '@/lib/wiki';
import { wikiCache } from '@/lib/wikiCache';
import WikiPageScreen from '../../app/wiki/[id]';

const SECRET = 'SECRET_TEXT_body';
const mockPush = jest.fn();
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => {
  const { View } = jest.requireActual('react-native');
  return {
    router: { push: (...a: unknown[]) => mockPush(...a) },
    useLocalSearchParams: () => mockParams,
    Stack: {
      Screen: ({ options }: { options?: { title?: string; headerRight?: () => unknown } }) => (
        <View testID="header" accessibilityLabel={options?.title}>
          {options?.headerRight?.() as never}
        </View>
      ),
    },
  };
});
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
// marked's ESM build doesn't load in jest (the other suites mock it too). This
// stand-in renders plain text and sends [label](href) through renderer.link(),
// so the wiki renderer's link handling is what's under test.
jest.mock('react-native-marked', () => {
  const { Text } = jest.requireActual('react-native');
  class Renderer {
    private n = 0;
    getKey() {
      this.n += 1;
      return `k${this.n}`;
    }
  }
  const useMarkdown = (value: string, opts: { renderer: { link: (c: string, h: string) => unknown; getKey: () => string } }) => {
    const out: unknown[] = [];
    let at = 0;
    const re = /\[([^\]]+)\]\(([^)]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(value))) {
      if (m.index > at) out.push(<Text key={opts.renderer.getKey()}>{value.slice(at, m.index)}</Text>);
      out.push(opts.renderer.link(m[1], m[2]));
      at = m.index + m[0].length;
    }
    if (at < value.length) out.push(<Text key={opts.renderer.getKey()}>{value.slice(at)}</Text>);
    return out;
  };
  return { __esModule: true, Renderer, useMarkdown };
});
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));
jest.mock('@/components/ConnectionBanner', () => ({ ConnectionBanner: () => null }));
const mockStore = new Map<string, unknown>();
jest.mock('@/lib/cache', () => ({
  cache: {
    wiki: (k: string) => (mockStore.has(k) ? JSON.parse(JSON.stringify(mockStore.get(k))) : null),
    setWiki: (k: string, v: unknown) => mockStore.set(k, JSON.parse(JSON.stringify(v))),
    forgetWiki: (k: string) => mockStore.delete(k),
  },
}));
let mockApp: { client: unknown; conn: string; reportError: jest.Mock };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const BODY = `Intro ${SECRET}\n\nSee [[garden]] and [[Nowhere]].\n\n- [ ] Service due @2026-12-10\n- [x] Bleed radiators\n`;
const PAGE = { id: 'pg_boiler', title: 'Boiler', parent_id: 'pg_house', root: 'notes', body: BODY, etag: 'e1', path: 'house/boiler.md', writable: true, updated_at: 1764316800 };
const TREE = {
  root: 'notes',
  writable: true,
  items: [{ id: 'pg_house', title: 'House', path: 'house.md', children: [{ id: 'pg_boiler', title: 'Boiler', path: 'house/boiler.md' }, { id: 'pg_garden', title: 'Garden', path: 'house/garden.md' }] }],
};


type Reply = (body: string, etag: string) => unknown;
function fakeBridge(replies: Reply[] = []) {
  const puts: { body: string; etag: string }[] = [];
  let current = { ...PAGE };
  const request = jest.fn(async (path: string, init?: any) => {
    if (path.startsWith('/wiki/tree')) return TREE;
    if (!init?.method) return current;
    if (init.method === 'PUT') {
      const etag = init.headers['If-Match'];
      puts.push({ body: init.body.body, etag });
      const r = replies.shift();
      if (r) return r(init.body.body, etag);
      current = { ...current, body: init.body.body, etag: `e${puts.length + 1}` };
      return current;
    }
    throw new Error(`unexpected ${path}`);
  });
  return { client: { baseUrl: 'https://box', request, createSession: jest.fn() }, puts, request, setCurrent: (p: typeof PAGE) => (current = p) };
}

let spies: jest.SpyInstance[] = [];
beforeEach(() => {
  jest.useFakeTimers();
  mockStore.clear();
  mockParams = { id: 'pg_boiler', edit: '1' };
  wikiCache.setRoots(parseRoots({ items: [{ id: 'notes', title: 'Notes', writable: true }] }));
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => jest.spyOn(console, k));
});
afterEach(() => {
  expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain(SECRET);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const input = () => screen.getByLabelText('Page text');
const type = async (text: string) => {
  await fireEvent.changeText(input(), text);
};
const idle = async (ms = 1500) => {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
};
const status = () => screen.getByTestId('wiki-save-status');

async function open(b: ReturnType<typeof fakeBridge>) {
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<WikiPageScreen />);
  await act(async () => {
    await jest.advanceTimersByTimeAsync(0);
  });
  expect(input().props.value).toBe(BODY);
}

it('typing marks dirty; 1.5 s idle → exactly one PUT with the etag; the new etag is used next', async () => {
  const b = fakeBridge();
  await open(b);
  await type(`${BODY}more ${SECRET}`);
  expect(status()).toHaveTextContent('Editing…');
  await idle(1000);
  await type(`${BODY}more ${SECRET}!`);
  await idle(1000);
  expect(b.puts).toHaveLength(0); // idle restarts on every keystroke
  await idle(500);
  expect(b.puts).toEqual([{ body: `${BODY}more ${SECRET}!`, etag: 'e1' }]);
  expect(status()).toHaveTextContent('Saved');
  await type(`${BODY}again`);
  await idle();
  expect(b.puts[1]).toEqual({ body: `${BODY}again`, etag: 'e2' });
  expect(b.puts).toHaveLength(2);
});

it('leaving the screen flushes a pending save', async () => {
  const b = fakeBridge();
  const { Pressable, Text } = jest.requireActual('react-native');
  const { useState } = jest.requireActual('react');
  // Leave by unmounting the screen inside a host (a manual unmount() breaks RNTL's screen for later tests).
  function Host() {
    const [shown, setShown] = useState(true);
    return shown ? (
      <>
        <Pressable onPress={() => setShown(false)} accessibilityRole="button">
          <Text>leave</Text>
        </Pressable>
        <WikiPageScreen />
      </>
    ) : null;
  }
  mockApp = { conn: 'ok', reportError: jest.fn(), client: b.client };
  await render(<Host />);
  await idle(0);
  await type('left in a hurry');
  await fireEvent.press(screen.getByText('leave'));
  await idle(0);
  expect(b.puts).toEqual([{ body: 'left in a hurry', etag: 'e1' }]);
});

it('Done flushes and returns to view mode', async () => {
  const b = fakeBridge();
  await open(b);
  await type('done now');
  await fireEvent.press(screen.getByTestId('wiki-done'));
  await idle(0);
  expect(b.puts).toEqual([{ body: 'done now', etag: 'e1' }]);
  expect(screen.queryByLabelText('Page text')).toBeNull();
  expect(screen.getByText('done now')).toBeTruthy();
});

it('a failed save says "Not saved, retry", keeps the text, and retry PUTs again', async () => {
  const b = fakeBridge([
    () => {
      throw new Error('Network request failed');
    },
  ]);
  await open(b);
  await type('keep me');
  await idle();
  expect(status()).toHaveTextContent(/^Not saved \(Network request failed\), retry$/);
  expect(input().props.value).toBe('keep me');
  await fireEvent.press(status());
  await idle(0);
  expect(b.puts.map((p) => p.body)).toEqual(['keep me', 'keep me']);
  expect(status()).toHaveTextContent('Saved');
});

const stale = () => {
  const { ApiError } = jest.requireActual('@/lib/api');
  throw new ApiError('stale', 409, 'http', { code: 'stale' });
};

it('409 → "Changed on the box"; Load theirs discards local and stops autosave', async () => {
  const b = fakeBridge([stale]);
  await open(b);
  b.setCurrent({ ...PAGE, body: 'theirs', etag: 'e9' });
  await type('mine');
  await idle();
  expect(screen.getByRole('header', { name: 'Changed on the box' })).toBeTruthy();
  expect(status()).toHaveTextContent('Changed on the box, tap to choose');
  expect(input().props.value).toBe('mine'); // nothing lost yet
  await type('mine, still typing');
  await idle(5000);
  expect(b.puts).toHaveLength(1); // no autosave over a conflict
  await fireEvent.press(screen.getByText('Load theirs'));
  expect(input().props.value).toBe('theirs');
  expect(screen.queryByText('Keep mine')).toBeNull();
  await type('theirs + edit');
  await idle();
  expect(b.puts[1]).toEqual({ body: 'theirs + edit', etag: 'e9' });
});

it('409 → Keep mine re-PUTs my text with the fresh etag', async () => {
  const b = fakeBridge([stale]);
  await open(b);
  b.setCurrent({ ...PAGE, body: 'theirs', etag: 'e9' });
  await type('mine');
  await idle();
  await fireEvent.press(screen.getByText('Keep mine'));
  await idle(0);
  expect(b.puts).toEqual([
    { body: 'mine', etag: 'e1' },
    { body: 'mine', etag: 'e9' },
  ]);
  expect(status()).toHaveTextContent('Saved');
});

it('409 → Copy mine puts my text on the clipboard and keeps the sheet open', async () => {
  const b = fakeBridge([stale]);
  await open(b);
  b.setCurrent({ ...PAGE, body: 'theirs', etag: 'e9' });
  await type(`mine ${SECRET}`);
  await idle();
  await fireEvent.press(screen.getByText('Copy mine'));
  await idle(0);
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith(`mine ${SECRET}`);
  expect(screen.getByText('Copied')).toBeTruthy();
  expect(screen.getByText('Keep mine')).toBeTruthy();
});

it('toolbar: Bold on a selection, Remind on the caret line', async () => {
  const b = fakeBridge();
  await open(b);
  await type('Buy filters');
  await fireEvent(input(), 'selectionChange', { nativeEvent: { selection: { start: 4, end: 11 } } });
  await fireEvent.press(screen.getByLabelText('Bold'));
  expect(input().props.value).toBe('Buy **filters**');
  expect(input().props.selection).toEqual({ start: 6, end: 13 });
  await fireEvent(input(), 'selectionChange', { nativeEvent: { selection: { start: 2, end: 2 } } });
  await fireEvent.press(screen.getByLabelText('Remind me'));
  expect(input().props.value).toMatch(/^- \[ \] Buy \*\*filters\*\* @\d{4}-\d{2}-\d{2} 09:00$/);
});

it('409 → Done hides the sheet without choosing; autosave stays off; the status reopens it', async () => {
  const b = fakeBridge([stale]);
  await open(b);
  b.setCurrent({ ...PAGE, body: 'theirs', etag: 'e9' });
  await type('mine');
  await idle();
  await fireEvent.press(screen.getAllByText('Done').at(-1)!); // the sheet's Done (the header has one too)
  expect(screen.queryByText('Keep mine')).toBeNull();
  await type('mine 2');
  await idle(5000);
  expect(b.puts).toHaveLength(1);
  expect(input().props.value).toBe('mine 2');
  await fireEvent.press(status());
  expect(screen.getByText('Keep mine')).toBeTruthy();
  await fireEvent.press(screen.getByText('Keep mine'));
  await idle(0);
  expect(b.puts[1]).toEqual({ body: 'mine 2', etag: 'e9' });
});

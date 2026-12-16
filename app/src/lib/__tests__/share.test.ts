/** W3b-A share intents (text / link / image / file), the one-time hand-off, new vs continue, shortcuts. */
import {
  chatParamsForShare,
  lastChat,
  MAX_SHARED_TEXT,
  openChatFromEntry,
  payloadFromIntent,
  peekShare,
  routeForEntryPath,
  SHORTCUTS,
  stashShare,
  takeShare,
} from '../share';
import { redirectSystemPath } from '../../app/+native-intent';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const plugin = require('../../../plugins/withAndroidShortcuts');

describe('payloadFromIntent', () => {
  it('text', () => {
    expect(payloadFromIntent({ text: '  remember the milk ', webUrl: null, files: null })).toEqual({ kind: 'text', text: 'remember the milk', files: [] });
  });
  it('link, with the page title prepended once', () => {
    expect(payloadFromIntent({ text: 'https://ex.com/a', webUrl: 'https://ex.com/a', meta: { title: 'A page' } })).toEqual({
      kind: 'link',
      text: 'A page\nhttps://ex.com/a',
      files: [],
    });
    expect(payloadFromIntent({ text: 'A page https://ex.com/a', webUrl: 'https://ex.com/a', meta: { title: 'A page' } })?.text).toBe('A page https://ex.com/a');
    expect(payloadFromIntent({ text: null, webUrl: 'https://ex.com/b' })).toEqual({ kind: 'link', text: 'https://ex.com/b', files: [] });
  });
  it('images', () => {
    const p = payloadFromIntent({
      files: [
        { path: 'file:///cache/a.jpg', mimeType: 'image/jpeg', fileName: 'a.jpg', size: 10 },
        { path: 'file:///cache/b', mimeType: 'image/png', fileName: null, size: null },
      ],
    });
    expect(p?.kind).toBe('image');
    expect(p?.files).toEqual([
      { uri: 'file:///cache/a.jpg', name: 'a.jpg', mime: 'image/jpeg', size: 10, source: 'file' },
      { uri: 'file:///cache/b', name: 'shared-2.png', mime: 'image/png', size: null, source: 'file' },
    ]);
  });
  it('files (mixed or non-image), and paths that are missing are dropped', () => {
    const p = payloadFromIntent({ files: [{ path: 'file:///cache/r.pdf', mimeType: 'application/pdf', fileName: 'r.pdf', size: 5 }, { path: null }] });
    expect(p?.kind).toBe('file');
    expect(p?.files).toHaveLength(1);
  });
  it('nothing usable → null; huge text is capped', () => {
    expect(payloadFromIntent(null)).toBeNull();
    expect(payloadFromIntent({ text: '   ', files: [] })).toBeNull();
    expect(payloadFromIntent({ text: 'x'.repeat(MAX_SHARED_TEXT + 5) })?.text).toHaveLength(MAX_SHARED_TEXT);
  });
});

it('the hand-off is one-time and keeps only the newest share', () => {
  const a = stashShare({ kind: 'text', text: 'a', files: [] });
  const b = stashShare({ kind: 'text', text: 'b', files: [] });
  expect(peekShare(a)).toBeNull();
  expect(takeShare(b)?.text).toBe('b');
  expect(takeShare(b)).toBeNull();
  expect(takeShare(undefined)).toBeNull();
});

it('only the key travels in the route', () => {
  expect(chatParamsForShare({ id: 's1', title: null }, 'k')).toEqual({ id: 's1', title: '', share: 'k' });
});

it('continue offers the most recent non-temporary, non-archived chat', () => {
  const s = (id: string, lastActive: number | null, extra = {}) => ({ id, title: id, preview: null, source: null, messageCount: 1, startedAt: null, lastActive, ...extra });
  expect(lastChat([s('a', 10), s('b', 30, { temporary: true }), s('c', 20), s('d', 40, { archived: true })])?.id).toBe('c');
  expect(lastChat([])).toBeNull();
});

it('entry screens put the chat list underneath on a cold start', () => {
  const calls: unknown[] = [];
  const r = (back: boolean) => ({ canGoBack: () => back, replace: (h: unknown) => calls.push(['replace', h]), push: (h: unknown) => calls.push(['push', h]) });
  openChatFromEntry(r(true), { id: 's' });
  openChatFromEntry(r(false), { id: 't' });
  expect(calls).toEqual([
    ['replace', { pathname: '/session/[id]', params: { id: 's' } }],
    ['replace', '/'],
    ['push', { pathname: '/session/[id]', params: { id: 't' } }],
  ]);
});

describe('shortcuts', () => {
  it('map to screens; unknown names go home; other paths are not ours', () => {
    expect(routeForEntryPath('hermes://shortcut/new')).toBe('/start?kind=new');
    expect(routeForEntryPath('/shortcut/temporary')).toBe('/start?kind=temporary');
    expect(routeForEntryPath('shortcut/inbox')).toBe('/inbox');
    expect(routeForEntryPath('hermes://shortcut/scheduled')).toBe('/jobs');
    expect(routeForEntryPath('hermes://shortcut/rm-rf')).toBe('/');
    // RD shell: the Work tab, and the launcher lane's screen (with voice=1 for the mic).
    expect(routeForEntryPath('hermes://shortcut/work')).toBe('/work');
    expect(routeForEntryPath('hermes://shortcut/launcher')).toBe('/launcher');
    expect(routeForEntryPath('hermes://shortcut/voice')).toBe('/launcher?voice=1');
    expect(routeForEntryPath('hermes://shortcut/voice?x=1')).toBe('/launcher?voice=1');
    expect(routeForEntryPath('hermes://session/abc')).toBeNull();
  });
  it('+native-intent: shortcuts first, notification links unchanged', () => {
    expect(redirectSystemPath({ path: 'hermes://shortcut/new', initial: true })).toBe('/start?kind=new');
    expect(redirectSystemPath({ path: 'hermes://session/abc_1', initial: true })).toBe('/session/abc_1');
    expect(redirectSystemPath({ path: 'hermes://inbox/x', initial: false })).toBe('/');
  });
  it('the config plugin declares the same shortcuts', () => {
    expect(plugin.SHORTCUTS.map((s: { id: string; label: string; path: string }) => [s.id, s.label, s.path])).toEqual(
      SHORTCUTS.map((s) => [s.id, s.label, s.path]),
    );
    const xml: string = plugin.shortcutsXml('io.github.walkersmv.hermes', 'hermes');
    for (const s of SHORTCUTS) {
      expect(xml).toContain(`android:data="hermes://${s.path}"`);
      expect(routeForEntryPath(`hermes://${s.path}`)).not.toBe('/');
    }
    expect(xml).toContain('android:targetClass="io.github.walkersmv.hermes.MainActivity"');
  });
});

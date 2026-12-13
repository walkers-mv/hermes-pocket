/**
 * The one way the app opens a link that came from content (agent replies, inbox
 * items, wiki pages, Markdown images): APP-01/APP-02.
 *
 * - Only http:, https: and mailto: are ever opened. Every other scheme
 *   (hermes://, intent:, tel:, sms:, market:, file:, javascript:, other apps'
 *   deep links) is ignored: the visible link text can say anything, so a tap
 *   must not reach another app or one of our own screens.
 * - Before anything opens, a dialog shows the real destination (the full host,
 *   or the mail address), since `[Open report](https://elsewhere)` hides it.
 *
 * Never logs: links are content.
 */
import { Alert, Linking } from 'react-native';

export type SafeLink =
  | { kind: 'web'; url: string; host: string }
  | { kind: 'mail'; url: string; address: string };

/** Pure: what a content link is, or null when it must not be opened. */
export function classifyLink(raw: unknown): SafeLink | null {
  if (typeof raw !== 'string') return null;
  const url = raw.trim();
  // Control characters and whitespace inside a URL are a spoofing trick; refuse them.
  if (!url || /[\x00-\x20\x7f]/.test(url)) return null;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase();
  if (scheme === 'mailto') {
    const address = url.slice('mailto:'.length).split('?')[0];
    let decoded: string;
    try {
      decoded = decodeURIComponent(address);
    } catch {
      return null;
    }
    return /^[^@\s]+@[^@\s]+$/.test(decoded) ? { kind: 'mail', url, address: decoded } : null;
  }
  if (scheme !== 'http' && scheme !== 'https') return null;
  const host = hostOf(url);
  return host ? { kind: 'web', url, host } : null;
}

/** The host (with any non-default port) of an http(s) URL, lower-cased; null if it has none. */
export function hostOf(url: string): string | null {
  const m = /^https?:\/\/([^/?#]*)/i.exec(url.trim());
  if (!m) return null;
  // Drop userinfo: "https://bridge@elsewhere" goes to elsewhere, so show that.
  const authority = m[1].slice(m[1].lastIndexOf('@') + 1).toLowerCase();
  if (!authority || authority.startsWith(':')) return null;
  return authority;
}

type Deps = {
  confirm: (title: string, message: string, onOk: () => void) => void;
  open: (url: string) => Promise<unknown>;
};

const defaultDeps: Deps = {
  confirm: (title, message, onOk) =>
    Alert.alert(title, message, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Open', onPress: onOk },
    ]),
  open: (url) => Linking.openURL(url),
};

/**
 * Open a content link after the user confirms the destination. Returns false
 * (and does nothing) for a link that isn't allowed.
 */
export function openSafeLink(raw: unknown, deps: Deps = defaultDeps): boolean {
  const link = classifyLink(raw);
  if (!link) return false;
  const [title, message] =
    link.kind === 'web'
      ? ['Open link?', `This opens ${link.host} in your browser.\n\n${link.url}`]
      : ['Write an email?', `This opens your mail app to write to ${link.address}.`];
  deps.confirm(title, message, () => void deps.open(link.url).catch(() => {}));
  return true;
}

/** Label for an image that is not loaded: "Image: host" (or "Image" when the URL has no host). */
export function imagePlaceholderLabel(uri: string, alt?: string): string {
  const host = hostOf(uri);
  const what = alt?.trim() ? `Image “${alt.trim().slice(0, 60)}”` : 'Image';
  return host ? `${what} · ${host}` : what;
}

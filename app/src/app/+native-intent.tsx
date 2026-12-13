import { routeForSystemPath } from '@/lib/push';
import { routeForEntryPath } from '@/lib/share';
import { routeForWikiPath } from '@/lib/wiki';

/**
 * Notification taps arrive as hermes://session/<id> or hermes://inbox/<event_id>;
 * icon shortcuts as hermes://shortcut/<name> (W3b); wiki pages as
 * hermes://wiki/<page id> (W1-A5). Everything else, and every bad id, goes
 * home (APP-03: an allowlist, query params dropped). /start, which shortcuts
 * reach, waits for a tap before it creates anything.
 */
export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  try {
    return routeForWikiPath(path) ?? routeForEntryPath(path) ?? routeForSystemPath(path);
  } catch {
    return '/';
  }
}

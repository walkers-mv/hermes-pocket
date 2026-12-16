/**
 * RD chats: everything the Chats tab's Pulse header needs, from one hook.
 *   - usePulse (C3, one shared 10 s poll) when the bridge has B1.
 *   - Older bridge (`unsupported`): the old run strip's poll (`useActiveRuns`) and one
 *     B2 `GET /approvals` per focus / refresh ('unsupported' → Needs you hidden).
 * Only one of the two polls runs at a time. Answered approvals are hidden at once,
 * then the Pulse is refreshed so the server agrees.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useInboxClient } from '@/components/inbox/useInboxClient';
import { useApp } from '@/lib/AppContext';
import type { InboxItem } from '@/lib/inbox';
import { fetchApprovals, type ApprovalCardModel } from '@/lib/approvals';
import { useActiveRuns, type ActiveRun, type ChatListApi } from '@/lib/chatlist';
import { usePulse } from '@/lib/pulse';
import { buildPulseView, type PulseView } from './model';

export function useHomePulse(
  api: ChatListApi | null,
  live: boolean,
  titleOf: (sessionId: string) => string | null,
): {
  view: PulseView;
  /** Runs the screen should watch for "finished → reload the list" (either source). */
  runIds: string[];
  /** Older bridge: show the "Update the bridge" hint and the old run strip. */
  fallback: boolean;
  /** Fallback only: the raw `/runs?active=1` rows for the old RunStrip. */
  activeRuns: ActiveRun[];
  refresh(): Promise<void>;
  /** An approval card succeeded: drop it now, refresh the Pulse. */
  answered(approvalId: string): void;
  /** Today: dismiss a card (hidden now; put back if the bridge refuses). */
  dismissToday(item: InboxItem): void;
  /** Today: a card was opened, mark it read. */
  openedToday(item: InboxItem): void;
} {
  const { client, reportError } = useApp();
  const { pulse, unsupported, refresh: refreshPulse } = usePulse(live);
  const { runs, refresh: refreshRuns } = useActiveRuns(api, live && unsupported);
  const [approvals, setApprovals] = useState<ApprovalCardModel[] | 'unsupported' | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const inbox = useInboxClient();
  const [hiddenToday, setHiddenToday] = useState<ReadonlySet<string>>(() => new Set());
  const [readToday, setReadToday] = useState<ReadonlySet<string>>(() => new Set());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // B2 said 'unsupported' once: never ask again on this screen.
  const noB2 = useRef(false);
  const loadApprovals = useCallback(async () => {
    if (!client || noB2.current) return;
    try {
      const a = await fetchApprovals(client);
      if (a === 'unsupported') noB2.current = true;
      if (mounted.current) setApprovals(a);
    } catch (e) {
      reportError(e);
    }
  }, [client, reportError]);

  // Fallback Needs you: once per focus (B2 is cheap, but this is the degraded path).
  useEffect(() => {
    if (!live || !unsupported) return;
    const t = setTimeout(() => void loadApprovals(), 0);
    return () => clearTimeout(t);
  }, [live, unsupported, loadApprovals]);

  // `hidden` only grows: an id the server no longer serves is simply never matched again.

  const refresh = useCallback(async () => {
    if (unsupported) await Promise.all([refreshRuns(), loadApprovals()]);
    else await refreshPulse();
  }, [unsupported, refreshRuns, loadApprovals, refreshPulse]);

  const answered = useCallback(
    (approvalId: string) => {
      setHidden((h) => new Set([...h, approvalId]));
      setApprovals((list) => (Array.isArray(list) ? list.filter((a) => a.approvalId !== approvalId) : list));
      void refresh().catch(() => undefined);
    },
    [refresh],
  );

  const dismissToday = useCallback(
    (item: InboxItem) => {
      if (!inbox) return;
      setHiddenToday((h) => new Set([...h, item.eventId]));
      inbox
        .dismiss(item.eventId)
        .then(() => refresh())
        .catch((e: unknown) => {
          reportError(e);
          if (!mounted.current) return;
          setHiddenToday((h) => {
            const next = new Set(h);
            next.delete(item.eventId);
            return next;
          });
        });
    },
    [inbox, refresh, reportError],
  );

  const openedToday = useCallback(
    (item: InboxItem) => {
      if (!inbox || item.readAt !== null) return;
      setReadToday((r) => new Set([...r, item.eventId]));
      inbox.markRead(item.eventId).catch(() => undefined);
    },
    [inbox],
  );

  const view = useMemo(
    () => buildPulseView({ pulse, unsupported, activeRuns: runs, approvals, titleOf, hiddenApprovals: hidden, hiddenToday, readToday }),
    [pulse, unsupported, runs, approvals, titleOf, hidden, hiddenToday, readToday],
  );
  const runIds = useMemo(
    () => (unsupported ? runs.map((r) => r.runId) : (pulse?.running.items.map((r) => r.runId) ?? [])),
    [unsupported, runs, pulse],
  );
  return { view, runIds, fallback: unsupported, activeRuns: runs, refresh, answered, dismissToday, openedToday };
}

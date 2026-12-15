import { useCallback, useMemo, useState } from 'react';
import { useApp } from '@/lib/AppContext';
import { approvalOutcome, approvalView, canAnswer, InboxClient, type ApprovalChoice, type ApprovalLocal, type InboxItem } from '@/lib/inbox';

/** The Inbox client for the current pairing (null when unpaired). */
export function useInboxClient(): InboxClient | null {
  const { creds } = useApp();
  return useMemo(() => (creds ? new InboxClient(creds.baseUrl, creds.token) : null), [creds]);
}

/**
 * Per-item approval answers. `onFresh` receives the item refetched after a 409/404
 * (so the card shows the bridge's resolved/expired state, not a guess).
 */
export function useApprovals(client: InboxClient | null, onFresh: (item: InboxItem) => void) {
  const { reportError } = useApp();
  const [locals, setLocals] = useState<Record<string, ApprovalLocal>>({});
  const set = useCallback((id: string, l: ApprovalLocal) => setLocals((m) => ({ ...m, [id]: l })), []);

  const answer = useCallback(
    async (item: InboxItem, choice: ApprovalChoice) => {
      // R1: every answer is bound to the notification's approval_id.
      if (!client || !item.sessionId || !item.runId || !item.approvalId) return;
      // Expired, resolved or already in flight: nothing to send.
      if (!canAnswer(approvalView(item, locals[item.eventId] ?? { phase: 'idle' }, Date.now() / 1000))) return;
      set(item.eventId, { phase: 'sending', choice });
      let err: unknown = null;
      try {
        await client.answerApproval(item.sessionId, item.runId, item.approvalId, choice);
      } catch (e) {
        err = e;
      }
      const next = approvalOutcome(choice, err);
      set(item.eventId, next);
      if (next.phase === 'error') reportError(err);
      if (next.phase === 'gone') {
        try {
          const fresh = await client.get(item.eventId);
          if (fresh) onFresh(fresh);
        } catch {
          // keep 'closed'
        }
      }
      client.markRead(item.eventId).catch(() => {});
    },
    [client, locals, set, onFresh, reportError],
  );

  return { locals, answer };
}

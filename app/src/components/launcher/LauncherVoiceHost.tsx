/**
 * RD lane `launcher`: hosts the existing `VoiceMode` modal without forking it.
 *
 * Opening voice mode from the Launcher (tap on mic, or `hermes://shortcut/voice` →
 * `/launcher?voice=1`) creates NO session and sends NOTHING until the user actually
 * speaks a turn. On the first spoken turn, it creates a session on the bridge and
 * attaches a headless `useChat` bridge so replies, follow-up turns, and approval cards
 * work identically to VoiceMode opened from inside a chat.
 *
 * Approval security invariants (R1/R2/R4):
 * - R1: `approvalFromCard()` validates `approvalId` and `postApproval()` binds every
 *   answer to `(sessionId, runId, approvalId)`.
 * - R2: Only `'once' | 'deny'` ever leave the phone (never `'always'` or `'session'`).
 * - R4: `'once'` is refused if the card has neither command nor description (no blind
 *   approvals); `'deny'` remains allowed.
 * Note: `app/src/app/session/[id].tsx` defines its approval handler inline (chat-owned,
 * not exported), so this helper enforces the same R1/R2/R4 rules via the shared
 * `approvalFromCard`, `postApproval`, and `approvalOutcome` primitives.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ApprovalContext } from '@/components/MessageBubble';
import { VoiceMode } from '@/components/VoiceMode';
import { ApiError } from '@/lib/api';
import { useApp } from '@/lib/AppContext';
import { APPROVAL_ACTION_COPY, approvalActions, approvalFromCard } from '@/lib/approvals';
import type { Card } from '@/lib/cards';
import type { ChatItem } from '@/lib/chat';
import { postApproval } from '@/lib/chatSurface';
import { approvalOutcome, type ApprovalLocal } from '@/lib/inbox';
import { useChat } from '@/lib/useChat';

type BridgeSnapshot = {
  items: ChatItem[];
  busy: boolean;
  send: (text: string) => void;
  approvals: ApprovalContext;
};

const EMPTY_APPROVALS: ApprovalContext = {
  locals: {},
  answers: undefined,
  answersById: undefined,
  runId: null,
  busy: false,
  allCards: [],
  onAnswer: () => {},
};

/**
 * Pure R1/R2/R4 gate for answering an approval card from VoiceMode.
 * Exported for unit testing.
 */
export function validateVoiceApproval(
  card: Card,
  sessionId: string,
  choice: 'once' | 'deny',
): { ok: true; runId: string; approvalId: string } | { ok: false; reason: 'invalid_choice' | 'unbound' | 'blind_approve' } {
  if (choice !== 'once' && choice !== 'deny') return { ok: false, reason: 'invalid_choice' };
  const model = approvalFromCard(card, sessionId, null);
  if (!model || !model.runId || !model.approvalId) return { ok: false, reason: 'unbound' };
  // F1/F2: the shared rule. Once needs the whole command (a description, or a command
  // rebuilt from fallback text, is not enough); Deny needs only the binding.
  const actions = approvalActions(model, { canAnswer: true });
  if (choice === 'deny' && !actions.deny) return { ok: false, reason: 'unbound' };
  if (choice === 'once' && !actions.once) return { ok: false, reason: 'blind_approve' };
  return { ok: true, runId: model.runId, approvalId: model.approvalId };
}

/**
 * Headless `useChat` adapter mounted only after the first spoken turn creates a session.
 * Keeps the single `VoiceMode` modal mounted continuously without resetting its loop.
 */
function SessionChatBridge({
  sessionId,
  initialText,
  onSnapshot,
}: {
  sessionId: string;
  initialText: string;
  onSnapshot: (snap: BridgeSnapshot) => void;
}) {
  const { client, reportError } = useApp();
  const { state, send } = useChat(sessionId);
  const [approvalLocals, setApprovalLocals] = useState<Record<string, ApprovalLocal>>({});
  const localsRef = useRef(approvalLocals);
  useEffect(() => {
    localsRef.current = approvalLocals;
  });

  const answerApproval = useCallback(
    async (card: Card, choice: 'once' | 'deny') => {
      if (!client) return;
      const check = validateVoiceApproval(card, sessionId, choice);
      if (!check.ok) return;
      const cur = localsRef.current[card.id];
      if (cur && (cur.phase === 'sending' || cur.phase === 'answered')) return;
      const nextSending: ApprovalLocal = { phase: 'sending', choice };
      localsRef.current = { ...localsRef.current, [card.id]: nextSending };
      setApprovalLocals((m) => ({ ...m, [card.id]: nextSending }));
      let err: unknown = null;
      try {
        await postApproval(client, sessionId, check.runId, check.approvalId, choice);
      } catch (e) {
        err = e;
        reportError(e);
      }
      // F1: a refused `once` (409 approval_incomplete) leaves the approval pending; don't call it answered elsewhere.
      const outcome: ApprovalLocal =
        err instanceof ApiError && err.serverCode === 'approval_incomplete'
          ? { phase: 'error', message: APPROVAL_ACTION_COPY.incomplete }
          : approvalOutcome(choice, err);
      localsRef.current = { ...localsRef.current, [card.id]: outcome };
      setApprovalLocals((m) => ({ ...m, [card.id]: outcome }));
    },
    [client, sessionId, reportError],
  );

  const allCards = useMemo(() => state.items.flatMap((it) => it.cards ?? []), [state.items]);
  const approvals = useMemo<ApprovalContext>(
    () => ({
      locals: approvalLocals,
      answers: state.approvalAnswers,
      answersById: state.approvalAnswersById,
      runId: state.runId,
      busy: state.busy,
      allCards,
      onAnswer: (card, choice) => void answerApproval(card, choice),
    }),
    [approvalLocals, state.approvalAnswers, state.approvalAnswersById, state.runId, state.busy, allCards, answerApproval],
  );

  const sentInitial = useRef(false);
  useEffect(() => {
    if (!sentInitial.current) {
      sentInitial.current = true;
      send(initialText);
    }
  }, [initialText, send]);

  const onSnapshotRef = useRef(onSnapshot);
  useEffect(() => {
    onSnapshotRef.current = onSnapshot;
  });
  useEffect(() => {
    onSnapshotRef.current({ items: state.items, busy: state.busy, send, approvals });
  }, [state.items, state.busy, send, approvals]);

  return null;
}

export type LauncherVoiceHostProps = {
  online: boolean;
  onClose: (createdSessionId: string | null) => void;
};

export function LauncherVoiceHost({ online, onClose }: LauncherVoiceHostProps) {
  const { client, reportError } = useApp();
  const [session, setSession] = useState<{ id: string; firstText: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const [failedItems, setFailedItems] = useState<ChatItem[]>([]);
  const [bridge, setBridge] = useState<BridgeSnapshot | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const bridgeRef = useRef(bridge);
  const sessionRef = useRef(session);
  useEffect(() => {
    bridgeRef.current = bridge;
    sessionRef.current = session;
  });

  // Keep `busy` true until the newly mounted SessionChatBridge has taken over the turn.
  const bridgeHasTurn = bridge !== null && (bridge.busy || bridge.items.length > 0);
  const effectiveBusy = (creating && !bridgeHasTurn) || (bridge?.busy ?? false);
  const effectiveItems = bridge ? bridge.items : failedItems;

  const handleSend = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (bridgeRef.current) {
        bridgeRef.current.send(trimmed);
        return;
      }
      if (!client) {
        setFailedItems((prev) => [...prev, { id: `v_err_${Date.now()}_${prev.length}`, role: 'user', content: trimmed, status: 'error', tools: [] }]);
        return;
      }
      setCreating(true);
      client
        .createSession()
        .then((s) => {
          if (!mountedRef.current) return;
          setSession({ id: s.id, firstText: trimmed });
        })
        .catch((e) => {
          reportError(e);
          if (!mountedRef.current) return;
          setCreating(false);
          setFailedItems((prev) => [...prev, { id: `v_err_${Date.now()}_${prev.length}`, role: 'user', content: trimmed, status: 'error', tools: [] }]);
        });
    },
    [client, reportError],
  );

  const handleClose = useCallback(() => {
    onClose(sessionRef.current?.id ?? null);
  }, [onClose]);

  return (
    <>
      {session && (
        <SessionChatBridge
          sessionId={session.id}
          initialText={session.firstText}
          onSnapshot={setBridge}
        />
      )}
      <VoiceMode
        items={effectiveItems}
        busy={effectiveBusy}
        send={handleSend}
        approvals={bridge?.approvals ?? EMPTY_APPROVALS}
        online={online}
        onClose={handleClose}
      />
    </>
  );
}

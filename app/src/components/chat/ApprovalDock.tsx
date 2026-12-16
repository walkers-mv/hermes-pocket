/**
 * RD-A2 (wireframe pin 4): the newest approval this chat is waiting on, lifted out
 * of the message list and docked above the composer, so it stays put while the
 * list scrolls. It is the shared ApprovalCard (`docked`), so answering here is the
 * same code as on Chats, Work and Inbox (once/deny only, R1/R2; "Always" admin flow).
 * Once answered (here or elsewhere) or expired it leaves the dock; the list keeps a
 * one-line record (MessageBubble).
 */
import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { approvalFromCard } from '@/lib/approvals';
import type { Card } from '@/lib/cards';
import type { ChatItem } from '@/lib/chat';
import { pendingApproval } from '@/voice/approval';
import { ApprovalCard } from '../ApprovalCard';
import type { ApprovalContext } from '../MessageBubble';
import { useTheme } from '../theme';

export type Docked = { card: Card; itemId: string };

/**
 * Which approval card is docked: the newest one still waiting (same rule voice mode
 * uses, voice/approval.ts). Ticks once a second while a docked card has a deadline,
 * so an expiry takes it out of the dock.
 */
export function useDockedApproval(items: readonly ChatItem[], ctx: ApprovalContext): Docked | null {
  const [now, setNow] = useState(() => Date.now() / 1000);
  const found = useMemo(() => {
    const p = pendingApproval(items, ctx, now);
    if (!p) return null;
    const item = items.find((it) => it.cards?.some((c) => c.id === p.card.id));
    return item ? { card: p.card, itemId: item.id } : null;
  }, [items, ctx, now]);
  const deadline = found?.card.approval?.expiresAt ?? null;
  useEffect(() => {
    if (deadline === null) return;
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, [deadline]);
  return found;
}

export function ApprovalDock({
  docked,
  sessionId,
  sessionTitle,
  onAnswered,
}: {
  docked: Docked | null;
  sessionId: string;
  sessionTitle: string | null;
  onAnswered: (card: Card, choice: 'once' | 'deny' | 'always') => void;
}) {
  const theme = useTheme();
  const model = useMemo(() => (docked ? approvalFromCard(docked.card, sessionId, sessionTitle) : null), [docked, sessionId, sessionTitle]);
  if (!docked || !model) return null;
  return (
    <View testID="approval-dock" style={[styles.dock, { borderColor: theme.badge, backgroundColor: theme.bg }]}>
      <ApprovalCard
        key={model.approvalId}
        model={model}
        variant="docked"
        testID={`approval-dock-${docked.card.id}`}
        onAnswered={(choice) => onAnswered(docked.card, choice)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  dock: { marginHorizontal: 12, marginBottom: 6, borderWidth: 1.5, borderRadius: 16, overflow: 'hidden' },
});

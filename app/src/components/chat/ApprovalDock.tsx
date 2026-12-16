/**
 * RD-A2 (wireframe pin 4): the newest approval this chat is waiting on, lifted out
 * of the message list and docked above the composer, so it stays put while the
 * list scrolls. It is the shared ApprovalCard (`docked`), so answering here is the
 * same code as on Chats, Work and Inbox (once/deny only, R1/R2; "Always" admin flow).
 * Once answered (here or elsewhere) or expired it leaves the dock; the list keeps a
 * one-line record (MessageBubble).
 */
import { useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { approvalFromCard } from '@/lib/approvals';
import type { Card } from '@/lib/cards';
import type { ChatItem } from '@/lib/chat';
import { pendingApproval } from '@/voice/approval';
import { ApprovalCard } from '../ApprovalCard';
import type { ApprovalContext } from '../MessageBubble';

export type Docked = { card: Card; itemId: string };

/** Glass fix #5: the dock never takes more than this share of the chat column above the keyboard. */
export const DOCK_SHARE = 0.45;
/** The dock's height cap for a measured chat column (undefined until measured: no cap). */
export function dockMaxHeight(columnHeight: number): number | undefined {
  return columnHeight > 0 ? Math.floor(columnHeight * DOCK_SHARE) : undefined;
}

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
  maxHeight,
}: {
  docked: Docked | null;
  sessionId: string;
  sessionTitle: string | null;
  onAnswered: (card: Card, choice: 'once' | 'deny' | 'always') => void;
  /** Cap from dockMaxHeight(); a longer card scrolls inside the dock. */
  maxHeight?: number;
}) {
  const model = useMemo(() => (docked ? approvalFromCard(docked.card, sessionId, sessionTitle) : null), [docked, sessionId, sessionTitle]);
  if (!docked || !model) return null;
  return (
    // Position only: the shared card's `docked` variant draws the wireframe's border, margin and radius.
    // Bounded (glass fix #5): a long command can't take over the chat. Fallback until the card
    // bounds its own command (ApprovalCard maxHeight, wired at merge): the whole card scrolls.
    <View testID="approval-dock" style={maxHeight !== undefined ? { maxHeight } : null}>
      <ScrollView
        testID="approval-dock-scroll"
        style={styles.scroll}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator
      >
        <ApprovalCard
          key={model.approvalId}
          model={model}
          variant="docked"
          testID={`approval-dock-${docked.card.id}`}
          onAnswered={(choice) => onAnswered(docked.card, choice)}
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({ scroll: { flexGrow: 0, flexShrink: 1 } });

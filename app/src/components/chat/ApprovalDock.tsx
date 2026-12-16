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
 * Below this cap the card's header, title and buttons would leave the command no room, so the
 * card is NOT squeezed: the whole card scrolls instead (command whole, Deny reachable by scrolling).
 */
export const DOCK_CARD_MIN = 260;
/** Share of the column the whole-card scroller may use when the column is too short for the cap. */
export const DOCK_SCROLL_SHARE = 0.85;
/** Smallest whole-card scroller (a tiny column scrolls the list away rather than the card). */
export const DOCK_SCROLL_MIN = 140;
export type DockFit = { mode: 'free' } | { mode: 'card'; max: number } | { mode: 'scroll'; max: number };
/** How the dock fits a measured chat column (glass fix #5 + re-check: never collapse the command). */
export function dockFit(columnHeight: number): DockFit {
  const cap = dockMaxHeight(columnHeight);
  if (cap === undefined) return { mode: 'free' };
  if (cap >= DOCK_CARD_MIN) return { mode: 'card', max: cap };
  // Never a sliver: at least DOCK_SCROLL_MIN, so the command and Deny can always be scrolled to.
  return { mode: 'scroll', max: Math.max(DOCK_SCROLL_MIN, Math.floor(columnHeight * DOCK_SCROLL_SHARE)) };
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
  columnHeight,
}: {
  docked: Docked | null;
  sessionId: string;
  sessionTitle: string | null;
  onAnswered: (card: Card, choice: 'once' | 'deny' | 'always') => void;
  /** The measured chat column above the keyboard (0 = not measured yet); see dockFit(). */
  columnHeight?: number;
}) {
  const model = useMemo(() => (docked ? approvalFromCard(docked.card, sessionId, sessionTitle) : null), [docked, sessionId, sessionTitle]);
  if (!docked || !model) return null;
  const fit = dockFit(columnHeight ?? 0);
  return (
    // Position only: the shared card's `docked` variant draws the wireframe's border, margin and radius.
    // A long command can't take over the chat: with room, the card caps itself and scrolls only its
    // command (header, Deny, Approve fixed). In a short column (keyboard up, landscape, large text)
    // the card is never squeezed: the whole card scrolls, so the command stays readable in full.
    // One tree for every mode: the card is never remounted by a resize (its sending/confirm state survives).
    <View testID="approval-dock" style={fit.mode === 'free' ? null : { maxHeight: fit.max }}>
      <ScrollView
        testID="approval-dock-scroll"
        style={styles.scroll}
        scrollEnabled={fit.mode === 'scroll'}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={fit.mode === 'scroll'}
      >
        <ApprovalCard
          key={model.approvalId}
          model={model}
          variant="docked"
          maxHeight={fit.mode === 'card' ? fit.max : undefined}
          testID={`approval-dock-${docked.card.id}`}
          onAnswered={(choice) => onAnswered(docked.card, choice)}
        />
      </ScrollView>
    </View>
  );
}


const styles = StyleSheet.create({ scroll: { flexGrow: 0, flexShrink: 1 } });

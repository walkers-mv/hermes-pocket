/**
 * V4: which approval card (if any) voice mode must stop for. Uses the same rules
 * as the chat's approval cards (MessageBubble/CardView), so the voice screen and
 * the chat can't disagree about whether a card is still waiting.
 */
import type { ApprovalProps } from '@/components/CardView';
import type { ApprovalContext } from '@/components/MessageBubble';
import type { Card } from '@/lib/cards';
import type { ChatItem } from '@/lib/chat';
import { answerFor, chatApprovalView } from '@/lib/chatSurface';

export type PendingApproval = { card: Card; props: ApprovalProps };

/** Card props exactly as MessageBubble builds them. */
export function approvalPropsFor(card: Card, item: ChatItem, ctx: ApprovalContext): ApprovalProps {
  const sameRun = ctx.runId === card.approval?.runId;
  const streamLost = item.status === 'error' && item.retryable === true;
  return {
    local: ctx.locals[card.id] ?? { phase: 'idle' },
    answer: answerFor(card, ctx.allCards, ctx.answers, ctx.answersById),
    runLive: sameRun && (ctx.busy || streamLost),
    onAnswer: (choice) => ctx.onAnswer(card, choice),
  };
}

/**
 * The newest approval card that is still waiting for an answer: pending, or this
 * phone's answer is being sent. Resolved, expired and closed cards don't count.
 */
export function pendingApproval(items: readonly ChatItem[], ctx: ApprovalContext, nowSec: number): PendingApproval | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    const cards = item.cards ?? [];
    for (let j = cards.length - 1; j >= 0; j--) {
      const card = cards[j];
      if (!card.approval) continue;
      const props = approvalPropsFor(card, item, ctx);
      const view = chatApprovalView(card, { local: props.local, answer: props.answer, runLive: props.runLive, nowSec });
      if (view.status === 'pending' || view.status === 'sending') return { card, props };
    }
  }
  return null;
}

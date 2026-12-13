import { memo } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { bubbleAttachments } from '@/lib/attachments';
import type { Card, CardAction } from '@/lib/cards';
import type { ChatItem } from '@/lib/chat';
import { answerFor } from '@/lib/chatSurface';
import type { ApprovalLocal } from '@/lib/inbox';
import type { ReactionKind } from '@/lib/protocol';
import { CHIP_A11Y, CHIP_LABELS, CHIP_ORDER, chipsFor, isAnswer } from '@/lib/reactions';
import { CardView, type ApprovalProps } from './CardView';
import { Markdown } from './Markdown';
import { MessageAttachments } from './MessageAttachments';
import { ToolStrip } from './ToolActivity';
import { useTheme } from './theme';

/** Everything the chat's approval cards need; one object, memoized by the screen. */
export type ApprovalContext = {
  /** This phone's answer state per card id. */
  locals: Record<string, ApprovalLocal>;
  /** approval.responded choices per run (ChatState.approvalAnswers). */
  answers: Record<string, (string | null)[]> | undefined;
  /** The chat's current (or last) run, and whether its stream is live. */
  runId: string | null;
  busy: boolean;
  /** Every card in the chat, in order (matches answers to cards). */
  allCards: Card[];
  onAnswer: (card: Card, choice: 'once' | 'deny') => void;
};

/**
 * The card's run is still waiting on the box: streaming now, or the stream merely
 * dropped (runs outlive connections, and the bridge accepts an answer for a
 * detached run). Only a finished, failed or stopped run makes the card expire.
 */
function approvalProps(card: Card, item: ChatItem, ctx: ApprovalContext | undefined): ApprovalProps | undefined {
  if (!card.approval || !ctx) return undefined;
  const sameRun = ctx.runId === card.approval.runId;
  const streamLost = item.status === 'error' && item.retryable === true;
  return {
    local: ctx.locals[card.id] ?? { phase: 'idle' },
    answer: answerFor(card, ctx.allCards, ctx.answers),
    runLive: sameRun && (ctx.busy || streamLost),
    onAnswer: (choice) => ctx.onAnswer(card, choice),
  };
}

type BubbleProps = {
  item: ChatItem;
  onRetry?: (id: string) => void;
  /** Retry a reply whose stream dropped (reconnects; never re-sends). */
  onRetryStream?: (id: string) => void;
  /** For cards: bridge base URL, whether we're online, and the action handler. */
  baseUrl?: string | null;
  online?: boolean;
  onCardAction?: (action: CardAction) => void;
  /** Long-press (or the ⋯ button on a reply): the message action sheet. */
  onLongPress?: (item: ChatItem) => void;
  approvals?: ApprovalContext;
  /** RX: this reply's current reaction (null = none). */
  reaction?: ReactionKind | null;
  /** RX: tap a chip. Absent = no chip row (the bridge didn't advertise reactions). */
  onReact?: (item: ChatItem, kind: ReactionKind) => void;
  /** RX: a sent user message that replied to an earlier one: the quoted text (or a stand-in). */
  replyLine?: string | null;
};

/** 👍 👎 Yes No Too long. Once an answer chip was used, the row collapses to it (the turn is the record). */
function ReactionChips({ item, reaction, onReact }: { item: ChatItem; reaction: ReactionKind | null; onReact: (item: ChatItem, kind: ReactionKind) => void }) {
  const theme = useTheme();
  const answered = reaction !== null && isAnswer(reaction);
  const kinds = answered ? [reaction] : CHIP_ORDER;
  return (
    <View style={styles.chips} testID={`chips-${item.id}`}>
      {kinds.map((k) => {
        const on = reaction === k;
        return (
          <Pressable
            key={k}
            testID={`react-${k}`}
            onPress={answered ? undefined : () => onReact(item, k)}
            disabled={answered}
            accessibilityRole="button"
            accessibilityLabel={CHIP_A11Y[k]}
            accessibilityState={{ selected: on, disabled: answered }}
            style={({ pressed }) => [
              styles.chip,
              { borderColor: on ? theme.accent : theme.border, backgroundColor: on ? theme.accent : theme.surface, opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <Text style={[styles.chipText, { color: on ? theme.accentText : theme.text }]}>{CHIP_LABELS[k]}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function MessageBubbleImpl({
  item,
  onRetry,
  onRetryStream,
  baseUrl = null,
  online = false,
  onCardAction,
  onLongPress,
  approvals,
  reaction = null,
  onReact,
  replyLine = null,
}: BubbleProps) {
  const theme = useTheme();
  if (item.role === 'user') {
    const shown = bubbleAttachments(item); // W2-A2: the bridge's "Attached:" note → thumbnails
    return (
      <View style={styles.userRow}>
        {replyLine !== null && (
          <Text
            testID={`reply-line-${item.id}`}
            numberOfLines={1}
            style={[styles.replyLine, { color: theme.textDim }]}
            accessibilityLabel={`In reply to: ${replyLine}`}
          >
            ↩ {replyLine}
          </Text>
        )}
        <MessageAttachments attachments={shown.attachments} />
        {!shown.text ? null : onLongPress ? (
          // Selectable text would swallow the long-press on Android; the menu offers Copy instead.
          <Pressable
            onLongPress={() => onLongPress(item)}
            delayLongPress={350}
            accessibilityHint="Long-press for message actions"
            style={[styles.userBubble, { backgroundColor: theme.userBubble }]}
          >
            <Text style={[styles.userText, { color: theme.userText }]}>{shown.text}</Text>
          </Pressable>
        ) : (
          <View style={[styles.userBubble, { backgroundColor: theme.userBubble }]}>
            <Text selectable style={[styles.userText, { color: theme.userText }]}>
              {shown.text}
            </Text>
          </View>
        )}
        {item.status === 'queued' && <Text style={[styles.meta, { color: theme.textDim }]}>Queued — will send when connected</Text>}
        {item.status === 'sending' && (
          <Text style={[styles.meta, { color: theme.textDim }]}>{item.stopping ? 'Cancelling…' : 'Sending…'}</Text>
        )}
        {item.status === 'stopped' && <Text style={[styles.meta, { color: theme.textDim }]}>Stopped before it started</Text>}
        {item.status === 'uncertain' && (
          // SEND (P1-A): never re-sent on its own; Resend is the user's call (a new turn).
          <Pressable
            onPress={() => onRetry?.(item.id)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="May not have sent. Check the chat before resending. Resend"
          >
            <Text style={[styles.meta, { color: theme.danger }]}>May not have sent, check before resending · Resend</Text>
          </Pressable>
        )}
        {item.status === 'error' && (
          <Pressable onPress={() => onRetry?.(item.id)} hitSlop={8} accessibilityRole="button">
            <Text style={[styles.meta, { color: theme.danger }]}>
              Not sent{item.error ? `: ${item.error}` : ''} · Tap to retry
            </Text>
          </Pressable>
        )}
      </View>
    );
  }
  const waiting = item.status === 'streaming' && !item.content;
  return (
    <Pressable
      style={styles.assistant}
      onLongPress={onLongPress ? () => onLongPress(item) : undefined}
      delayLongPress={350}
      disabled={!onLongPress}
      accessible={false}
    >
      <ToolStrip tools={item.tools} status={item.status} reconnecting={item.reconnecting} />
      {waiting && !item.cards?.length ? (
        <ActivityIndicator style={styles.spinner} color={theme.textDim} />
      ) : item.content && item.status === 'streaming' ? (
        // Plain text while tokens arrive: parsing markdown on every update was
        // O(deltas × length) and crashed long answers (1.2.0). Markdown renders
        // once, when the message settles.
        <Text selectable style={[styles.streaming, { color: theme.text }]}>
          {item.content}
        </Text>
      ) : item.content ? (
        <Markdown value={item.content} />
      ) : null}
      {item.cards?.map((card) => (
        <CardView
          key={card.id}
          card={card}
          baseUrl={baseUrl}
          online={online}
          onAction={(a) => onCardAction?.(a)}
          approval={approvalProps(card, item, approvals)}
        />
      ))}
      {item.status === 'stopped' && <Text style={[styles.meta, { color: theme.textDim }]}>Stopped</Text>}
      {item.stopping && item.status === 'streaming' && (
        <Text style={[styles.meta, { color: theme.textDim }]} accessibilityLiveRegion="polite">
          Cancelling…
        </Text>
      )}
      {item.reconnecting !== undefined && (
        <Text style={[styles.meta, { color: theme.textDim }]} accessibilityLiveRegion="polite">
          Reconnecting…{item.reconnecting > 1 ? ` (try ${item.reconnecting})` : ''}
        </Text>
      )}
      {item.status === 'error' && item.retryable ? (
        <Pressable onPress={() => onRetryStream?.(item.id)} hitSlop={8} accessibilityRole="button">
          <Text style={[styles.meta, { color: theme.danger }]}>
            {item.error || 'Connection lost.'} Tap to retry
          </Text>
        </Pressable>
      ) : item.status === 'error' ? (
        <Text style={[styles.meta, { color: theme.danger }]}>{item.error || 'Something went wrong'}</Text>
      ) : null}
      {onReact && chipsFor(item) && <ReactionChips item={item} reaction={reaction} onReact={onReact} />}
      {onLongPress && (
        // Reply text is selectable, which takes the long-press on Android: this is the reliable way in.
        <Pressable
          onPress={() => onLongPress(item)}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Message actions"
          testID={`actions-${item.id}`}
          style={styles.more}
        >
          <Text style={[styles.moreText, { color: theme.textDim }]}>⋯</Text>
        </Pressable>
      )}
    </Pressable>
  );
}

export const MessageBubble = memo(MessageBubbleImpl);

const styles = StyleSheet.create({
  userRow: { alignItems: 'flex-end', marginVertical: 6, paddingLeft: 48 },
  userBubble: { borderRadius: 18, paddingHorizontal: 14, paddingVertical: 9 },
  userText: { fontSize: 16, lineHeight: 22 },
  assistant: { marginVertical: 6 },
  meta: { fontSize: 12, marginTop: 4 },
  more: { alignSelf: 'flex-start', paddingHorizontal: 6, paddingVertical: 2, marginTop: 2 },
  moreText: { fontSize: 18, fontWeight: '700' },
  replyLine: { fontSize: 12, marginBottom: 3, maxWidth: '100%' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 },
  chip: { minHeight: 44, minWidth: 44, paddingHorizontal: 12, borderRadius: 22, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center' },
  chipText: { fontSize: 15 },
  spinner: { alignSelf: 'flex-start', marginVertical: 8 },
  // Matches Markdown.tsx's text style so the switch to markdown doesn't jump.
  streaming: { fontSize: 16, lineHeight: 23, marginVertical: 4 },
});

import { memo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { approvalFromCard, type ApprovalCardModel } from '@/lib/approvals';
import { bubbleAttachments } from '@/lib/attachments';
import type { Card, CardAction } from '@/lib/cards';
import type { ChatItem } from '@/lib/chat';
import { answerFor, approvalRecordText, chatApprovalView } from '@/lib/chatSurface';
import { serverMessageId } from '@/lib/commands';
import type { ApprovalLocal } from '@/lib/inbox';
import type { ReactionKind } from '@/lib/protocol';
import { chipsFor } from '@/lib/reactions';
import { CardView, type ApprovalProps } from './CardView';
import { Markdown } from './Markdown';
import { MessageAttachments } from './MessageAttachments';
import { PausedMarker, RunSummary } from './chat/RunSummary';
import { ReactionPill } from './Reactions';
import { fonts, useTheme } from './theme';

/** Everything the chat's approval cards need; one object, memoized by the screen. */
export type ApprovalContext = {
  /** This phone's answer state per card id. */
  locals: Record<string, ApprovalLocal>;
  /** approval.responded choices per run (ChatState.approvalAnswers). */
  answers: Record<string, (string | null)[]> | undefined;
  /** R1: approval.responded choices by approval_id (ChatState.approvalAnswersById). */
  answersById?: Record<string, string | null>;
  /** The chat's current (or last) run, and whether its stream is live. */
  runId: string | null;
  busy: boolean;
  /** Every card in the chat, in order (matches answers to cards). */
  allCards: Card[];
  onAnswer: (card: Card, choice: 'once' | 'deny') => void;
  /**
   * RD-A2: the list's approval cards. When set, the docked card is left out of the
   * list, a card still waiting renders as the shared ApprovalCard, and a settled one
   * as a one-line record. Without it (voice mode) CardView's own card is used.
   */
  list?: {
    sessionId: string;
    sessionTitle: string | null;
    /** The card shown in the dock above the composer. */
    dockedId: string | null;
    /** Cards this phone answered with "Always". */
    always: Record<string, true>;
    onAnswered: (card: Card, choice: 'once' | 'deny' | 'always') => void;
    /** Renders the shared ApprovalCard (`full`) for a waiting card that isn't docked (the screen owns that import). */
    renderWaiting: (card: Card, model: ApprovalCardModel) => React.ReactNode;
  };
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
    answer: answerFor(card, ctx.allCards, ctx.answers, ctx.answersById),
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
  /** RX: react (the pill clears an ack). Absent = no pill (the bridge didn't advertise reactions). The chips live in the long-press sheet. */
  onReact?: (item: ChatItem, kind: ReactionKind) => void;
  /** RX: a sent user message that replied to an earlier one: the quoted text (or a stand-in). */
  replyLine?: string | null;
  /** RD-A2: B6 whole-run duration for a reloaded reply. */
  runDurationMs?: number | null;
  /** RD-A2: open the Trace from the run timeline. */
  onTrace?: (item: ChatItem) => void;
};

/** RD-A2: an approval card in the list: hidden while docked, the shared card while waiting, else a record line. */
function ListApproval({ card, item, ctx }: { card: Card; item: ChatItem; ctx: ApprovalContext }) {
  const theme = useTheme();
  // Read at mount. The parent keys this by docked/undocked, so a card leaving the dock
  // (answered or expired) remounts with a fresh clock and becomes its record. A card
  // waiting in the list counts down (and shows expiry) in the shared card itself.
  const [nowSec] = useState(() => Date.now() / 1000);
  const list = ctx.list;
  const props = approvalProps(card, item, ctx);
  if (!list || !props || list.dockedId === card.id) return null;
  const view = chatApprovalView(card, { local: props.local, answer: props.answer, runLive: props.runLive, nowSec });
  const record = approvalRecordText(view, list.always[card.id] === true);
  const model = approvalFromCard(card, list.sessionId, list.sessionTitle);
  if (record === null && model) {
    return (
      <View style={styles.inlineApproval}>
        {list.renderWaiting(card, model)}
      </View>
    );
  }
  const cmd = model?.command.trim();
  const ok = view.status === 'resolved' && view.choice === 'once';
  return (
    <View
      testID={`approval-record-${card.id}`}
      style={styles.record}
      accessible
      accessibilityLabel={`Approval: ${record ?? 'closed'}${cmd ? `, ${cmd}` : ''}`}
    >
      <Text style={[styles.recordText, { color: ok ? theme.successText : theme.textDim }]} numberOfLines={1}>
        {ok ? '✓ ' : ''}
        {record ?? 'No longer waiting for an answer'}
        {cmd ? <Text style={[styles.recordCmd, { color: theme.textDim }]}>{` · ${cmd}`}</Text> : null}
      </Text>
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
  runDurationMs = null,
  onTrace,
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
            style={[styles.userBubble, { backgroundColor: theme.userBubble, borderColor: theme.cardEdge }]}
          >
            <Text style={[styles.userText, { color: theme.userText }]}>{shown.text}</Text>
          </Pressable>
        ) : (
          <View style={[styles.userBubble, { backgroundColor: theme.userBubble, borderColor: theme.cardEdge }]}>
            <Text selectable style={[styles.userText, { color: theme.userText }]}>
              {shown.text}
            </Text>
          </View>
        )}
        {item.status === 'queued' && <Text style={[styles.meta, { color: theme.textDim }]}>Queued — will send when connected</Text>}
        {item.status === 'sending' && (
          <Text style={[styles.meta, { color: theme.textDim }]}>{item.stopping ? 'Stopping…' : 'Sending…'}</Text>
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
  const dockedId = approvals?.list?.dockedId ?? null;
  /** This turn's approval is the docked one: "Paused · waiting for your approval" closes the turn. */
  const awaiting = dockedId !== null && !!item.cards?.some((c) => c.id === dockedId);
  const settled = item.status === 'done' || item.status === 'stopped';
  return (
    <Pressable
      testID={`bubble-${item.id}`}
      style={styles.assistant}
      onLongPress={onLongPress ? () => onLongPress(item) : undefined}
      delayLongPress={350}
      disabled={!onLongPress}
      accessible={false}
    >
      <RunSummary
        item={item}
        durationMs={runDurationMs}
        awaitingApproval={awaiting}
        onTrace={onTrace && settled && serverMessageId(item.id) !== null ? () => onTrace(item) : undefined}
      />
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
      {item.cards?.map((card) =>
        card.approval && approvals?.list ? (
          <ListApproval key={`${card.id}:${dockedId === card.id ? 'dock' : 'list'}`} card={card} item={item} ctx={approvals} />
        ) : (
        <CardView
          key={card.id}
          card={card}
          baseUrl={baseUrl}
          online={online}
          onAction={(a) => onCardAction?.(a)}
          approval={approvalProps(card, item, approvals)}
        />
        ),
      )}
      {awaiting && <PausedMarker />}
      {item.status === 'stopped' && <Text style={[styles.meta, { color: theme.textDim }]}>Stopped</Text>}
      {item.stopping && item.status === 'streaming' && (
        <Text style={[styles.meta, { color: theme.textDim }]} accessibilityLiveRegion="polite">
          Stopping…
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
      {onReact && reaction !== null && chipsFor(item) && <ReactionPill item={item} reaction={reaction} onReact={onReact} />}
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
  // Glass: the accent-tinted translucent bubble with the card's 1px light edge.
  userBubble: { borderRadius: 20, borderBottomRightRadius: 6, borderWidth: 1, paddingHorizontal: 15, paddingVertical: 10 },
  userText: { fontSize: 16, lineHeight: 22, fontFamily: fonts.regular },
  assistant: { marginVertical: 6 },
  meta: { fontSize: 12, marginTop: 4, fontFamily: fonts.regular },
  more: { alignSelf: 'flex-start', paddingHorizontal: 6, paddingVertical: 2, marginTop: 2 },
  moreText: { fontSize: 18, fontFamily: fonts.bold },
  replyLine: { fontSize: 12, marginBottom: 3, maxWidth: '100%', fontFamily: fonts.regular },
  spinner: { alignSelf: 'flex-start', marginVertical: 8 },
  inlineApproval: { marginTop: 8 },
  record: { marginTop: 6, minHeight: 24, justifyContent: 'center' },
  recordText: { fontSize: 12, fontFamily: fonts.medium },
  recordCmd: { fontFamily: 'monospace', fontSize: 12 },
  // Matches Markdown.tsx's text style so the switch to markdown doesn't jump.
  streaming: { fontSize: 16, lineHeight: 23, marginVertical: 4, fontFamily: fonts.regular },
});

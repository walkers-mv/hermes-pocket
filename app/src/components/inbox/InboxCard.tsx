/**
 * Inbox cards (w1-inbox, RD): one per notification kind and a swipe-to-dismiss row
 * built on PanResponder (no gesture-handler dependency). Shared by the Inbox list,
 * the item page and the Work tab.
 *
 * Approvals render the one shared ApprovalCard (cmp/ApprovalCard.tsx), which owns
 * the answer (once|deny bound to the approval_id, R1/R2), the countdown and the
 * stale/expired/offline/unbound states.
 *
 * R4: an approval notification is content-free. The card fetches what the run is
 * waiting on from the bridge (GET …/runs/{run_id}/approval) and gives ApprovalCard
 * that command only for the notification's own approval_id. Can't fetch it (expired,
 * answered, unreachable): the model has no command, so Approve stays off; Deny stays
 * available (bound to the same id; saying no is always safe).
 */
import { useEffect, useEffectEvent, useState, type ReactNode } from 'react';
import { Animated, PanResponder, Pressable, StyleSheet, Text, View } from 'react-native';
import { ApprovalCard } from '@/components/ApprovalCard';
import { cardStyle } from '@/components/glass';
import { font, radii, typography, useTheme, type Theme } from '@/components/theme';
import { speakableText } from '@/lib/chatSurface';
import { approvalModelFor, isPendingApproval, KIND_LABEL, pendingFor, type InboxItem, type PendingApproval } from '@/lib/inbox';
import { useApp } from '@/lib/AppContext';
import { useInboxClient } from './useInboxClient';

/** Seconds since the epoch, ticking once a second while `active`. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now() / 1000);
    const first = setTimeout(tick, 0); // catch up after an idle stretch
    const t = setInterval(tick, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [active]);
  return now;
}

function when(createdAt: number | null): string {
  if (createdAt === null) return '';
  const d = new Date(createdAt * 1000);
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** The unread dot's fill, by severity: danger for a failed job, amber for alerts and approvals, accent for briefs/finished runs. */
function dotColor(item: InboxItem, theme: Theme): string {
  if (item.kind === 'job_failed') return theme.danger;
  if (item.kind === 'alert' || item.kind === 'approval') return theme.badge;
  return theme.accent;
}

function kindColor(item: InboxItem, theme: Theme): string {
  return item.kind === 'approval' || item.kind === 'job_failed' || item.kind === 'alert' ? theme.danger : theme.link;
}

type CardProps = {
  item: InboxItem;
  onPress?: () => void;
  /** Approval only: after this phone answered it (once/deny/always), e.g. to mark it read. */
  onAnswered?: (choice: 'once' | 'deny' | 'always') => void;
  /** Approval only: the chat it is about (ApprovalCard header). */
  onOpenChat?: () => void;
  /**
   * The item page: show the whole body through this renderer (the page passes
   * <Markdown>, so list surfaces don't load the markdown stack).
   */
  renderBody?: (body: string) => ReactNode;
  /** The list: a visible Dismiss button (swipe still works too). */
  onDismiss?: () => void;
  /** Inside a panel that is already the card (Work's Inbox rim): a hairline-divided row, no card chrome. */
  row?: boolean;
};

export function InboxCard({ item, onPress, onAnswered, onOpenChat, renderBody, onDismiss, row = false }: CardProps) {
  const expanded = !!renderBody;
  const theme = useTheme();
  const unread = item.readAt === null;
  const body = item.kind === 'approval' ? null : item.body;
  const chrome = row ? [styles.row, { borderBottomColor: theme.border }] : [cardStyle(theme), styles.card];
  const content = (
    <>
      <View style={styles.headRow}>
        {unread ? <View testID="unread-dot" style={[styles.dot, { backgroundColor: dotColor(item, theme) }]} /> : null}
        <Text style={[styles.kind, { color: kindColor(item, theme) }]}>{KIND_LABEL[item.kind]}</Text>
        <Text style={[styles.when, { color: theme.textDim }]}>{when(item.createdAt)}</Text>
      </View>
      <Text style={[styles.title, { color: theme.text, ...font(unread ? '700' : '500') }]} numberOfLines={expanded ? undefined : 2}>
        {item.title}
      </Text>
      {body ? (
        expanded ? (
          <View testID="inbox-card-body" style={styles.bodyMd}>
            {renderBody(body)}
          </View>
        ) : (
          // The list preview stays plain text (it truncates), with the markdown syntax stripped.
          <Text testID="inbox-card-body" style={[styles.body, { color: theme.textDim }]} numberOfLines={3}>
            {speakableText(body)}
          </Text>
        )
      ) : null}
      {onDismiss ? (
        <View style={styles.footRow}>
          <Pressable
            onPress={onDismiss}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={`Dismiss ${item.title}`}
            testID={`inbox-card-${item.eventId}-dismiss`}
            style={({ pressed }) => [styles.dismissBtn, { borderColor: theme.chipBorder, backgroundColor: theme.surface, opacity: pressed ? 0.6 : 1 }]}
          >
            <Text style={[styles.dismissText, { color: theme.text }]}>Dismiss</Text>
          </Pressable>
        </View>
      ) : null}
    </>
  );
  // Approvals: no outer button around the shared card (it would swallow screen-reader
  // focus from Approve/Deny) and no second card chrome around ApprovalCard. A slim
  // header (unread, kind, time, title) opens the item; the card below acts on its own.
  if (item.kind === 'approval') {
    const head = (
      <>
        <View style={styles.headRow}>
          {unread ? <View testID="unread-dot" style={[styles.dot, { backgroundColor: dotColor(item, theme) }]} /> : null}
          <Text style={[styles.kind, { color: kindColor(item, theme) }]}>{KIND_LABEL[item.kind]}</Text>
          <Text style={[styles.when, { color: theme.textDim }]}>{when(item.createdAt)}</Text>
        </View>
        <Text style={[styles.approvalTitle, { color: theme.text, ...font(unread ? '700' : '500') }]} numberOfLines={expanded ? undefined : 1}>
          {item.title}
        </Text>
      </>
    );
    return (
      <View testID={`inbox-card-${item.eventId}`} style={[styles.approvalItem, row && [styles.row, { borderBottomColor: theme.border }]]}>
        {onPress ? (
          <Pressable
            testID={`inbox-card-${item.eventId}-open`}
            accessibilityRole="button"
            accessibilityLabel={`${KIND_LABEL[item.kind]}${unread ? ', unread' : ''}: ${item.title}`}
            onPress={onPress}
            style={({ pressed }) => [styles.approvalHead, pressed && { opacity: 0.7 }]}
          >
            {head}
          </Pressable>
        ) : (
          <View style={styles.approvalHead}>{head}</View>
        )}
        <ApprovalBlock item={item} onAnswered={onAnswered} onOpenChat={onOpenChat} />
        {onDismiss ? (
          <View style={styles.footRow}>
            <Pressable
              onPress={onDismiss}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel={`Dismiss ${item.title}`}
              testID={`inbox-card-${item.eventId}-dismiss`}
              style={({ pressed }) => [styles.dismissBtn, { borderColor: theme.chipBorder, backgroundColor: theme.surface, opacity: pressed ? 0.6 : 1 }]}
            >
              <Text style={[styles.dismissText, { color: theme.text }]}>Dismiss</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    );
  }
  // Nothing to press (the item page): a plain View. A disabled Pressable is still an
  // accessible "button" that groups its children, which hides markdown links from screen readers.
  if (!onPress) {
    return (
      <View testID={`inbox-card-${item.eventId}`} style={chrome}>
        {content}
      </View>
    );
  }
  return (
    <Pressable
      testID={`inbox-card-${item.eventId}`}
      accessibilityRole="button"
      accessibilityLabel={`${KIND_LABEL[item.kind]}${unread ? ', unread' : ''}: ${item.title}`}
      accessibilityActions={onDismiss ? [{ name: 'dismiss', label: 'Dismiss' }] : undefined}
      onAccessibilityAction={(e) => {
        if (e.nativeEvent.actionName === 'dismiss') onDismiss?.();
      }}
      onPress={onPress}
      style={({ pressed }) => [
        ...chrome,
        { opacity: pressed ? 0.85 : 1 },
      ]}
    >
      {content}
    </Pressable>
  );
}

/** R4: the command this notification's approval is about, as the bridge has it. */
export type ApprovalDetail = { phase: 'loading' } | { phase: 'ready'; approval: PendingApproval } | { phase: 'unavailable' };

/** GET …/runs/{run_id}/approval for this notification, matched by its own approval_id. */
export function useApprovalDetail(item: InboxItem, wanted: boolean): ApprovalDetail {
  const client = useInboxClient();
  // Only while the box is reachable; coming back online fetches again.
  const online = useApp().conn === 'ok';
  const { sessionId, runId, approvalId } = item;
  const routable = !!client && !!sessionId && !!runId && !!approvalId;
  // The answer for the request it was made for; anything else is still loading.
  const key = `${sessionId}/${runId}/${approvalId}`;
  const [got, setGot] = useState<{ key: string; client: unknown; detail: ApprovalDetail } | null>(null);
  useEffect(() => {
    if (!wanted || !online || !client || !sessionId || !runId || !approvalId) return;
    let alive = true;
    const k = `${sessionId}/${runId}/${approvalId}`;
    client.pendingApprovals(sessionId, runId).then(
      (list) => {
        if (!alive) return;
        const p = pendingFor({ approvalId }, list);
        setGot({ key: k, client, detail: p ? { phase: 'ready', approval: p } : { phase: 'unavailable' } });
      },
      () => {
        if (alive) setGot({ key: k, client, detail: { phase: 'unavailable' } });
      },
    );
    return () => {
      alive = false;
    };
  }, [client, sessionId, runId, approvalId, wanted, online]);
  if (!routable) return { phase: 'unavailable' };
  // Offline: the last answer if there was one, else nothing to show yet (the card says offline).
  if (!online) return got && got.key === key && got.client === client && got.detail.phase === 'ready' ? got.detail : { phase: 'unavailable' };
  return got && got.key === key && got.client === client ? got.detail : { phase: 'loading' };
}

function ApprovalBlock({
  item,
  onAnswered,
  onOpenChat,
}: {
  item: InboxItem;
  onAnswered?: (choice: 'once' | 'deny' | 'always') => void;
  onOpenChat?: () => void;
}) {
  const theme = useTheme();
  const open = isPendingApproval(item);
  const detail = useApprovalDetail(item, open);
  const model = approvalModelFor(item, detail.phase === 'ready' ? detail.approval : null);
  if (!model) {
    return (
      <Text testID="approval-detail" style={[styles.status, { color: theme.textDim }]}>
        This request can’t be answered from the phone.
      </Text>
    );
  }
  if (open && detail.phase === 'loading') {
    return (
      <Text testID="approval-detail" style={[styles.status, { color: theme.textDim }]}>
        Loading the command…
      </Text>
    );
  }
  // No command fetched (unavailable or offline): the card itself explains why Approve is off.
  return <ApprovalCard model={model} variant="full" onAnswered={onAnswered} onOpenChat={onOpenChat} testID={`inbox-approval-${item.eventId}`} />;
}

const SWIPE_THRESHOLD = 96;

/** Swipe a row sideways past the threshold to dismiss it; a short swipe springs back. */
export function SwipeToDismiss({ onDismiss, children, label }: { onDismiss: () => void; children: ReactNode; label: string }) {
  const theme = useTheme();
  // The pan callbacks are made once; they flag the swipe and an effect calls the current onDismiss.
  const [swiped, setSwiped] = useState(false);
  const fireDismiss = useEffectEvent(onDismiss);
  useEffect(() => {
    if (swiped) fireDismiss();
  }, [swiped]);
  const [{ dx, responder }] = useState(() => {
    const value = new Animated.Value(0);
    const springBack = () => Animated.spring(value, { toValue: 0, useNativeDriver: true }).start();
    const pan = PanResponder.create({
      onMoveShouldSetPanResponder: (_e, g) => Math.abs(g.dx) > 12 && Math.abs(g.dx) > Math.abs(g.dy) * 2,
      onPanResponderMove: (_e, g) => value.setValue(g.dx),
      onPanResponderRelease: (_e, g) => {
        if (Math.abs(g.dx) > SWIPE_THRESHOLD) {
          Animated.timing(value, { toValue: g.dx > 0 ? 600 : -600, duration: 160, useNativeDriver: true }).start(() => setSwiped(true));
        } else {
          springBack();
        }
      },
      onPanResponderTerminate: springBack,
    });
    return { dx: value, responder: pan };
  });
  return (
    <View style={styles.swipeWrap}>
      {/* Glass cards are see-through: the "Dismiss" backing shows only while the card is moving. */}
      <Animated.View
        pointerEvents="none"
        testID="swipe-dismiss-bg"
        style={[
          StyleSheet.absoluteFill,
          styles.swipeBg,
          { backgroundColor: theme.surfaceAlt, opacity: dx.interpolate({ inputRange: [-48, -8, 8, 48], outputRange: [1, 0, 0, 1], extrapolate: 'clamp' }) },
        ]}
      >
        <Text style={[styles.swipeText, { color: theme.textDim }]}>Dismiss</Text>
        <Text style={[styles.swipeText, { color: theme.textDim }]}>Dismiss</Text>
      </Animated.View>
      <Animated.View
        {...responder.panHandlers}
        accessible={false}
        accessibilityActions={[{ name: 'dismiss', label: `Dismiss ${label}` }]}
        onAccessibilityAction={(e) => {
          if (e.nativeEvent.actionName === 'dismiss') onDismiss();
        }}
        style={{ transform: [{ translateX: dx }] }}
      >
        {children}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  // Glass card (cardStyle: theme.card fill, cardEdge, radius 20) with the boards' padding.
  card: { padding: 16 },
  row: { paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth },
  headRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 6 },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: 8 },
  kind: { fontSize: 11, ...font('600'), textTransform: 'uppercase', letterSpacing: 1.1, flex: 1 },
  when: { ...typography.meta, fontSize: 12, fontVariant: ['tabular-nums'] },
  title: { fontSize: 16, lineHeight: 21, letterSpacing: -0.1, ...font('400') },
  body: { ...typography.meta, fontSize: 14, lineHeight: 20, marginTop: 4 },
  bodyMd: { marginTop: 4 },
  status: { ...typography.meta, marginTop: 8 },
  approvalItem: { gap: 6 },
  approvalHead: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 4 },
  approvalTitle: { fontSize: 15, ...font('400') },
  footRow: { flexDirection: 'row', justifyContent: 'flex-end', marginTop: 12 },
  dismissBtn: { borderWidth: 1, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 6 },
  dismissText: { fontSize: 13, ...font('600') },
  swipeWrap: { marginHorizontal: 20, marginVertical: 6 },
  swipeBg: { borderRadius: radii.card, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20 },
  swipeText: { fontSize: 14, ...font('500') },
});

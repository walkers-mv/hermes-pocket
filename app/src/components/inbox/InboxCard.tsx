/**
 * Inbox cards (w1-inbox): one per notification kind, the approval card's
 * buttons and countdown, and a swipe-to-dismiss row built on PanResponder (no
 * gesture-handler dependency). Shared by the Inbox list and the item page.
 *
 * R4: an approval notification is content-free. The card fetches what the run is
 * waiting on from the bridge (GET …/runs/{run_id}/approval) and enables "Approve
 * once" only after it has shown that command, for the notification's own
 * approval_id. Can't fetch it (expired, answered, unreachable): Approve stays off;
 * Deny stays available (it is bound to the same id, and saying no is always safe).
 */
import { useEffect, useEffectEvent, useState, type ReactNode } from 'react';
import { ActivityIndicator, Animated, PanResponder, Pressable, StyleSheet, Text, View } from 'react-native';
import { Markdown } from '@/components/Markdown';
import { useTheme, type Theme } from '@/components/theme';
import { speakableText } from '@/lib/chatSurface';
import {
  approvalView,
  canAnswer,
  formatCountdown,
  KIND_LABEL,
  pendingFor,
  type ApprovalChoice,
  type ApprovalLocal,
  type ApprovalView,
  type InboxItem,
  type PendingApproval,
} from '@/lib/inbox';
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

function kindColor(item: InboxItem, theme: Theme): string {
  return item.kind === 'approval' || item.kind === 'job_failed' || item.kind === 'alert' ? theme.danger : theme.accent;
}

const RESOLVED_COPY: Record<ApprovalChoice, string> = { once: 'Approved once', deny: 'Denied' };

export function approvalStatusText(view: ApprovalView): string {
  switch (view.status) {
    case 'pending':
      return view.secondsLeft === null ? 'Waiting for you' : `Expires in ${formatCountdown(view.secondsLeft)}`;
    case 'sending':
      return 'Sending…';
    case 'resolved':
      return view.choice ? RESOLVED_COPY[view.choice] : 'Answered';
    case 'expired':
      return 'Expired: Hermes denied it';
    case 'closed':
      return 'No longer waiting for an answer';
  }
}

type CardProps = {
  item: InboxItem;
  now: number;
  /** Approval only. */
  local?: ApprovalLocal;
  online: boolean;
  onPress?: () => void;
  onAnswer?: (choice: ApprovalChoice) => void;
  /** The item page: show the whole body. */
  expanded?: boolean;
};

export function InboxCard({ item, now, local = { phase: 'idle' }, online, onPress, onAnswer, expanded }: CardProps) {
  const theme = useTheme();
  const unread = item.readAt === null;
  const body = item.kind === 'approval' ? null : item.body;
  const content = (
    <>
      <View style={styles.headRow}>
        {unread ? <View testID="unread-dot" style={[styles.dot, { backgroundColor: theme.accent }]} /> : null}
        <Text style={[styles.kind, { color: kindColor(item, theme) }]}>{KIND_LABEL[item.kind]}</Text>
        <Text style={[styles.when, { color: theme.textDim }]}>{when(item.createdAt)}</Text>
      </View>
      <Text style={[styles.title, { color: theme.text, fontWeight: unread ? '700' : '500' }]} numberOfLines={expanded ? undefined : 2}>
        {item.title}
      </Text>
      {body ? (
        expanded ? (
          <View testID="inbox-card-body" style={styles.bodyMd}>
            <Markdown value={body} />
          </View>
        ) : (
          // The list preview stays plain text (it truncates), with the markdown syntax stripped.
          <Text testID="inbox-card-body" style={[styles.body, { color: theme.textDim }]} numberOfLines={3}>
            {speakableText(body)}
          </Text>
        )
      ) : null}
      {item.kind === 'approval' ? (
        <ApprovalBlock item={item} now={now} local={local} online={online} onAnswer={onAnswer} />
      ) : null}
    </>
  );
  // Nothing to press (the item page): a plain View. A disabled Pressable is still an
  // accessible "button" that groups its children, which hides markdown links from screen readers.
  if (!onPress) {
    return (
      <View testID={`inbox-card-${item.eventId}`} style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}>
        {content}
      </View>
    );
  }
  return (
    <Pressable
      testID={`inbox-card-${item.eventId}`}
      accessibilityRole="button"
      accessibilityLabel={`${KIND_LABEL[item.kind]}${unread ? ', unread' : ''}: ${item.title}`}
      onPress={onPress}
      style={({ pressed }) => [
        styles.card,
        { backgroundColor: theme.surface, borderColor: theme.border, opacity: pressed ? 0.85 : 1 },
      ]}
    >
      {content}
    </Pressable>
  );
}

/** R4: the command this notification's approval is about, as the bridge has it. */
type Detail = { phase: 'loading' } | { phase: 'ready'; approval: PendingApproval } | { phase: 'unavailable' };

function useApprovalDetail(item: InboxItem, wanted: boolean, online: boolean): Detail {
  const client = useInboxClient();
  const [detail, setDetail] = useState<Detail>({ phase: 'loading' });
  const { sessionId, runId, approvalId } = item;
  useEffect(() => {
    if (!wanted) return;
    if (!client || !sessionId || !runId || !approvalId) {
      setDetail({ phase: 'unavailable' });
      return;
    }
    let alive = true;
    setDetail({ phase: 'loading' });
    client.pendingApprovals(sessionId, runId).then(
      (list) => {
        if (!alive) return;
        const p = pendingFor({ approvalId }, list);
        setDetail(p ? { phase: 'ready', approval: p } : { phase: 'unavailable' });
      },
      () => {
        if (alive) setDetail({ phase: 'unavailable' });
      },
    );
    return () => {
      alive = false;
    };
  }, [client, sessionId, runId, approvalId, wanted, online]);
  return detail;
}

function ApprovalBlock({
  item,
  now,
  local,
  online,
  onAnswer,
}: {
  item: InboxItem;
  now: number;
  local: ApprovalLocal;
  online: boolean;
  onAnswer?: (choice: ApprovalChoice) => void;
}) {
  const theme = useTheme();
  const view = approvalView(item, local, now);
  const routable = item.sessionId !== null && item.runId !== null && item.approvalId !== null;
  const showButtons = view.status === 'pending' || view.status === 'sending';
  const detail = useApprovalDetail(item, view.status === 'pending' && routable, online);
  const enabled = canAnswer(view) && online && routable && !!onAnswer;
  // Approve only what was shown: the fetched command, for this notification's approval_id.
  const shown = detail.phase === 'ready' && detail.approval.approvalId === item.approvalId ? detail.approval : null;
  return (
    <View>
      {shown?.description ? (
        <Text testID="approval-description" style={[styles.status, { color: theme.text }]}>
          {shown.description}
        </Text>
      ) : null}
      {shown?.command ? (
        <Text testID="approval-command" style={[styles.command, { backgroundColor: theme.code, color: theme.text }]} selectable>
          {shown.command}
        </Text>
      ) : null}
      {view.status === 'pending' && routable && detail.phase === 'loading' ? (
        <Text testID="approval-detail" style={[styles.status, { color: theme.textDim }]}>
          Loading the command…
        </Text>
      ) : null}
      {view.status === 'pending' && routable && detail.phase === 'unavailable' ? (
        <Text testID="approval-detail" style={[styles.status, { color: theme.textDim }]}>
          Can’t show the command, so it can’t be approved here. You can still deny it.
        </Text>
      ) : null}
      <Text testID="approval-status" style={[styles.status, { color: view.status === 'pending' ? theme.danger : theme.textDim }]}>
        {approvalStatusText(view)}
      </Text>
      {view.status === 'pending' && view.error ? <Text style={[styles.status, { color: theme.danger }]}>{view.error}</Text> : null}
      {showButtons && !routable ? (
        <Text style={[styles.status, { color: theme.textDim }]}>This request can’t be answered from the phone.</Text>
      ) : null}
      {showButtons && routable && !online ? (
        <Text style={[styles.status, { color: theme.textDim }]}>Offline: answer when your box is reachable.</Text>
      ) : null}
      {showButtons ? (
        <View style={styles.buttons}>
          <ApprovalButton
            label="Approve once"
            busy={view.status === 'sending' && view.choice === 'once'}
            disabled={!enabled || !shown}
            onPress={() => onAnswer?.('once')}
            bg={theme.accent}
            fg={theme.accentText}
          />
          <ApprovalButton
            label="Deny"
            busy={view.status === 'sending' && view.choice === 'deny'}
            disabled={!enabled}
            onPress={() => onAnswer?.('deny')}
            bg={theme.surfaceAlt}
            fg={theme.text}
          />
        </View>
      ) : null}
    </View>
  );
}

function ApprovalButton(p: { label: string; busy: boolean; disabled: boolean; onPress: () => void; bg: string; fg: string }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={p.label}
      accessibilityState={{ disabled: p.disabled, busy: p.busy }}
      disabled={p.disabled}
      onPress={p.onPress}
      style={({ pressed }) => [styles.button, { backgroundColor: p.bg, opacity: p.disabled ? 0.4 : pressed ? 0.8 : 1 }]}
    >
      {p.busy ? <ActivityIndicator color={p.fg} /> : <Text style={[styles.buttonText, { color: p.fg }]}>{p.label}</Text>}
    </Pressable>
  );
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
      <View style={[StyleSheet.absoluteFill, styles.swipeBg, { backgroundColor: theme.surfaceAlt }]}>
        <Text style={{ color: theme.textDim }}>Dismiss</Text>
        <Text style={{ color: theme.textDim }}>Dismiss</Text>
      </View>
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
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 14 },
  headRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 6 },
  dot: { width: 8, height: 8, borderRadius: 4, marginRight: 6 },
  kind: { fontSize: 12, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5, flex: 1 },
  when: { fontSize: 12 },
  title: { fontSize: 16 },
  body: { fontSize: 14, lineHeight: 20, marginTop: 4 },
  bodyMd: { marginTop: 4 },
  command: { fontFamily: 'monospace', fontSize: 13, padding: 10, borderRadius: 8, marginTop: 8 },
  status: { fontSize: 13, marginTop: 8 },
  buttons: { flexDirection: 'row', gap: 10, marginTop: 10 },
  button: { flex: 1, minHeight: 44, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  buttonText: { fontSize: 15, fontWeight: '600' },
  swipeWrap: { marginHorizontal: 16, marginVertical: 5 },
  swipeBg: { borderRadius: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20 },
});

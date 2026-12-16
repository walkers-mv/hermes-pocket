/**
 * The ONE generic card renderer. The bridge renders every card kind to HTML, so a
 * new kind of card needs no app release. Lockdown matches the artifact viewer:
 * only the card's own signed page loads, no injected JS, no onMessage, no new
 * windows, no file access. Buttons are `hermes-action:<id>` links that this view
 * intercepts and maps to the card's declared (closed-set) actions.
 * Offline, or if the page fails, the card's plain text is shown instead.
 *
 * Height: the page reports it as document.title = "h:<px>" (see bridge
 * cards/render.py). react-native-webview has no title-change event, so after load
 * the page also mirrors each new height into the URL fragment; that same-document
 * navigation delivers navigation state with the current title.
 *
 * A card about an artifact also opens it when the frame is tapped, so the full page
 * is always reachable even if the card renders clipped. Card buttons win: a button
 * tap navigates to hermes-action: within FRAME_TAP_DELAY_MS and cancels the frame tap.
 *
 * Approval cards (W2-A1) are the exception: bridge-authored `kind: approval` cards
 * render natively, never as a page, so the phone controls exactly which answers
 * exist (Approve once / Deny; never 'session' or 'always') and shows the
 * sending / resolved / expired states the page can't know.
 */
import { memo, useEffect, useRef, useState } from 'react';
import type { GestureResponderEvent } from 'react-native';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';
import {
  artifactTitle,
  FRAME_TAP_DELAY_MS,
  heightFromNav,
  isTap,
  navDecision,
  type Card,
  type CardAction,
  type TouchPoint,
} from '@/lib/cards';
import { APPROVAL_ACTION_COPY, approvalActions, approvalFromCard } from '@/lib/approvals';
import { approvalButtons, chatApprovalView } from '@/lib/chatSurface';
import { canAnswer, formatCountdown, type ApprovalLocal, type ApprovalView } from '@/lib/inbox';
import { fonts, useTheme } from './theme';

/** What an approval card needs from the chat (CardView never posts by itself). */
export type ApprovalProps = {
  local: ApprovalLocal;
  /** The approval.responded choice matched to this card, if one arrived. */
  answer: string | null | undefined;
  /** The card's run is still the chat's live run. */
  runLive: boolean;
  onAnswer: (choice: 'once' | 'deny') => void;
};

type Props = {
  card: Card;
  baseUrl: string | null;
  online: boolean;
  onAction: (action: CardAction) => void;
  approval?: ApprovalProps;
};

function CardViewImpl({ card, baseUrl, online, onAction, approval }: Props) {
  if (card.approval) return <ApprovalCard card={card} online={online} approval={approval} />;
  if (card.kind === 'artifact' && card.artifactId) return <ArtifactRow card={card} artifactId={card.artifactId} onAction={onAction} />;
  return <PageCard card={card} baseUrl={baseUrl} online={online} onAction={onAction} />;
}

function PageCard({ card, baseUrl, online, onAction }: Omit<Props, 'approval'>) {
  const theme = useTheme();
  const [height, setHeight] = useState(card.height);
  const [failed, setFailed] = useState(false);
  const touch = useRef<TouchPoint | null>(null);
  const pendingOpen = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelOpen = () => {
    if (pendingOpen.current) clearTimeout(pendingOpen.current);
    pendingOpen.current = null;
  };
  useEffect(() => cancelOpen, []);

  if (!online || failed || !baseUrl || !card.renderUrl) {
    return <CardText card={card} onAction={onAction} />;
  }
  const pageUrl = `${baseUrl}${card.renderUrl}`;
  const onNav = (title: unknown, url?: unknown) => {
    const h = heightFromNav(title, url);
    if (h !== null && h !== height) setHeight(h);
  };
  const point = (e: GestureResponderEvent): TouchPoint => ({
    x: e.nativeEvent.pageX,
    y: e.nativeEvent.pageY,
    t: Date.now(),
  });
  const artifactId = card.artifactId;
  // Raw touch events only observe: they never become the responder, so the WebView
  // and the message list still get every touch.
  const tapProps = artifactId
    ? {
        onTouchStart: (e: GestureResponderEvent) => {
          touch.current = point(e);
        },
        onTouchCancel: () => {
          touch.current = null;
        },
        onTouchEnd: (e: GestureResponderEvent) => {
          const tap = isTap(touch.current, point(e));
          touch.current = null;
          if (!tap) return;
          cancelOpen();
          pendingOpen.current = setTimeout(() => {
            pendingOpen.current = null;
            onAction({ type: 'open_artifact', artifact: artifactId });
          }, FRAME_TAP_DELAY_MS);
        },
      }
    : {};

  return (
    <View style={[styles.frame, { height }]} accessibilityLabel={card.text} {...tapProps}>
      <WebView
        source={{ uri: pageUrl }}
        // '*' on purpose: react-native-webview opens any URL that fails originWhitelist
        // in the OS browser. The real allowlist is onShouldStartLoadWithRequest.
        originWhitelist={['*']}
        onShouldStartLoadWithRequest={(req) => {
          const d = navDecision(req.url, pageUrl);
          if (d.kind === 'action') {
            cancelOpen(); // the button wins over the frame tap
            const button = card.buttons.find((b) => b.id === d.buttonId);
            if (button) onAction(button.action);
            return false;
          }
          return d.kind === 'allow';
        }}
        onLoadEnd={(e) => onNav(e.nativeEvent.title, e.nativeEvent.url)}
        onNavigationStateChange={(n) => onNav(n.title, n.url)}
        onError={() => setFailed(true)}
        onHttpError={() => setFailed(true)}
        onRenderProcessGone={() => setFailed(true)}
        javaScriptEnabled // the kit's charts; card pages carry no agent-written JS
        domStorageEnabled={false}
        setSupportMultipleWindows={false}
        javaScriptCanOpenWindowsAutomatically={false}
        allowFileAccess={false}
        allowsLinkPreview={false}
        mixedContentMode="never"
        scrollEnabled={false}
        nestedScrollEnabled={false}
        overScrollMode="never"
        style={{ backgroundColor: 'transparent' }}
        containerStyle={{ backgroundColor: theme.bg }}
      />
    </View>
  );
}

/**
 * RD-A2 (wireframe pin 3): a bridge artifact card as one native row: title,
 * "Artifact · opens full screen", ›. Tapping opens /artifact/[id] (the screen's
 * open_artifact handler, as before). Works offline too (the viewer says so).
 */
function ArtifactRow({ card, artifactId, onAction }: { card: Card; artifactId: string; onAction: (a: CardAction) => void }) {
  const theme = useTheme();
  const title = artifactTitle(card);
  return (
    <Pressable
      testID={`artifact-row-${card.id}`}
      onPress={() => onAction({ type: 'open_artifact', artifact: artifactId })}
      accessibilityRole="button"
      accessibilityLabel={`${title}. Artifact, opens full screen`}
      style={({ pressed }) => [styles.artifact, { backgroundColor: theme.card, borderColor: theme.cardEdge, boxShadow: theme.cardShadow, opacity: pressed ? 0.75 : 1 }]}
    >
      <View style={[styles.artifactThumb, { backgroundColor: theme.surfaceAlt }]}>
        {/* A page glyph, not an empty box that reads as a failed image (thumbnails deferred, D2). */}
        <View style={[styles.artifactPage, { borderColor: theme.textDim }]}>
          <View style={[styles.artifactLine, { backgroundColor: theme.textDim }]} />
          <View style={[styles.artifactLine, styles.artifactLineShort, { backgroundColor: theme.textDim }]} />
        </View>
      </View>
      <View style={styles.artifactBody}>
        <Text style={[styles.artifactTitle, { color: theme.text }]} numberOfLines={2}>
          {title}
        </Text>
        <Text style={[styles.artifactSub, { color: theme.textDim }]}>Artifact · opens full screen</Text>
      </View>
      <Text style={[styles.artifactChevron, { color: theme.textDim }]}>›</Text>
    </Pressable>
  );
}

/** Text fallback: offline, failed render, or no render URL. Buttons still work. */
function CardText({ card, onAction }: { card: Card; onAction: (a: CardAction) => void }) {
  const theme = useTheme();
  return (
    <View style={[styles.textCard, { backgroundColor: theme.card, borderColor: theme.cardEdge, boxShadow: theme.cardShadow }]}>
      <Text selectable style={[styles.text, { color: theme.text }]}>
        {card.text || 'Card'}
      </Text>
      {card.buttons.length > 0 && (
        <View style={styles.buttons}>
          {card.buttons.map((b) => (
            <Pressable
              key={b.id}
              onPress={() => onAction(b.action)}
              accessibilityRole="button"
              style={({ pressed }) => [styles.button, { borderColor: theme.border, opacity: pressed ? 0.6 : 1 }]}
            >
              <Text style={[styles.buttonText, { color: theme.link }]}>{b.label}</Text>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}

const RESOLVED: Record<'once' | 'deny', string> = { once: 'Approved once', deny: 'Denied' };

export function approvalStatusLine(view: ApprovalView): string {
  switch (view.status) {
    case 'pending':
      return view.error ?? (view.secondsLeft === null ? 'Hermes is waiting for you.' : `Expires in ${formatCountdown(view.secondsLeft)}`);
    case 'sending':
      return 'Sending…';
    case 'resolved':
      return view.choice ? RESOLVED[view.choice] : 'Answered';
    case 'expired':
      return 'Expired: unanswered, so Hermes denied it';
    case 'closed':
      return 'No longer waiting for an answer';
  }
}

/**
 * The bridge's approval card, native: Approve once / Deny, then a status line.
 * R1 (fix round 2): shows the STRUCTURED card.approval.description and .command (whole,
 * selectable, mono), never card.text: the fallback is clipped shorter than the command and
 * must not stand in for it. Approve only when approvalActions allows it AND the command
 * rendered here is exactly the command the model approves.
 */
function ApprovalCard({ card, online, approval }: { card: Card; online: boolean; approval?: ApprovalProps }) {
  const theme = useTheme();
  const [now, setNow] = useState(() => Date.now() / 1000);
  const ticking = card.approval?.expiresAt != null && approval?.runLive !== false;
  useEffect(() => {
    if (!ticking) return;
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, [ticking]);
  const view = chatApprovalView(card, {
    local: approval?.local ?? { phase: 'idle' },
    answer: approval?.answer,
    runLive: approval?.runLive ?? false,
    nowSec: now,
  });
  const live = canAnswer(view) && online && !!approval;
  // N2: a bound approval always offers Deny, even if the card's action list left it out.
  // Approve appears only when the bridge offered it (and is gated below).
  const offered = approvalButtons(card);
  const buttons =
    card.approval && !offered.some((b) => b.choice === 'deny') ? [...offered, { id: 'deny', label: 'Deny', choice: 'deny' as const }] : offered;
  const done = view.status === 'resolved' || view.status === 'expired' || view.status === 'closed';
  // F1/F2: the shared rule. Approve needs the whole structured command; the fallback text
  // (shown above) is display-only, so a card without one offers Deny alone.
  const model = approvalFromCard(card, '', null);
  const shownCommand = card.approval?.command ?? '';
  const shownDescription = (card.approval?.description ?? '').trim();
  const actions = model ? approvalActions(model, { canAnswer: live }) : { once: false, deny: false, always: false, reason: null };
  const onceOk = actions.once && !!shownCommand.trim() && shownCommand === model?.command;
  const enabledFor = (choice: 'once' | 'deny') => (choice === 'once' ? onceOk : actions.deny);
  // Why Approve is off, when it isn't just "not answerable right now" (sending, offline, answered).
  const reason = actions.reason ?? (model && shownCommand !== model.command ? APPROVAL_ACTION_COPY.incomplete : null);
  return (
    <View
      testID={`approval-${card.id}`}
      style={[styles.textCard, { backgroundColor: theme.warnBg, borderColor: theme.border }]}
      accessibilityLiveRegion="polite"
    >
      <Text style={[styles.approvalTitle, { color: theme.warnText }]}>Approval needed</Text>
      {!!shownDescription && (
        <Text selectable testID="approval-description" style={[styles.text, { color: theme.text }]}>
          {shownDescription}
        </Text>
      )}
      {shownCommand.trim() ? (
        <Text selectable testID="approval-command" style={[styles.approvalCommand, { color: theme.text, backgroundColor: theme.surface }]}>
          {shownCommand}
        </Text>
      ) : (
        !shownDescription && <Text style={[styles.text, { color: theme.text }]}>Hermes wants to run a command.</Text>
      )}
      {!done && buttons.length > 0 && (
        <View style={styles.buttons}>
          {buttons.map((b) => {
            const sending = view.status === 'sending' && view.choice === b.choice;
            const enabled = enabledFor(b.choice);
            return (
              <Pressable
                key={b.id}
                testID={`approval-${b.choice}`}
                onPress={() => enabled && approval?.onAnswer(b.choice)}
                disabled={!enabled}
                accessibilityRole="button"
                accessibilityState={{ disabled: !enabled }}
                style={({ pressed }) => [
                  styles.button,
                  {
                    borderColor: b.choice === 'deny' ? theme.danger : theme.accent,
                    backgroundColor: b.choice === 'once' ? theme.accent : 'transparent',
                    opacity: !enabled ? 0.45 : pressed ? 0.7 : 1,
                  },
                ]}
              >
                {sending ? (
                  <ActivityIndicator size="small" color={b.choice === 'once' ? theme.accentText : theme.danger} />
                ) : (
                  <Text style={[styles.buttonText, { color: b.choice === 'once' ? theme.accentText : theme.danger }]}>{b.label}</Text>
                )}
              </Pressable>
            );
          })}
        </View>
      )}
      {!done && !!reason && (
        <Text testID="approval-incomplete" style={[styles.approvalStatus, { color: theme.warnText }]}>
          {reason}
        </Text>
      )}
      <Text testID="approval-status" style={[styles.approvalStatus, { color: view.status === 'pending' && view.error ? theme.danger : theme.textDim }]}>
        {!online && !done ? 'Offline: answer when you’re back online.' : approvalStatusLine(view)}
      </Text>
    </View>
  );
}

export const CardView = memo(CardViewImpl);

const styles = StyleSheet.create({
  frame: { marginTop: 8, borderRadius: 14, overflow: 'hidden' },
  textCard: { marginTop: 8, borderRadius: 16, borderWidth: 1, padding: 14 },
  text: { fontSize: 15, lineHeight: 21, fontFamily: fonts.regular },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  button: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 7 },
  buttonText: { fontSize: 14, fontFamily: fonts.semibold },
  approvalCommand: { fontFamily: 'monospace', fontSize: 12, lineHeight: 17, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, marginTop: 6 },
  approvalTitle: { fontSize: 13, fontFamily: fonts.bold, marginBottom: 4 },
  approvalStatus: { fontSize: 12, marginTop: 8, fontFamily: fonts.regular },
  artifact: { marginTop: 8, minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 16, borderWidth: 1, paddingHorizontal: 12, paddingVertical: 10 },
  artifactThumb: { width: 44, height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  artifactPage: { width: 18, height: 22, borderWidth: 1.5, borderRadius: 3, paddingHorizontal: 3, paddingTop: 5, gap: 3 },
  artifactLine: { height: 1.5, borderRadius: 1 },
  artifactLineShort: { width: '60%' },
  artifactBody: { flex: 1, minWidth: 0, gap: 2 },
  artifactTitle: { fontSize: 13, fontFamily: fonts.semibold },
  artifactSub: { fontSize: 12, fontFamily: fonts.regular },
  artifactChevron: { fontSize: 20, fontFamily: fonts.regular },
});

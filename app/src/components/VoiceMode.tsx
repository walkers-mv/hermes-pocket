/**
 * V3 + V4 voice mode: a full-screen, hands-free, half-duplex loop over the open
 * chat (Wave 3c VB). It uses the chat screen's own
 * useChat (send path, streaming state, approval cards); it never opens a second
 * stream.
 *
 *   enter: readiness() must be READY, then ensureMicPermission() must be granted
 *          (listenOnce never prompts); otherwise the screen refuses with the reason.
 *   loop:  listen once → send → wait for the reply → speak it → listen again.
 *   tap anywhere: interrupt (stop TTS, listen) / finish listening / resume.
 *   Stop button, Android back, app background or screen lock: the mode ends.
 *   keep-awake while open.
 *   approvals (D13): read aloud, mic closed, answered only by tapping the card's
 *          own Approve once / Deny buttons. Nothing heard can answer.
 */
import { useKeepAwake } from 'expo-keep-awake';
import { router } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';
import type { Card } from '@/lib/cards';
import type { ChatItem } from '@/lib/chat';
import { VoiceLoopController } from '@/voice/controller';
import { pendingApproval } from '@/voice/approval';
import { approvalSpeech, initialLoop, turnOutcome, type LoopEvent, type LoopState, type Phase } from '@/voice/loop';
// Relative (not @/) so jest can mock it before lane voice-ptt's stt.ts is merged.
import * as stt from '../voice/stt';
import * as tts from '@/voice/tts';
import { CardView } from './CardView';
import type { ApprovalContext } from './MessageBubble';
import { AccentHalo, Backdrop } from './glass';
import { fonts, useTheme } from './theme';

/** Chat header button glyph: a small waveform (same stroke style as HeaderIcons). */
export function VoiceModeIcon({ color, size = 22 }: { color: string; size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={1.8} strokeLinecap="round">
      <Path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4" />
    </Svg>
  );
}

type Props = {
  items: ChatItem[];
  busy: boolean;
  /**
   * The chat's send path. Return false when the dictated text was NOT taken (e.g. the
   * chat's tool scope blocks it and kept the text in its message box); voice mode then
   * says so in place. Anything else (void from the launcher, an older host's result) = taken.
   */
  send: (text: string) => unknown;
  approvals: ApprovalContext;
  online: boolean;
  onClose: () => void;
};

const TITLES: Record<Phase, string> = {
  checking: 'Getting ready…',
  refused: 'Voice mode isn’t available',
  listening: 'Listening…',
  thinking: 'Hermes is thinking…',
  speaking: 'Hermes is speaking',
  approval: 'Approval needed',
  paused: 'Paused',
  ended: 'Voice mode ended',
};

const HINTS: Partial<Record<Phase, string>> = {
  listening: 'Speak now. Tap anywhere when you’re done.',
  thinking: 'Your message was sent.',
  speaking: 'Tap anywhere to interrupt and talk.',
  approval: 'Answer by tapping a button below. Spoken answers are ignored.',
};

const VERDICT_TEXT: Record<string, string> = {
  NO_ON_DEVICE_SERVICE: 'This phone has no on-device speech recognizer.',
  MODEL_NOT_INSTALLED: 'The on-device speech model for your language isn’t installed.',
  ANDROID_TOO_OLD: 'On-device speech recognition needs Android 13 or newer.',
  UNKNOWN: 'Hermes couldn’t confirm on-device speech recognition on this phone.',
};

const MIC_EXPLAIN =
  'Voice mode listens with the microphone and recognises speech on this phone only. No audio is saved or sent; only the words you say are sent to Hermes as a message.';

const explainMic = () =>
  new Promise<boolean>((resolve) =>
    Alert.alert('Microphone', MIC_EXPLAIN, [
      { text: 'Not now', style: 'cancel', onPress: () => resolve(false) },
      { text: 'Continue', onPress: () => resolve(true) },
    ], { cancelable: true, onDismiss: () => resolve(false) }),
  );

const NOT_SENT = 'Not sent: kept in the chat’s message box.';

/** Longest command read aloud; longer ones are pointed at, never read clipped. */
const SPOKEN_COMMAND_MAX = 200;

/**
 * R1: what voice mode says about an approval, from the STRUCTURED fields (never card.text,
 * whose command is clipped). A long command isn't read out part-way: the screen shows it whole.
 */
export function approvalSpeechText(card: Card): string {
  const desc = (card.approval?.description ?? '').trim();
  const cmd = (card.approval?.command ?? '').trim();
  const said = !cmd ? '' : cmd.length <= SPOKEN_COMMAND_MAX ? cmd : 'the command is on the screen';
  return [desc, said].filter(Boolean).join(' — ');
}

export function VoiceMode({ items, busy, send, approvals, online, onClose }: Props) {
  useKeepAwake('hermes-voice', { suppressDeactivateWarnings: true });
  const theme = useTheme();
  const [loop, setLoop] = useState<LoopState>(initialLoop);

  // Latest props for the controller's callbacks.
  const latest = useRef({ items, busy });
  useEffect(() => {
    latest.current = { items, busy };
  });

  /** The turn the loop is waiting on: whether the chat went busy, and where its items start. */
  const turn = useRef<{ sawBusy: boolean; base: number } | null>(null);
  const checking = useRef(true);

  // One controller per mount (StrictMode's dev re-mount gets a fresh one).
  const ctrlRef = useRef<VoiceLoopController | null>(null);
  const fire = useCallback((e: LoopEvent) => ctrlRef.current?.dispatch(e), []);
  const wire = useRef<{ send: (text: string) => void; onClose: () => void }>({ send: () => {}, onClose: () => {} });
  useEffect(() => {
    wire.current = {
      send: (text) => {
        turn.current = { sawBusy: false, base: items.length };
        if (send(text) === false) {
          turn.current = null;
          // After this dispatch finishes (we're inside the controller's `send` effect).
          queueMicrotask(() => fire({ type: 'replyFailed', message: NOT_SENT }));
        }
      },
      onClose,
    };
  });

  // Enter: readiness, then the mic permission (with an explanation before any system prompt).
  useEffect(() => {
    let cancelled = false;
    const ctrl = new VoiceLoopController({
      stt,
      tts,
      send: (text) => wire.current.send(text),
      onClose: () => wire.current.onClose(),
      onState: setLoop,
    });
    ctrlRef.current = ctrl;
    checking.current = true;
    (async () => {
      try {
        const r = await stt.readiness();
        if (cancelled) return;
        if (r.verdict !== 'READY') {
          fire({ type: 'refused', message: `${VERDICT_TEXT[r.verdict] ?? VERDICT_TEXT.UNKNOWN} (${r.reason})` });
          return;
        }
        const p = await stt.ensureMicPermission({ explain: explainMic });
        if (cancelled) return;
        if (p !== 'granted') {
          fire({
            type: 'refused',
            message:
              p === 'blocked'
                ? 'Microphone access is blocked. Allow it for Hermes in Android settings.'
                : 'Voice mode needs microphone access.',
          });
          return;
        }
      } catch {
        if (!cancelled) fire({ type: 'refused', message: VERDICT_TEXT.UNKNOWN });
        return;
      } finally {
        if (!cancelled) checking.current = false;
      }
      if (cancelled) return;
      // The permission dialog can background the activity; a real lock meanwhile still ends it.
      if (AppState.currentState !== 'active') {
        fire({ type: 'background' });
        return;
      }
      const isBusy = latest.current.busy;
      if (isBusy) turn.current = { sawBusy: true, base: latest.current.items.length };
      fire({ type: 'ready', busy: isBusy });
    })();
    return () => {
      cancelled = true;
      ctrl.dispose();
      if (ctrlRef.current === ctrl) ctrlRef.current = null;
    };
  }, [fire]);

  // Background or lock ends the mode (not while the permission dialog is up).
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active' && !checking.current) fire({ type: 'background' });
    });
    return () => sub.remove();
  }, [fire]);

  // The reply: once the chat has been busy and is idle again.
  useEffect(() => {
    const t = turn.current;
    if (!t) return;
    if (busy) t.sawBusy = true;
    const out = turnOutcome(items, busy, t.sawBusy, t.base);
    if (!out) return;
    turn.current = null;
    fire(out.kind === 'reply' ? { type: 'replyDone', text: out.text } : { type: 'replyFailed', message: out.message });
  }, [items, busy, fire]);

  // Approvals: tick while one is up so an expiry is noticed.
  const [now, setNow] = useState(() => Date.now() / 1000);
  const inApproval = loop.phase === 'approval';
  useEffect(() => {
    if (!inApproval) return;
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, [inApproval]);
  const pending = pendingApproval(items, approvals, now);
  const pendingId = pending?.card.id ?? null;
  const pendingText = pending ? approvalSpeechText(pending.card) : '';
  const started = loop.phase !== 'checking' && loop.phase !== 'refused';
  useEffect(() => {
    if (!started) return;
    if (pendingId) fire({ type: 'approvalPending', cardId: pendingId, text: approvalSpeech(pendingText) });
    else fire({ type: 'approvalCleared', busy });
  }, [started, pendingId, pendingText, busy, fire]);

  const onTap = useCallback(() => fire({ type: 'tap' }), [fire]);
  const onStop = useCallback(() => fire({ type: 'stop' }), [fire]);

  const phase = loop.phase;
  const lastUser = [...items].reverse().find((it) => it.role === 'user');
  const queued = phase === 'thinking' && lastUser?.status === 'queued';
  const hint = phase === 'paused' || phase === 'refused' ? loop.message : queued ? 'Queued: it sends when you’re back online.' : HINTS[phase];
  const shownText = phase === 'listening' ? loop.partial : loop.lastHeard;

  return (
    <Modal visible animationType="slide" presentationStyle="fullScreen" statusBarTranslucent onRequestClose={onStop}>
      {/* A Modal sits outside GlassRoot: it paints its own canvas (bg + orbs). */}
      <Backdrop />
      <SafeAreaView style={styles.flex}>
        <Pressable
          testID="voice-surface"
          style={styles.surface}
          onPress={onTap}
          accessibilityRole="button"
          accessibilityLabel={phase === 'speaking' ? 'Interrupt and talk' : phase === 'listening' ? 'Done talking' : phase === 'paused' ? 'Talk' : TITLES[phase]}
        >
          <View style={styles.orbBox}>
            {/* Listening: the accent glow around the orb (iOS shadow; elsewhere a static halo). */}
            {phase === 'listening' && Platform.OS !== 'ios' && <AccentHalo width={ORB} height={ORB} radius={ORB / 2} spread={22} />}
            <View
              style={[
                styles.orb,
                {
                  borderColor: phase === 'listening' ? theme.accent : theme.cardEdge,
                  backgroundColor: phase === 'approval' ? theme.warnBg : theme.card,
                },
                phase === 'listening' && Platform.OS === 'ios' && { shadowColor: theme.accent, shadowOpacity: 0.55, shadowRadius: theme.glow.radius, shadowOffset: { width: 0, height: 0 } },
              ]}
            />
          </View>
          <Text testID="voice-phase" style={[styles.title, { color: theme.text }]} accessibilityLiveRegion="polite">
            {TITLES[phase]}
          </Text>
          {!!hint && <Text style={[styles.hint, { color: phase === 'refused' ? theme.danger : theme.textDim }]}>{hint}</Text>}
          {!!shownText && phase !== 'approval' && phase !== 'refused' && (
            <Text style={[styles.heard, { color: theme.text }]} numberOfLines={4}>
              {shownText}
            </Text>
          )}
          {phase === 'approval' && pending && (
            // R1: the whole structured command must be reachable on screen (CardView gates Approve on it).
            <ScrollView testID="voice-approval-scroll" style={styles.card} contentContainerStyle={styles.cardContent}>
              <CardView card={pending.card} baseUrl={null} online={online} onAction={() => {}} approval={pending.props} />
            </ScrollView>
          )}
        </Pressable>
        <View style={styles.bottom}>
          {phase === 'refused' && (
            <Pressable
              testID="voice-open-check"
              onPress={() => {
                onStop();
                router.push('/settings/voice-diagnostics');
              }}
              accessibilityRole="button"
              style={[styles.secondary, { borderColor: theme.chipBorder, backgroundColor: theme.surface }]}
            >
              <Text style={[styles.secondaryText, { color: theme.text }]}>Voice check</Text>
            </Pressable>
          )}
          <Pressable
            testID="voice-stop"
            onPress={onStop}
            accessibilityRole="button"
            accessibilityLabel={phase === 'refused' ? 'Close voice mode' : 'Stop voice mode'}
            style={({ pressed }) => [styles.stop, { backgroundColor: theme.danger, opacity: pressed ? 0.7 : 1 }]}
          >
            <Text style={[styles.stopText, { color: theme.onDanger }]}>{phase === 'refused' ? 'Close' : 'Stop'}</Text>
          </Pressable>
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const ORB = 140;

const styles = StyleSheet.create({
  flex: { flex: 1 },
  surface: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24, gap: 14 },
  orbBox: { width: ORB, height: ORB, marginBottom: 12 },
  orb: { width: ORB, height: ORB, borderRadius: ORB / 2, borderWidth: 3 },
  title: { fontSize: 26, fontFamily: fonts.semibold, letterSpacing: -0.6, textAlign: 'center' },
  hint: { fontSize: 15, lineHeight: 21, textAlign: 'center', fontFamily: fonts.regular },
  heard: { fontSize: 18, lineHeight: 25, textAlign: 'center', marginTop: 8, fontFamily: fonts.regular },
  card: { alignSelf: 'stretch', flexGrow: 0, maxHeight: '60%' },
  cardContent: { paddingBottom: 4 },
  bottom: { paddingHorizontal: 24, paddingBottom: 24, gap: 12 },
  secondary: { borderWidth: 1, borderRadius: 999, paddingVertical: 14, alignItems: 'center' },
  secondaryText: { fontSize: 17, fontFamily: fonts.semibold },
  stop: { borderRadius: 999, paddingVertical: 16, alignItems: 'center' },
  stopText: { fontSize: 18, fontFamily: fonts.semibold },
});

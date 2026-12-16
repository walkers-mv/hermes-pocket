/**
 * RD lane `launcher`: B1 bottom dock — text input above a primary ≥ 72dp hold-to-talk mic.
 *
 * Interaction:
 * - Hold mic (onLongPress): dictate into the text field via `src/voice/stt.ts` (read-only).
 * - Release mic (onPressOut after hold): stop dictation and send if there is text.
 * - Tap mic (onPress without hold): enter full VoiceMode.
 * - Typed text: Send button / keyboard submit sends via C4 (`onSend`).
 *
 * Follows D14 (no mic permission prompt until first use, explained first) and V0 fail-closed
 * on-device gate. Never logs dictated or typed text.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { MicIcon } from '@/components/MicIcon';
import { useTheme } from '@/components/theme';
import { explainMic, joinDraft, noticeFor, permissionNotice, runNoticeAction, type PttNotice, type PttPhase } from '@/voice/ptt';
import * as stt from '@/voice/stt';

export const HOLD_DELAY_MS = 250;
export const MIC_BUTTON_SIZE = 76;

export type HoldMicDockProps = {
  draft: string;
  onChangeDraft: (text: string) => void;
  /** C4 send callback (creates session + pushes `/session/[id]` with `{draft, send:'1'}`). */
  onSend: (text: string) => void | Promise<void>;
  /** Tap (not hold) opens full VoiceMode. */
  onEnterVoiceMode: () => void;
  /** True while a C4 send is in flight. */
  sending?: boolean;
  /** True when offline / unpaired / bridge unreachable (disables sending). */
  sendDisabled?: boolean;
  /** External status/error notice from the screen (e.g. session creation failed). */
  errorNotice?: string | null;
  onDismissError?: () => void;
};

export function HoldMicDock({
  draft,
  onChangeDraft,
  onSend,
  onEnterVoiceMode,
  sending = false,
  sendDisabled = false,
  errorNotice = null,
  onDismissError,
}: HoldMicDockProps) {
  const theme = useTheme();
  const [phase, setPhase] = useState<PttPhase>('idle');
  const [pttNotice, setPttNotice] = useState<PttNotice | null>(null);

  const mountedRef = useRef(true);
  const genRef = useRef(0);
  const phaseRef = useRef<PttPhase>('idle');
  const draftRef = useRef(draft);
  const onChangeDraftRef = useRef(onChangeDraft);
  const onSendRef = useRef(onSend);
  const sendDisabledRef = useRef(sendDisabled);

  /** Tracks whether the current gesture crossed into a hold (vs a quick tap). */
  const isHoldRef = useRef(false);
  /** Tracks whether the finger has lifted since the hold began. */
  const releasedRef = useRef(false);
  /** True if listenOnce already finished with text while the user was still holding. */
  const sendOnReleaseRef = useRef(false);

  useEffect(() => {
    draftRef.current = draft;
    onChangeDraftRef.current = onChangeDraft;
    onSendRef.current = onSend;
    sendDisabledRef.current = sendDisabled;
  });

  const setPhaseSafe = useCallback((next: PttPhase) => {
    phaseRef.current = next;
    if (mountedRef.current) setPhase(next);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const gen = genRef;
    return () => {
      mountedRef.current = false;
      gen.current++;
      stt.abort();
    };
  }, []);

  // Android 14+ cuts background mic capture: finish with what was heard.
  useEffect(() => {
    if (phase !== 'listening') return;
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') void stt.stop();
    });
    return () => sub.remove();
  }, [phase]);

  const fail = useCallback(
    (n: PttNotice | null) => {
      setPhaseSafe('idle');
      if (mountedRef.current) setPttNotice(n);
    },
    [setPhaseSafe],
  );

  const startHold = useCallback(async () => {
    const g = ++genRef.current;
    const live = () => mountedRef.current && genRef.current === g;
    sendOnReleaseRef.current = false;
    setPhaseSafe('starting');
    setPttNotice(null);

    let v = await stt.readiness();
    if (stt.verdictNeedsMic(v)) {
      const p = await stt.ensureMicPermission({ explain: explainMic });
      if (!live()) return;
      if (p !== 'granted') return fail(permissionNotice(p));
      v = await stt.readiness();
    }
    if (!live()) return;
    if (v.verdict !== 'READY') return fail(noticeFor('not_ready'));

    const p = await stt.ensureMicPermission({ explain: explainMic });
    if (!live()) return;
    if (p !== 'granted') return fail(permissionNotice(p));

    // User already let go while readiness/permission checks were running: don't start listening.
    if (releasedRef.current) {
      setPhaseSafe('idle');
      return;
    }

    const base = draftRef.current;
    setPhaseSafe('listening');
    const r = await stt.listenOnce({
      onPartial: (t) => {
        if (live()) onChangeDraftRef.current(joinDraft(base, t));
      },
    });
    if (!live()) return;

    setPhaseSafe('idle');
    if ('text' in r) {
      const combined = joinDraft(base, r.text);
      onChangeDraftRef.current(combined);
      if (combined.trim()) {
        if (releasedRef.current) {
          if (!sendDisabledRef.current) void onSendRef.current(combined);
        } else {
          sendOnReleaseRef.current = true;
        }
      }
      return;
    }
    fail(noticeFor(r.error));
  }, [fail, setPhaseSafe]);

  const onMicPressIn = useCallback(() => {
    isHoldRef.current = false;
    releasedRef.current = false;
    sendOnReleaseRef.current = false;
  }, []);

  const onMicLongPress = useCallback(() => {
    if (sending) return;
    isHoldRef.current = true;
    releasedRef.current = false;
    if (phaseRef.current !== 'idle') return;
    void startHold().catch(() => fail(noticeFor('unknown')));
  }, [sending, startHold, fail]);

  const onMicPressOut = useCallback(() => {
    releasedRef.current = true;
    if (!isHoldRef.current) return;
    if (phaseRef.current === 'listening') {
      void stt.stop();
      return;
    }
    if (sendOnReleaseRef.current) {
      sendOnReleaseRef.current = false;
      const text = draftRef.current;
      if (text.trim() && !sendDisabledRef.current) {
        void onSendRef.current(text);
      }
    }
  }, []);

  const onMicPress = useCallback(() => {
    if (isHoldRef.current) {
      isHoldRef.current = false;
      return;
    }
    if (sending) return;
    setPttNotice(null);
    onEnterVoiceMode();
  }, [sending, onEnterVoiceMode]);

  const submitTyped = useCallback(() => {
    const trimmed = draftRef.current.trim();
    if (!trimmed || sending || sendDisabledRef.current) return;
    genRef.current++;
    if (phaseRef.current !== 'idle') stt.abort();
    setPhaseSafe('idle');
    void onSendRef.current(trimmed);
  }, [sending, setPhaseSafe]);

  const listening = phase === 'listening';
  const starting = phase === 'starting';
  const canSend = draft.trim().length > 0 && !sending && !sendDisabled;

  const caption = listening
    ? 'Listening… release to send'
    : starting
      ? 'Starting microphone…'
      : sending
        ? 'Opening chat…'
        : 'Hold to talk · tap for voice mode';

  return (
    <View style={[styles.dock, { borderTopColor: theme.border, backgroundColor: theme.bg }]} testID="launcher-dock">
      {pttNotice && (
        <View style={[styles.notice, { backgroundColor: theme.warnBg }]} testID="launcher-ptt-notice" accessibilityLiveRegion="polite">
          <Text style={[styles.noticeText, { color: theme.warnText }]}>{pttNotice.text}</Text>
          {pttNotice.action && (
            <Pressable
              onPress={() => runNoticeAction(pttNotice)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={pttNotice.action.label}
              testID="launcher-ptt-notice-action"
              style={styles.noticeAction}
            >
              <Text style={[styles.noticeActionText, { color: theme.accent }]}>{pttNotice.action.label}</Text>
            </Pressable>
          )}
          <Pressable
            onPress={() => setPttNotice(null)}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel="Dismiss voice notice"
            style={styles.noticeDismiss}
          >
            <Text style={{ color: theme.warnText }}>✕</Text>
          </Pressable>
        </View>
      )}

      {errorNotice && (
        <View style={[styles.notice, { backgroundColor: theme.warnBg }]} testID="launcher-error-notice" accessibilityLiveRegion="polite">
          <Text style={[styles.noticeText, { color: theme.warnText }]}>{errorNotice}</Text>
          {onDismissError && (
            <Pressable
              onPress={onDismissError}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Dismiss error"
              style={styles.noticeDismiss}
            >
              <Text style={{ color: theme.warnText }}>✕</Text>
            </Pressable>
          )}
        </View>
      )}

      <View style={styles.inputRow}>
        <TextInput
          value={draft}
          onChangeText={onChangeDraft}
          placeholder="Type, paste, or / for commands"
          placeholderTextColor={theme.textDim}
          multiline
          maxLength={8000}
          returnKeyType="send"
          blurOnSubmit={false}
          onSubmitEditing={submitTyped}
          editable={!sending}
          accessibilityLabel="Message"
          testID="launcher-input"
          style={[
            styles.input,
            {
              backgroundColor: theme.surface,
              color: theme.text,
              borderColor: listening ? theme.accent : 'transparent',
            },
          ]}
        />
        {draft.trim().length > 0 && (
          <Pressable
            onPress={submitTyped}
            disabled={!canSend}
            accessibilityRole="button"
            accessibilityLabel="Send message"
            accessibilityState={{ disabled: !canSend }}
            testID="launcher-send"
            style={({ pressed }) => [
              styles.sendBtn,
              {
                backgroundColor: theme.accent,
                opacity: !canSend ? 0.4 : pressed ? 0.75 : 1,
              },
            ]}
          >
            {sending ? (
              <ActivityIndicator size="small" color={theme.accentText} />
            ) : (
              <Text style={[styles.sendArrow, { color: theme.accentText }]}>↑</Text>
            )}
          </Pressable>
        )}
      </View>

      <View style={styles.micRow}>
        <View
          testID="launcher-mic-ring"
          style={[
            styles.micRing,
            { borderColor: listening ? theme.danger : 'transparent' },
          ]}
        >
          <Pressable
            onPressIn={onMicPressIn}
            onLongPress={onMicLongPress}
            onPressOut={onMicPressOut}
            onPress={onMicPress}
            delayLongPress={HOLD_DELAY_MS}
            disabled={sending}
            accessibilityRole="button"
            accessibilityLabel={listening ? 'Listening, release to send' : 'Hold to talk, tap for voice mode'}
            accessibilityHint="Hold to dictate and release to send, or tap to start full voice mode"
            accessibilityState={{ busy: listening || starting || sending }}
            testID="launcher-mic"
            style={({ pressed }) => [
              styles.micBtn,
              {
                backgroundColor: theme.accent,
                opacity: sending ? 0.5 : pressed ? 0.85 : 1,
              },
            ]}
          >
            {starting ? (
              <ActivityIndicator color={theme.accentText} />
            ) : (
              <MicIcon color={theme.accentText} size={30} />
            )}
          </Pressable>
        </View>
      </View>

      <Text style={[styles.caption, { color: listening ? theme.danger : theme.textDim }]} testID="launcher-mic-caption">
        {caption}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  dock: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 16,
    gap: 12,
  },
  notice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  noticeText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  noticeAction: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  noticeActionText: {
    fontSize: 13,
    fontWeight: '600',
  },
  noticeDismiss: {
    minWidth: 32,
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
  },
  input: {
    flex: 1,
    minHeight: 52,
    maxHeight: 132,
    borderRadius: 16,
    borderWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 14,
    fontSize: 15,
    lineHeight: 20,
  },
  sendBtn: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendArrow: {
    fontSize: 20,
    fontWeight: '700',
  },
  micRow: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: 2,
  },
  micRing: {
    padding: 4,
    borderWidth: 3,
    borderRadius: (MIC_BUTTON_SIZE + 14) / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  micBtn: {
    width: MIC_BUTTON_SIZE,
    height: MIC_BUTTON_SIZE,
    borderRadius: MIC_BUTTON_SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  caption: {
    textAlign: 'center',
    fontSize: 12,
  },
});

/**
 * Composer push-to-talk (Wave 3c V2): pure helpers plus the `usePushToTalk` hook the
 * composer uses. Tap the mic to talk, interim text goes into the draft, tap again or
 * pause to stop. It NEVER sends: the hook only calls `onChangeDraft`.
 *
 * D14: no permission prompt until the first mic tap, and then only after an explanation
 * the user accepts. Nothing heard is logged or stored.
 */
import { router } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, Linking } from 'react-native';
import * as stt from './stt';

export type PttPhase = 'idle' | 'starting' | 'listening';

export type PttNotice = { text: string; action?: { label: string; kind: 'voice_check' | 'settings' } };

/** Dictated text after the existing draft, separated by one space. */
export function joinDraft(base: string, heard: string): string {
  const h = heard.trim();
  if (!h) return base;
  if (!base.trim()) return h;
  return /\s$/.test(base) ? base + h : `${base} ${h}`;
}

const VOICE_CHECK = { label: 'Voice check', kind: 'voice_check' } as const;
const OPEN_SETTINGS = { label: 'Open settings', kind: 'settings' } as const;

/** What the composer shows for a failure; null = say nothing (the user cancelled). */
export function noticeFor(error: stt.SttError): PttNotice | null {
  switch (error) {
    case 'aborted':
      return null;
    case 'not_ready':
    case 'language_not_supported':
      return { text: 'Voice input needs on-device speech recognition, and it isn’t ready on this phone.', action: VOICE_CHECK };
    case 'permission_denied':
      return { text: 'Microphone access is off, so Hermes can’t listen.' };
    case 'no_speech':
      return { text: 'Didn’t catch that. Tap the mic and try again.' };
    case 'network':
      return {
        text: 'Voice input stopped: the recognizer wanted the network. Hermes only uses on-device recognition.',
        action: VOICE_CHECK,
      };
    case 'busy':
      return { text: 'The microphone is busy. Try again in a moment.' };
    default:
      return { text: 'Voice input failed. Try again, or type your message.' };
  }
}

export function permissionNotice(p: stt.MicPermission): PttNotice | null {
  if (p === 'granted') return null;
  if (p === 'blocked') return { text: 'Microphone access is off for Hermes. Turn it on in Settings to use voice input.', action: OPEN_SETTINGS };
  return { text: 'Hermes needs the microphone for voice input. Tap the mic again to allow it.' };
}

/** D14 explanation before Android's own prompt. Resolves true only on "Continue". */
export function explainMic(): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      stt.MIC_EXPLAIN_TITLE,
      stt.MIC_EXPLAIN,
      [
        { text: 'Not now', style: 'cancel', onPress: () => resolve(false) },
        { text: 'Continue', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

export function runNoticeAction(n: PttNotice): void {
  if (n.action?.kind === 'voice_check') router.push('/settings/voice-diagnostics');
  else if (n.action?.kind === 'settings') void Linking.openSettings();
}

/**
 * The mic button's state machine. `draft` / `onChangeDraft` are the composer's; the
 * hook writes `existing draft + heard text` as partials arrive and never submits.
 */
export function usePushToTalk(draft: string, onChangeDraft: (text: string) => void) {
  const [phase, setPhase] = useState<PttPhase>('idle');
  const [notice, setNotice] = useState<PttNotice | null>(null);
  const draftRef = useRef(draft);
  const changeRef = useRef(onChangeDraft);
  const phaseRef = useRef<PttPhase>('idle');
  const mounted = useRef(true);
  /** Bumped by cancel(): a start() still checking readiness/permission must not go on to listen. */
  const gen = useRef(0);
  useEffect(() => {
    draftRef.current = draft;
    changeRef.current = onChangeDraft;
  });

  const go = useCallback((p: PttPhase) => {
    phaseRef.current = p;
    if (mounted.current) setPhase(p);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stt.abort(); // leaving the chat discards an unfinished utterance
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
      go('idle');
      if (mounted.current) setNotice(n);
    },
    [go],
  );

  const start = useCallback(async () => {
    const g = ++gen.current;
    const live = () => mounted.current && gen.current === g;
    go('starting');
    setNotice(null);
    let v = await stt.readiness();
    // Only if Android wants RECORD_AUDIO just to list installed models (not the case on V0's phone).
    if (stt.verdictNeedsMic(v)) {
      const p = await stt.ensureMicPermission({ explain: explainMic });
      if (!live()) return; // cancel() or unmount already reset the phase
      if (p !== 'granted') return fail(permissionNotice(p));
      v = await stt.readiness();
    }
    if (!live()) return; // cancel() or unmount already reset the phase
    if (v.verdict !== 'READY') return fail(noticeFor('not_ready'));
    const p = await stt.ensureMicPermission({ explain: explainMic });
    if (!live()) return; // cancel() or unmount already reset the phase
    if (p !== 'granted') return fail(permissionNotice(p));

    const base = draftRef.current;
    go('listening');
    const r = await stt.listenOnce({
      onPartial: (t) => {
        if (live()) changeRef.current(joinDraft(base, t));
      },
    });
    if (!live()) return; // cancel() or unmount already reset the phase
    if ('text' in r) {
      changeRef.current(joinDraft(base, r.text));
      return fail(null);
    }
    // aborted: leave the draft as it is now (the composer aborts on send).
    fail(noticeFor(r.error));
  }, [go, fail]);

  /** The mic button. */
  const toggle = useCallback(() => {
    if (phaseRef.current === 'listening') {
      void stt.stop();
      return;
    }
    if (phaseRef.current === 'starting') return;
    void start().catch(() => fail(noticeFor('unknown')));
  }, [start, fail]);

  /** Before a send: drop the utterance so no late partial lands in the cleared box. */
  const cancel = useCallback(() => {
    gen.current++;
    if (phaseRef.current !== 'idle') stt.abort();
    go('idle');
  }, [go]);

  return { phase, notice, dismissNotice: () => setNotice(null), toggle, cancel };
}

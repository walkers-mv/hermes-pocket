/**
 * Speech-to-text for Hermes (Wave 3c V1;
 * docs/SPIKE-voice.md §2 and §4). The ONLY file allowed to start recognition: ESLint
 * bans importing `expo-speech-recognition` outside src/voice/.
 *
 * Fail closed, on-device only:
 * - Every listen first passes the V0 gate (`readiness()`, the same `voiceVerdict` the
 *   Voice check screen shows). Anything but READY → `{ error: 'not_ready' }` and the
 *   recognizer is never started. There is no fallback path.
 * - `start()` always gets exactly START_OPTIONS + `lang`: `requiresOnDeviceRecognition:
 *   true`, `continuous: false` (one utterance; avoids lib bugs #158/#165 and the
 *   library's own AudioRecord + temp .pcm files). Never `androidRecognitionServicePackage`,
 *   `audioSource`, `recordingOptions` or `androidIntentOptions`, so no audio is saved.
 * - `listenOnce` never asks for a permission. `ensureMicPermission` is the one place
 *   that does, and only when the caller's `explain` step agreed (D14).
 *
 * Nothing here logs or stores what was heard.
 */
import type { ExpoSpeechRecognitionErrorCode, ExpoSpeechRecognitionModule, ExpoSpeechRecognitionOptions } from 'expo-speech-recognition';
import { Platform } from 'react-native';
import { collectFacts, PERMISSION_ERROR_CODE, TARGET_LOCALE, voiceVerdict, type VerdictResult, type VoiceFacts } from './diagnostics';

export type SttError =
  | 'not_ready'
  | 'permission_denied'
  | 'no_speech'
  | 'network'
  | 'language_not_supported'
  | 'busy'
  | 'aborted'
  | 'unknown';

/** The V0 verdict: `{ verdict: 'READY' | 'NO_ON_DEVICE_SERVICE' | …, reason }`. */
export type VoiceVerdict = VerdictResult;

export type MicPermission = 'granted' | 'denied' | 'blocked';

export type ListenResult =
  /** `partial: true` = the recognizer failed after partials (#158/#165) and this is the last one. */
  | { text: string; partial?: true }
  | { error: SttError; message?: string };

export type ListenOptions = {
  locale?: string;
  onPartial?: (t: string) => void;
  signal?: AbortSignal;
};

/** Binding: the only options `start()` ever receives, plus `lang`. Tests assert them exactly. */
export const START_OPTIONS = Object.freeze({
  requiresOnDeviceRecognition: true,
  interimResults: true,
  continuous: false,
  maxAlternatives: 1,
} as const);

/** A READY verdict is reused this long; anything else is re-checked on every call. */
export const READY_CACHE_MS = 60_000;
/** A single utterance never runs longer than this: we ask the recognizer to finish. */
export const MAX_LISTEN_MS = 60_000;
/** After stop() (ours or the cap), wait this long for the final result before giving up. */
export const END_GRACE_MS = 3_000;

/** Shown before the first RECORD_AUDIO prompt (D14). */
export const MIC_EXPLAIN_TITLE = 'Use the microphone?';
export const MIC_EXPLAIN =
  'Hermes listens only while the mic button is on, and turns your speech into text on this phone. ' +
  'No audio is sent to Hermes or saved. The text goes into your message for you to check before sending.';

/**
 * Loaded on first use, not at import: the composer imports this file on every platform
 * (web and jest have no native module), and nothing touches the recognizer until a tap.
 */
type SpeechModule = typeof ExpoSpeechRecognitionModule;
let loaded: SpeechModule | null = null;
function mod(): SpeechModule {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  loaded ??= (require('expo-speech-recognition') as typeof import('expo-speech-recognition')).ExpoSpeechRecognitionModule;
  return loaded;
}

// ---------------------------------------------------------------- readiness

let readyCache: { locale: string; at: number } | null = null;

/** Test hook: forget the cached READY verdict. */
export function resetReadinessCache(): void {
  readyCache = null;
}

/** Read-only facts (no start, no prompt). Used by the Voice check screen too. */
export function checkFacts(locale: string = TARGET_LOCALE): Promise<VoiceFacts> {
  return collectFacts(mod(), Platform, { targetLocale: locale });
}

/** The 4-step gate's steps 1–3 (step 4 is the runtime `language-not-supported` check). Never throws. */
export async function readiness(locale: string = TARGET_LOCALE): Promise<VoiceVerdict> {
  if (readyCache && readyCache.locale === locale && Date.now() - readyCache.at < READY_CACHE_MS) {
    return { verdict: 'READY', reason: 'installed' };
  }
  let v: VoiceVerdict;
  try {
    v = voiceVerdict(await checkFacts(locale));
  } catch {
    v = { verdict: 'UNKNOWN', reason: 'check_failed' };
  }
  readyCache = v.verdict === 'READY' ? { locale, at: Date.now() } : null;
  return v;
}

/** True when the gate could only fail because Android wants RECORD_AUDIO for the locale query. */
export function verdictNeedsMic(v: VoiceVerdict): boolean {
  return v.verdict === 'UNKNOWN' && v.reason === `query_failed:${PERMISSION_ERROR_CODE}`;
}

// ---------------------------------------------------------------- permission

/** Current state, never prompts. */
export async function micPermission(): Promise<MicPermission | 'undetermined'> {
  const p = await mod()
    .getMicrophonePermissionsAsync()
    .catch(() => null);
  if (!p) return 'denied';
  if (p.granted) return 'granted';
  if (!p.canAskAgain) return 'blocked';
  return p.status === 'denied' ? 'denied' : 'undetermined';
}

/**
 * Asks for RECORD_AUDIO only if Android will still show its prompt, and only after
 * `explain()` resolved true (D14: explained, on first use). 'blocked' = Android won't ask
 * again; the user must turn it on in Settings.
 */
export async function ensureMicPermission(opts: { explain?: () => Promise<boolean> } = {}): Promise<MicPermission> {
  const now = await micPermission();
  if (now === 'granted' || now === 'blocked') return now;
  if (opts.explain && !(await opts.explain().catch(() => false))) return 'denied';
  return requestMicPermission();
}

/** Shows Android's prompt now. Callers must have explained first (D14); prefer ensureMicPermission. */
export async function requestMicPermission(): Promise<MicPermission> {
  const p = await mod()
    .requestMicrophonePermissionsAsync()
    .catch(() => null);
  if (!p) return 'denied';
  if (p.granted) return 'granted';
  return p.canAskAgain ? 'denied' : 'blocked';
}

// ---------------------------------------------------------------- listening

/** Library error code → ours. `client` is handled separately (partial fallback). */
export function mapError(code: ExpoSpeechRecognitionErrorCode | string): SttError {
  switch (code) {
    case 'aborted':
      return 'aborted';
    case 'not-allowed':
      return 'permission_denied';
    case 'no-speech':
    case 'speech-timeout':
      return 'no_speech';
    case 'network':
      return 'network';
    case 'language-not-supported':
      return 'language_not_supported';
    case 'service-not-allowed':
      return 'not_ready';
    case 'busy':
    case 'too-many-requests':
    case 'audio-capture':
      return 'busy';
    default:
      return 'unknown';
  }
}

type Active = {
  finish: (r: ListenResult) => void;
  /** Settle with what was heard so far (final, else last partial, else no_speech). */
  settleHeard: () => void;
  stopRequested: boolean;
  graceTimer: ReturnType<typeof setTimeout> | null;
  done: Promise<ListenResult>;
};

let active: Active | null = null;

/** True while a listenOnce is in flight. */
export function isListening(): boolean {
  return active !== null;
}

function requestFinish(a: Active): void {
  if (a.stopRequested) return;
  a.stopRequested = true;
  try {
    mod().stop();
  } catch {
    // fall through to the grace timer
  }
  a.graceTimer = setTimeout(() => {
    try {
      mod().abort();
    } catch {
      // nothing to do
    }
    a.settleHeard();
  }, END_GRACE_MS);
}

/**
 * One utterance, on-device. Resolves when the recognizer ends (silence), on `stop()`
 * (with what was heard), on `abort()` / `signal` (`aborted`), or with an error. Never
 * throws, never prompts, never starts unless readiness() is READY.
 */
export async function listenOnce(opts: ListenOptions = {}): Promise<ListenResult> {
  if (active) return { error: 'busy' };
  if (opts.signal?.aborted) return { error: 'aborted' };
  const locale = opts.locale ?? TARGET_LOCALE;

  // Claim the slot before awaiting, so two quick taps can't both start.
  let resolveDone!: (r: ListenResult) => void;
  const done = new Promise<ListenResult>((r) => (resolveDone = r));
  const subs: { remove(): void }[] = [];
  let lastPartial = '';
  let finalText: string | null = null;
  let capTimer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;
  const onAbortSignal = () => abort();

  const a: Active = {
    stopRequested: false,
    graceTimer: null,
    done,
    finish: (r) => {
      if (settled) return;
      settled = true;
      for (const s of subs) s.remove();
      subs.length = 0;
      if (capTimer) clearTimeout(capTimer);
      if (a.graceTimer) clearTimeout(a.graceTimer);
      opts.signal?.removeEventListener('abort', onAbortSignal);
      if (active === a) active = null;
      resolveDone(r);
    },
    settleHeard: () => {
      if (finalText !== null && finalText.trim()) a.finish({ text: finalText });
      else if (lastPartial.trim()) a.finish({ text: lastPartial, partial: true });
      else a.finish({ error: 'no_speech' });
    },
  };
  active = a;
  opts.signal?.addEventListener('abort', onAbortSignal);

  const verdict = await readiness(locale);
  if (settled) return done; // aborted while checking
  if (verdict.verdict !== 'READY') {
    a.finish({ error: 'not_ready', message: verdict.reason });
    return done;
  }
  if ((await micPermission()) !== 'granted') {
    a.finish({ error: 'permission_denied' });
    return done;
  }
  if (settled) return done;

  const m = mod();
  subs.push(
    m.addListener('result', (e) => {
      const t = e.results?.[0]?.transcript ?? '';
      if (e.isFinal) {
        finalText = t;
      } else {
        lastPartial = t;
        if (t) opts.onPartial?.(t);
      }
    }),
    m.addListener('nomatch', () => {
      if (finalText === null) finalText = '';
    }),
    m.addListener('error', (e) => {
      // #158/#165: `client` after speech instead of a final result: keep the last partial.
      if (e.error === 'client' && (finalText ?? lastPartial).trim()) {
        a.settleHeard();
        return;
      }
      if (e.error === 'language-not-supported' || e.error === 'service-not-allowed') resetReadinessCache();
      // After our own stop(), "no speech" just means nothing was heard.
      const err = mapError(e.error);
      if (err === 'no_speech' || (a.stopRequested && err === 'aborted')) {
        a.settleHeard();
        return;
      }
      a.finish({ error: err, message: e.error });
    }),
    m.addListener('end', () => a.settleHeard()),
  );

  try {
    m.start({ ...START_OPTIONS, lang: locale } satisfies ExpoSpeechRecognitionOptions);
  } catch {
    a.finish({ error: 'unknown', message: 'start_failed' });
    return done;
  }
  capTimer = setTimeout(() => requestFinish(a), MAX_LISTEN_MS);
  return done;
}

/** Finish now; the pending listenOnce resolves with what was heard. */
export async function stop(): Promise<void> {
  const a = active;
  if (!a) return;
  requestFinish(a);
  await a.done;
}

/** Discard: the pending listenOnce resolves `{ error: 'aborted' }` at once. */
export function abort(): void {
  const a = active;
  if (!a) return;
  try {
    mod().abort();
  } catch {
    // nothing to do
  }
  a.finish({ error: 'aborted' });
}

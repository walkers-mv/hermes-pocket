/**
 * V0 voice diagnostics (docs/SPIKE-voice.md §2 and §6).
 *
 * Answers one question on the owner's phone: is there an on-device speech recognizer with
 * an en-US model installed? It reuses steps 1–3 of the 3c fail-closed gate, so the gate
 * (src/voice/stt.ts, V1) and this screen can't disagree:
 *   1. Android, API >= 33            else ANDROID_TOO_OLD
 *   2. supportsOnDeviceRecognition() else NO_ON_DEVICE_SERVICE
 *   3. getSupportedLocales({}).installedLocales contains the target (normalised)
 *                                    else MODEL_NOT_INSTALLED
 * Anything we couldn't find out (a call threw, the locale query failed or timed out)
 * is UNKNOWN with a reason code. Never READY by default.
 *
 * Nothing here records audio, starts recognition or requests a permission. collectFacts
 * only calls read-only module functions; the one permission request lives in the screen,
 * behind an explicit tap. Results are never logged or persisted.
 */

export const TARGET_LOCALE = 'en-US';
/** The library's on-device branch needs TIRAMISU; below it, it silently falls back. */
export const MIN_API_LEVEL = 33;
/** getSupportedLocales has no native timeout; a stuck service must not hang the screen. */
export const LOCALE_QUERY_TIMEOUT_MS = 10_000;
/** android.speech.SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS, surfaced as "error_9". */
export const PERMISSION_ERROR_CODE = 'error_9';

/** Shown before the one permission request (D14: only on an explicit tap). */
export const MIC_EXPLAIN =
  'Android may only list installed speech models for apps that hold the microphone permission. ' +
  'Hermes will ask for it now so this check can finish. This screen never records or listens.';

export type Verdict = 'READY' | 'NO_ON_DEVICE_SERVICE' | 'MODEL_NOT_INSTALLED' | 'ANDROID_TOO_OLD' | 'UNKNOWN';

export type MicPermission = 'granted' | 'denied' | 'undetermined' | 'unknown';

export type LocaleFacts =
  | { status: 'ok'; installed: string[]; supported: string[] }
  | { status: 'failed'; code: string }
  | { status: 'skipped' };

export type VoiceFacts = {
  os: string;
  /** Android API level; null when not Android or unreadable. */
  apiLevel: number | null;
  manufacturer: string | null;
  model: string | null;
  release: string | null;
  /** supportsOnDeviceRecognition(); null when the call threw. */
  onDeviceService: boolean | null;
  anyRecognizer: boolean | null;
  defaultService: string | null;
  assistantService: string | null;
  /** getSpeechRecognitionServices(); filtered by package visibility (we strip <queries>). */
  services: string[] | null;
  locales: LocaleFacts;
  mic: MicPermission;
  canAskMic: boolean;
  targetLocale: string;
  deviceLocale: string | null;
};

export type VerdictResult = { verdict: Verdict; reason: string };

/**
 * BCP-47-ish normalisation: `en_US`, `EN-us`, ` en-us ` → `en-US`; `zh_hant_tw` →
 * `zh-Hant-TW`. Returns '' for empty input.
 */
export function normalizeLocale(raw: string): string {
  const parts = raw.trim().replace(/_/g, '-').split('-').filter(Boolean);
  if (parts.length === 0) return '';
  return parts
    .map((p, i) => {
      if (i === 0) return p.toLowerCase();
      if (/^[a-z]{4}$/i.test(p)) return p[0].toUpperCase() + p.slice(1).toLowerCase();
      if (/^([a-z]{2}|\d{3})$/i.test(p)) return p.toUpperCase();
      return p.toLowerCase();
    })
    .join('-');
}

/** Exact match after normalisation. `en` does not satisfy `en-US`: fail closed. */
export function hasLocale(list: readonly string[], target: string): boolean {
  const want = normalizeLocale(target);
  return want !== '' && list.some((l) => normalizeLocale(l) === want);
}

/** Normalised, de-duplicated, sorted. */
export function normalizeLocales(list: readonly string[]): string[] {
  return [...new Set(list.map(normalizeLocale).filter(Boolean))].sort();
}

/** True when the locale query failed in a way the mic permission might fix. */
export function needsMicForCheck(facts: VoiceFacts): boolean {
  return facts.locales.status === 'failed' && facts.locales.code === PERMISSION_ERROR_CODE && facts.mic !== 'granted';
}

export function voiceVerdict(facts: VoiceFacts): VerdictResult {
  if (facts.os !== 'android') return { verdict: 'UNKNOWN', reason: `not_android:${facts.os}` };
  if (facts.apiLevel === null) return { verdict: 'UNKNOWN', reason: 'api_level_unreadable' };
  if (facts.apiLevel < MIN_API_LEVEL) return { verdict: 'ANDROID_TOO_OLD', reason: `api_${facts.apiLevel}` };
  if (facts.onDeviceService === null) return { verdict: 'UNKNOWN', reason: 'on_device_check_failed' };
  if (!facts.onDeviceService) return { verdict: 'NO_ON_DEVICE_SERVICE', reason: 'not_configured' };
  const loc = facts.locales;
  if (loc.status === 'skipped') return { verdict: 'UNKNOWN', reason: 'locale_query_skipped' };
  if (loc.status === 'failed') return { verdict: 'UNKNOWN', reason: `query_failed:${loc.code}` };
  if (hasLocale(loc.installed, facts.targetLocale)) return { verdict: 'READY', reason: 'installed' };
  return {
    verdict: 'MODEL_NOT_INSTALLED',
    reason: hasLocale(loc.supported, facts.targetLocale) ? 'supported_not_installed' : 'not_supported',
  };
}

export const VERDICT_TEXT: Record<Verdict, string> = {
  READY: 'On-device speech recognition is ready for English (US).',
  NO_ON_DEVICE_SERVICE: 'This phone has no on-device speech recognizer configured.',
  MODEL_NOT_INSTALLED: 'An on-device recognizer exists, but the English (US) model is not installed.',
  ANDROID_TOO_OLD: 'On-device recognition needs Android 13 (API 33) or newer.',
  UNKNOWN: 'Hermes could not tell whether on-device recognition works here.',
};

/** The read-only slice of ExpoSpeechRecognitionModule that collectFacts uses. */
export type SpeechModuleLike = {
  supportsOnDeviceRecognition(): boolean;
  isRecognitionAvailable(): boolean;
  getDefaultRecognitionService(): { packageName: string };
  getAssistantService(): { packageName: string };
  getSpeechRecognitionServices(): string[];
  getSupportedLocales(options: Record<string, never>): Promise<{ locales: string[]; installedLocales: string[] }>;
  getMicrophonePermissionsAsync(): Promise<{ status: string; granted: boolean; canAskAgain: boolean }>;
};

export type PlatformLike = {
  OS: string;
  Version: number | string;
  constants?: Record<string, unknown>;
};

function attempt<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code) return code.replace(/^ERR_/, '').slice(0, 40);
  return 'unknown';
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject({ code: 'timeout' }), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

function deviceLocale(): string | null {
  return attempt(() => normalizeLocale(Intl.DateTimeFormat().resolvedOptions().locale)) || null;
}

/** Read-only probe. Never calls start(), never requests a permission. */
export async function collectFacts(
  mod: SpeechModuleLike,
  platform: PlatformLike,
  opts: { timeoutMs?: number; targetLocale?: string } = {},
): Promise<VoiceFacts> {
  const android = platform.OS === 'android';
  const c = platform.constants ?? {};
  const api = android && typeof platform.Version === 'number' ? platform.Version : null;
  const facts: VoiceFacts = {
    os: platform.OS,
    apiLevel: api,
    manufacturer: android ? str(c.Manufacturer) : null,
    model: android ? str(c.Model) : null,
    release: android ? str(c.Release) : null,
    onDeviceService: null,
    anyRecognizer: null,
    defaultService: null,
    assistantService: null,
    services: null,
    locales: { status: 'skipped' },
    mic: 'unknown',
    canAskMic: false,
    targetLocale: opts.targetLocale ?? TARGET_LOCALE,
    deviceLocale: deviceLocale(),
  };
  if (!android) return facts;

  const perm = await mod.getMicrophonePermissionsAsync().catch(() => null);
  if (perm) {
    facts.mic = perm.granted ? 'granted' : perm.status === 'denied' ? 'denied' : 'undetermined';
    facts.canAskMic = perm.canAskAgain;
  }
  facts.onDeviceService = attempt(() => mod.supportsOnDeviceRecognition() === true);
  facts.anyRecognizer = attempt(() => mod.isRecognitionAvailable() === true);
  facts.defaultService = attempt(() => str(mod.getDefaultRecognitionService()?.packageName));
  facts.assistantService = attempt(() => str(mod.getAssistantService()?.packageName));
  facts.services = attempt(() => [...new Set(mod.getSpeechRecognitionServices())].sort());

  // Same order as the gate: don't ask for locales below API 33 or without a service
  // (the library would return empty lists anyway, which would read as "no model").
  if (api !== null && api >= MIN_API_LEVEL && facts.onDeviceService) {
    try {
      const r = await withTimeout(mod.getSupportedLocales({}), opts.timeoutMs ?? LOCALE_QUERY_TIMEOUT_MS);
      facts.locales = {
        status: 'ok',
        installed: normalizeLocales(r?.installedLocales ?? []),
        supported: normalizeLocales(r?.locales ?? []),
      };
    } catch (e) {
      facts.locales = { status: 'failed', code: errorCode(e) };
    }
  }
  return facts;
}

const yesNo = (v: boolean | null) => (v === null ? 'unknown (call failed)' : v ? 'yes' : 'no');

function listLine(items: readonly string[]): string {
  return items.length ? items.join(', ') : '(none)';
}

/** Plain-text report for Copy. Device facts and locale codes only: no tokens, no speech. */
export function reportText(facts: VoiceFacts, checkedAt: Date): string {
  const { verdict, reason } = voiceVerdict(facts);
  const device =
    facts.os === 'android'
      ? `${facts.manufacturer ?? '?'} ${facts.model ?? '?'}, Android ${facts.release ?? '?'} (API ${facts.apiLevel ?? '?'})`
      : facts.os;
  const lines = [
    'Hermes voice check (V0)',
    `Verdict: ${verdict} (${reason})`,
    VERDICT_TEXT[verdict],
    '',
    `Device: ${device}`,
    `Microphone permission: ${facts.mic}${facts.mic === 'granted' ? '' : facts.canAskMic ? ' (can ask)' : ' (cannot ask again)'}`,
    `On-device service configured: ${yesNo(facts.onDeviceService)} (config check only)`,
    `Any recognizer available: ${yesNo(facts.anyRecognizer)}`,
    `Default recognizer: ${facts.defaultService ?? 'none'}`,
    `Assistant: ${facts.assistantService ?? 'none'}`,
    `Recognition services visible to Hermes (may be incomplete): ${
      facts.services === null ? 'unknown (call failed)' : listLine(facts.services)
    }`,
  ];
  const loc = facts.locales;
  if (loc.status === 'ok') {
    lines.push(
      `${facts.targetLocale} installed on-device: ${hasLocale(loc.installed, facts.targetLocale) ? 'yes' : 'no'}`,
      `${facts.targetLocale} supported (downloadable): ${hasLocale(loc.supported, facts.targetLocale) ? 'yes' : 'no'}`,
      `Installed on-device locales (${loc.installed.length}): ${listLine(loc.installed)}`,
      `All supported locales (${loc.supported.length}): ${listLine(loc.supported)}`,
    );
  } else if (loc.status === 'failed') {
    lines.push(`On-device locales: query_failed:${loc.code}`);
  } else {
    lines.push('On-device locales: not queried');
  }
  lines.push(`Device locale: ${facts.deviceLocale ?? 'unknown'}`, `Checked: ${checkedAt.toISOString()}`);
  return lines.join('\n');
}

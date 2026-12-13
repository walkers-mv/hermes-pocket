/**
 * V0 voiceVerdict (every branch), locale normalisation, collectFacts (read-only: never
 * start(), never a permission request), the copied report, and the manifest plugin that
 * strips expo-speech-recognition's <queries>.
 */
import {
  collectFacts,
  hasLocale,
  needsMicForCheck,
  normalizeLocale,
  normalizeLocales,
  reportText,
  voiceVerdict,
  type SpeechModuleLike,
  type VoiceFacts,
} from '../diagnostics';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { stripSpeechQueries } = require('../../../plugins/withoutSpeechQueries');
const appJson = require('../../../app.json');

const facts = (over: Partial<VoiceFacts> = {}): VoiceFacts => ({
  os: 'android',
  apiLevel: 36,
  manufacturer: 'samsung',
  model: 'SM-S936U',
  release: '16',
  onDeviceService: true,
  anyRecognizer: true,
  defaultService: 'com.google.android.tts',
  assistantService: 'com.samsung.android.bixby.agent',
  services: ['com.google.android.tts'],
  locales: { status: 'ok', installed: ['en-US'], supported: ['de-DE', 'en-US'] },
  mic: 'undetermined',
  canAskMic: true,
  targetLocale: 'en-US',
  deviceLocale: 'en-US',
  ...over,
});

describe('normalizeLocale', () => {
  it.each([
    ['en_US', 'en-US'],
    ['en-us', 'en-US'],
    ['EN-US', 'en-US'],
    [' en_us ', 'en-US'],
    ['zh_hant_tw', 'zh-Hant-TW'],
    ['es-419', 'es-419'],
    ['en', 'en'],
    ['', ''],
    ['  ', ''],
  ])('%j -> %j', (raw, want) => expect(normalizeLocale(raw)).toBe(want));

  it('hasLocale matches after normalisation, and only exactly', () => {
    expect(hasLocale(['en_US'], 'en-US')).toBe(true);
    expect(hasLocale(['EN-us'], 'en-US')).toBe(true);
    expect(hasLocale(['en'], 'en-US')).toBe(false);
    expect(hasLocale(['en-GB', 'en-AU'], 'en-US')).toBe(false);
    expect(hasLocale([], 'en-US')).toBe(false);
    expect(hasLocale(['en-US'], '')).toBe(false);
  });

  it('normalizeLocales dedupes, drops empties and sorts', () => {
    expect(normalizeLocales(['en_US', 'en-us', '', 'de_DE'])).toEqual(['de-DE', 'en-US']);
  });
});

describe('voiceVerdict', () => {
  it('READY when en-US is installed on-device', () => {
    expect(voiceVerdict(facts())).toEqual({ verdict: 'READY', reason: 'installed' });
  });
  it('READY accepts the underscore form the recognizer may report', () => {
    expect(voiceVerdict(facts({ locales: { status: 'ok', installed: ['en_us'], supported: [] } })).verdict).toBe('READY');
  });
  it('MODEL_NOT_INSTALLED when supported but not installed', () => {
    expect(voiceVerdict(facts({ locales: { status: 'ok', installed: ['de-DE'], supported: ['en-US'] } }))).toEqual({
      verdict: 'MODEL_NOT_INSTALLED',
      reason: 'supported_not_installed',
    });
  });
  it('MODEL_NOT_INSTALLED when not even supported, including empty lists', () => {
    expect(voiceVerdict(facts({ locales: { status: 'ok', installed: [], supported: [] } }))).toEqual({
      verdict: 'MODEL_NOT_INSTALLED',
      reason: 'not_supported',
    });
  });
  it('MODEL_NOT_INSTALLED when only the bare language is installed', () => {
    expect(voiceVerdict(facts({ locales: { status: 'ok', installed: ['en'], supported: ['en'] } })).verdict).toBe(
      'MODEL_NOT_INSTALLED',
    );
  });
  it('NO_ON_DEVICE_SERVICE when the service is not configured', () => {
    expect(voiceVerdict(facts({ onDeviceService: false }))).toEqual({
      verdict: 'NO_ON_DEVICE_SERVICE',
      reason: 'not_configured',
    });
  });
  it('NO_ON_DEVICE_SERVICE wins over installed locales (gate order)', () => {
    expect(voiceVerdict(facts({ onDeviceService: false })).verdict).toBe('NO_ON_DEVICE_SERVICE');
  });
  it.each([31, 32])('ANDROID_TOO_OLD at API %i, even with a service and a model', (api) => {
    expect(voiceVerdict(facts({ apiLevel: api }))).toEqual({ verdict: 'ANDROID_TOO_OLD', reason: `api_${api}` });
  });
  it('API 33 is the first READY level', () => {
    expect(voiceVerdict(facts({ apiLevel: 33 })).verdict).toBe('READY');
  });
  it('UNKNOWN when not Android', () => {
    expect(voiceVerdict(facts({ os: 'ios' }))).toEqual({ verdict: 'UNKNOWN', reason: 'not_android:ios' });
  });
  it('UNKNOWN when the API level is unreadable', () => {
    expect(voiceVerdict(facts({ apiLevel: null }))).toEqual({ verdict: 'UNKNOWN', reason: 'api_level_unreadable' });
  });
  it('UNKNOWN when supportsOnDeviceRecognition threw', () => {
    expect(voiceVerdict(facts({ onDeviceService: null }))).toEqual({
      verdict: 'UNKNOWN',
      reason: 'on_device_check_failed',
    });
  });
  it('UNKNOWN with the code when the locale query failed', () => {
    expect(voiceVerdict(facts({ locales: { status: 'failed', code: 'error_9' } }))).toEqual({
      verdict: 'UNKNOWN',
      reason: 'query_failed:error_9',
    });
  });
  it('UNKNOWN when the locale query was skipped', () => {
    expect(voiceVerdict(facts({ locales: { status: 'skipped' } }))).toEqual({
      verdict: 'UNKNOWN',
      reason: 'locale_query_skipped',
    });
  });

  it('needsMicForCheck only for error_9 without the permission', () => {
    expect(needsMicForCheck(facts({ locales: { status: 'failed', code: 'error_9' } }))).toBe(true);
    expect(needsMicForCheck(facts({ locales: { status: 'failed', code: 'error_9' }, mic: 'granted' }))).toBe(false);
    expect(needsMicForCheck(facts({ locales: { status: 'failed', code: 'error_5' } }))).toBe(false);
    expect(needsMicForCheck(facts())).toBe(false);
  });
});

function fakeModule(over: Partial<SpeechModuleLike> = {}) {
  const mod = {
    supportsOnDeviceRecognition: jest.fn(() => true),
    isRecognitionAvailable: jest.fn(() => true),
    getDefaultRecognitionService: jest.fn(() => ({ packageName: 'com.google.android.tts' })),
    getAssistantService: jest.fn(() => ({ packageName: '' })),
    getSpeechRecognitionServices: jest.fn(() => ['b.svc', 'a.svc', 'a.svc']),
    getSupportedLocales: jest.fn(async () => ({ locales: ['en_US', 'fr-FR'], installedLocales: ['en_US'] })),
    getMicrophonePermissionsAsync: jest.fn(async () => ({ status: 'undetermined', granted: false, canAskAgain: true })),
    start: jest.fn(),
    requestMicrophonePermissionsAsync: jest.fn(),
    requestPermissionsAsync: jest.fn(),
    ...over,
  };
  return mod;
}
const android = (Version: number | string = 36) => ({
  OS: 'android',
  Version,
  constants: { Manufacturer: 'samsung', Model: 'SM-S936U', Release: '16' },
});

describe('collectFacts', () => {
  it('reads everything, normalises locales, and never records or prompts', async () => {
    const mod = fakeModule();
    const f = await collectFacts(mod, android());
    expect(f).toMatchObject({
      os: 'android',
      apiLevel: 36,
      manufacturer: 'samsung',
      model: 'SM-S936U',
      release: '16',
      onDeviceService: true,
      anyRecognizer: true,
      defaultService: 'com.google.android.tts',
      assistantService: null,
      services: ['a.svc', 'b.svc'],
      locales: { status: 'ok', installed: ['en-US'], supported: ['en-US', 'fr-FR'] },
      mic: 'undetermined',
      canAskMic: true,
    });
    expect(mod.getSupportedLocales).toHaveBeenCalledWith({});
    expect(voiceVerdict(f).verdict).toBe('READY');
    expect(mod.start).not.toHaveBeenCalled();
    expect(mod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();
    expect(mod.requestPermissionsAsync).not.toHaveBeenCalled();
  });

  it('does not query locales below API 33 or without a service', async () => {
    for (const [mod, platform] of [
      [fakeModule(), android(32)],
      [fakeModule({ supportsOnDeviceRecognition: jest.fn(() => false) }), android(36)],
    ] as const) {
      const f = await collectFacts(mod, platform);
      expect(f.locales).toEqual({ status: 'skipped' });
      expect(mod.getSupportedLocales).not.toHaveBeenCalled();
    }
  });

  it('a rejected locale query gives its code (error_9 → needs mic)', async () => {
    const err = Object.assign(new Error('Failed to retrieve supported locales with error: 9'), { code: 'error_9' });
    const f = await collectFacts(fakeModule({ getSupportedLocales: jest.fn(async () => Promise.reject(err)) }), android());
    expect(f.locales).toEqual({ status: 'failed', code: 'error_9' });
    expect(voiceVerdict(f).reason).toBe('query_failed:error_9');
    expect(needsMicForCheck(f)).toBe(true);
  });

  it('a locale query that never settles times out to UNKNOWN', async () => {
    const f = await collectFacts(
      fakeModule({ getSupportedLocales: jest.fn(() => new Promise<never>(() => {})) }),
      android(),
      { timeoutMs: 20 },
    );
    expect(f.locales).toEqual({ status: 'failed', code: 'timeout' });
    expect(voiceVerdict(f).verdict).toBe('UNKNOWN');
  });

  it('throwing calls become null (UNKNOWN), not crashes', async () => {
    const boom = () => {
      throw new Error('native');
    };
    const f = await collectFacts(
      fakeModule({
        supportsOnDeviceRecognition: jest.fn(boom),
        isRecognitionAvailable: jest.fn(boom),
        getDefaultRecognitionService: jest.fn(boom),
        getAssistantService: jest.fn(boom),
        getSpeechRecognitionServices: jest.fn(boom),
        getMicrophonePermissionsAsync: jest.fn(async () => Promise.reject(new Error('x'))),
      }),
      android(),
    );
    expect(f).toMatchObject({
      onDeviceService: null,
      anyRecognizer: null,
      defaultService: null,
      assistantService: null,
      services: null,
      mic: 'unknown',
      locales: { status: 'skipped' },
    });
    expect(voiceVerdict(f)).toEqual({ verdict: 'UNKNOWN', reason: 'on_device_check_failed' });
  });

  it('reads granted and denied permission states', async () => {
    const granted = await collectFacts(
      fakeModule({ getMicrophonePermissionsAsync: jest.fn(async () => ({ status: 'granted', granted: true, canAskAgain: true })) }),
      android(),
    );
    expect(granted.mic).toBe('granted');
    const denied = await collectFacts(
      fakeModule({ getMicrophonePermissionsAsync: jest.fn(async () => ({ status: 'denied', granted: false, canAskAgain: false })) }),
      android(),
    );
    expect(denied).toMatchObject({ mic: 'denied', canAskMic: false });
  });

  it('touches nothing native off Android', async () => {
    const mod = fakeModule();
    const f = await collectFacts(mod, { OS: 'ios', Version: '18.0' });
    expect(f.apiLevel).toBeNull();
    expect(voiceVerdict(f).verdict).toBe('UNKNOWN');
    for (const fn of Object.values(mod)) expect(fn).not.toHaveBeenCalled();
  });
});

describe('reportText', () => {
  it('is plain text with the verdict, device, permission and locales', () => {
    const t = reportText(facts(), new Date('2026-11-28T12:00:00Z'));
    expect(t).toContain('Verdict: READY (installed)');
    expect(t).toContain('Device: samsung SM-S936U, Android 16 (API 36)');
    expect(t).toContain('Microphone permission: undetermined (can ask)');
    expect(t).toContain('en-US installed on-device: yes');
    expect(t).toContain('Installed on-device locales (1): en-US');
    expect(t).toContain('All supported locales (2): de-DE, en-US');
    expect(t).toContain('Checked: 2026-11-28T12:00:00.000Z');
    expect(t).not.toMatch(/[{}]/);
  });
  it('reports a failed query by code', () => {
    const t = reportText(facts({ locales: { status: 'failed', code: 'error_9' } }), new Date(0));
    expect(t).toContain('Verdict: UNKNOWN (query_failed:error_9)');
    expect(t).toContain('On-device locales: query_failed:error_9');
  });
});

describe('manifest plugins', () => {
  const speechQuery = {
    package: [{ $: { 'android:name': 'com.google.android.googlequicksearchbox' } }],
    intent: [{ action: [{ $: { 'android:name': 'android.speech.RecognitionService' } }] }],
  };
  const otherQuery = { intent: [{ action: [{ $: { 'android:name': 'android.intent.action.SEND' } }] }] };

  it('strips only the speech-recognition query entry', () => {
    expect(stripSpeechQueries({ queries: [speechQuery] })).toEqual({});
    expect(stripSpeechQueries({ queries: [otherQuery, speechQuery] })).toEqual({ queries: [otherQuery] });
    expect(stripSpeechQueries({})).toEqual({});
  });

  it('app.json: strip plugin runs after the library (listed before it), RECORD_AUDIO not blocked', () => {
    const plugins: unknown[] = appJson.expo.plugins;
    const names = plugins.map((p) => (Array.isArray(p) ? p[0] : p));
    expect(names.indexOf('./plugins/withoutSpeechQueries')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('./plugins/withoutSpeechQueries')).toBeLessThan(names.indexOf('expo-speech-recognition'));
    const picker = plugins.find((p) => Array.isArray(p) && p[0] === 'expo-image-picker') as [string, object];
    expect(picker[1]).not.toHaveProperty('microphonePermission', false);
    expect(appJson.expo.android.blockedPermissions).not.toContain('android.permission.RECORD_AUDIO');
  });
});

/**
 * V1 stt.ts with expo-speech-recognition mocked: the readiness gate refuses every
 * non-READY verdict without starting, start() gets exactly the fixed on-device options,
 * error mapping, the #158/#165 partial fallback, stop/abort/signal, and that listening
 * never prompts for a permission.
 */
import { Platform } from 'react-native';

type Handler = (e: unknown) => void;
const handlers = new Map<string, Set<Handler>>();
function emit(name: string, e: unknown = null) {
  for (const h of [...(handlers.get(name) ?? [])]) h(e);
}
const mockMod = {
  supportsOnDeviceRecognition: jest.fn(() => true),
  isRecognitionAvailable: jest.fn(() => true),
  getDefaultRecognitionService: jest.fn(() => ({ packageName: 'com.google.android.tts' })),
  getAssistantService: jest.fn(() => ({ packageName: '' })),
  getSpeechRecognitionServices: jest.fn(() => [] as string[]),
  getSupportedLocales: jest.fn(async (_o: object): Promise<{ locales: string[]; installedLocales: string[] }> => ({
    locales: ['en-US'],
    installedLocales: ['en-US'],
  })),
  getMicrophonePermissionsAsync: jest.fn(async () => ({ status: 'granted', granted: true, canAskAgain: true })),
  requestMicrophonePermissionsAsync: jest.fn(async () => ({ status: 'granted', granted: true, canAskAgain: true })),
  requestPermissionsAsync: jest.fn(),
  start: jest.fn((_o: object) => {}),
  stop: jest.fn(),
  abort: jest.fn(),
  androidTriggerOfflineModelDownload: jest.fn(),
  addListener: jest.fn((name: string, h: Handler) => {
    if (!handlers.has(name)) handlers.set(name, new Set());
    handlers.get(name)!.add(h);
    return { remove: () => handlers.get(name)?.delete(h) };
  }),
};
jest.mock('expo-speech-recognition', () => ({
  get ExpoSpeechRecognitionModule() {
    return mockMod;
  },
}));

// eslint-disable-next-line import/first
import * as stt from '../stt';

const realOS = Platform.OS;
const realVersion = Platform.Version;
function setPlatform(OS: string, Version: number) {
  Object.defineProperty(Platform, 'OS', { configurable: true, get: () => OS });
  Object.defineProperty(Platform, 'Version', { configurable: true, get: () => Version });
}
afterAll(() => {
  Object.defineProperty(Platform, 'OS', { configurable: true, get: () => realOS });
  Object.defineProperty(Platform, 'Version', { configurable: true, get: () => realVersion });
});

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
/** Starts a listen and waits until start() was called (gate passed). */
async function started(opts: stt.ListenOptions = {}) {
  const p = stt.listenOnce(opts);
  await flush();
  expect(mockMod.start).toHaveBeenCalledTimes(1);
  return [p] as const; // wrapped: awaiting a returned promise would wait for the listen to end
}
const result = (transcript: string, isFinal: boolean) => ({ isFinal, results: [{ transcript, confidence: 0.9, segments: [] }] });

beforeEach(() => {
  jest.clearAllMocks();
  handlers.clear();
  stt.abort();
  stt.resetReadinessCache();
  setPlatform('android', 37);
  mockMod.supportsOnDeviceRecognition.mockImplementation(() => true);
  mockMod.getSupportedLocales.mockImplementation(async () => ({ locales: ['en-US'], installedLocales: ['en-US'] }));
  mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => ({ status: 'granted', granted: true, canAskAgain: true }));
  mockMod.requestMicrophonePermissionsAsync.mockImplementation(async () => ({ status: 'granted', granted: true, canAskAgain: true }));
  mockMod.start.mockImplementation(() => {});
  jest.clearAllMocks();
});
afterEach(() => {
  stt.abort();
  // Never the prompt-free combined request, never a model download, on any path.
  expect(mockMod.requestPermissionsAsync).not.toHaveBeenCalled();
  expect(mockMod.androidTriggerOfflineModelDownload).not.toHaveBeenCalled();
});

describe('readiness gate: every verdict', () => {
  it('READY: en-US installed on-device, API 37', async () => {
    expect(await stt.readiness()).toEqual({ verdict: 'READY', reason: 'installed' });
  });

  const refusals: [string, () => void, string, string][] = [
    ['ANDROID_TOO_OLD (API 32)', () => setPlatform('android', 32), 'ANDROID_TOO_OLD', 'api_32'],
    ['NO_ON_DEVICE_SERVICE', () => mockMod.supportsOnDeviceRecognition.mockImplementation(() => false), 'NO_ON_DEVICE_SERVICE', 'not_configured'],
    [
      'MODEL_NOT_INSTALLED (downloadable)',
      () => mockMod.getSupportedLocales.mockImplementation(async () => ({ locales: ['en-US'], installedLocales: ['de-DE'] })),
      'MODEL_NOT_INSTALLED',
      'supported_not_installed',
    ],
    [
      'MODEL_NOT_INSTALLED (en only, not en-US)',
      () => mockMod.getSupportedLocales.mockImplementation(async () => ({ locales: [], installedLocales: ['en'] })),
      'MODEL_NOT_INSTALLED',
      'not_supported',
    ],
    [
      'UNKNOWN (locale query failed)',
      () => mockMod.getSupportedLocales.mockImplementation(async () => Promise.reject({ code: 'error_5' })),
      'UNKNOWN',
      'query_failed:error_5',
    ],
    [
      'UNKNOWN (on-device check threw)',
      () =>
        mockMod.supportsOnDeviceRecognition.mockImplementation(() => {
          throw new Error('x');
        }),
      'UNKNOWN',
      'on_device_check_failed',
    ],
    ['UNKNOWN (not Android)', () => setPlatform('ios', 18), 'UNKNOWN', 'not_android:ios'],
  ];
  it.each(refusals)('%s → listenOnce refuses with not_ready and never starts', async (_n, arrange, verdict, reason) => {
    arrange();
    expect(await stt.readiness()).toEqual({ verdict, reason });
    expect(await stt.listenOnce()).toEqual({ error: 'not_ready', message: reason });
    expect(mockMod.start).not.toHaveBeenCalled();
    expect(mockMod.addListener).not.toHaveBeenCalled();
  });

  it('caches READY only, and re-checks after the TTL', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    try {
      await stt.readiness();
      await stt.readiness();
      expect(mockMod.getSupportedLocales).toHaveBeenCalledTimes(1);
      jest.setSystemTime(1_000_000 + stt.READY_CACHE_MS + 1);
      await stt.readiness();
      expect(mockMod.getSupportedLocales).toHaveBeenCalledTimes(2);
      // A non-READY verdict is never cached.
      mockMod.getSupportedLocales.mockImplementation(async () => ({ locales: [], installedLocales: [] }));
      stt.resetReadinessCache();
      await stt.readiness();
      await stt.readiness();
      expect(mockMod.getSupportedLocales).toHaveBeenCalledTimes(4);
    } finally {
      jest.useRealTimers();
    }
  });

  it('checks the requested locale, exactly', async () => {
    expect((await stt.readiness('de-DE')).verdict).toBe('MODEL_NOT_INSTALLED');
    expect(await stt.listenOnce({ locale: 'de-DE' })).toEqual({ error: 'not_ready', message: 'not_supported' });
    expect(mockMod.start).not.toHaveBeenCalled();
  });

  it('verdictNeedsMic only for query_failed:error_9', () => {
    expect(stt.verdictNeedsMic({ verdict: 'UNKNOWN', reason: 'query_failed:error_9' })).toBe(true);
    expect(stt.verdictNeedsMic({ verdict: 'UNKNOWN', reason: 'query_failed:error_5' })).toBe(false);
    expect(stt.verdictNeedsMic({ verdict: 'READY', reason: 'installed' })).toBe(false);
  });
});

describe('fixed start options', () => {
  it('START_OPTIONS is frozen and exactly on-device, one utterance', () => {
    expect(Object.isFrozen(stt.START_OPTIONS)).toBe(true);
    expect(stt.START_OPTIONS).toEqual({ requiresOnDeviceRecognition: true, interimResults: true, continuous: false, maxAlternatives: 1 });
  });

  it('start() receives exactly the fixed options + lang, and nothing that could save audio or pick a service', async () => {
    const [p] = await started({ locale: 'en-US' });
    const opts = mockMod.start.mock.calls[0][0] as Record<string, unknown>;
    expect(opts).toStrictEqual({ requiresOnDeviceRecognition: true, interimResults: true, continuous: false, maxAlternatives: 1, lang: 'en-US' });
    for (const k of ['recordingOptions', 'audioSource', 'androidRecognitionServicePackage', 'androidIntentOptions', 'androidIntent']) {
      expect(opts).not.toHaveProperty(k);
    }
    emit('result', result('hi', true));
    emit('end');
    await expect(p).resolves.toEqual({ text: 'hi' });
  });

  it('defaults lang to en-US', async () => {
    const [p] = await started();
    expect((mockMod.start.mock.calls[0][0] as { lang: string }).lang).toBe('en-US');
    stt.abort();
    await p;
  });
});

describe('listening', () => {
  it('streams partials, resolves with the final text on end, and removes its listeners', async () => {
    const partials: string[] = [];
    const [p] = await started({ onPartial: (t) => partials.push(t) });
    emit('result', result('hello', false));
    emit('result', result('hello there', false));
    emit('result', result('Hello there.', true));
    emit('end');
    await expect(p).resolves.toEqual({ text: 'Hello there.' });
    expect(partials).toEqual(['hello', 'hello there']);
    expect([...handlers.values()].every((s) => s.size === 0)).toBe(true);
    expect(stt.isListening()).toBe(false);
  });

  it('end with only partials commits the last partial, marked partial', async () => {
    const [p] = await started();
    emit('result', result('half a', false));
    emit('end');
    await expect(p).resolves.toEqual({ text: 'half a', partial: true });
  });

  it('nomatch / silence → no_speech', async () => {
    const [p] = await started();
    emit('nomatch');
    emit('end');
    await expect(p).resolves.toEqual({ error: 'no_speech' });
  });

  it('#158/#165: `client` after partials keeps the last partial', async () => {
    const [p] = await started();
    emit('result', result('turn on the', false));
    emit('error', { error: 'client', message: 'x', code: 5 });
    await expect(p).resolves.toEqual({ text: 'turn on the', partial: true });
  });

  it('`client` with nothing heard → unknown', async () => {
    const [p] = await started();
    emit('error', { error: 'client', message: 'x', code: 5 });
    await expect(p).resolves.toEqual({ error: 'unknown', message: 'client' });
  });

  it('language-not-supported at start → language_not_supported, and READY is forgotten', async () => {
    await stt.readiness();
    expect(mockMod.getSupportedLocales).toHaveBeenCalledTimes(1);
    const [p] = await started();
    emit('error', { error: 'language-not-supported', message: 'x' });
    await expect(p).resolves.toEqual({ error: 'language_not_supported', message: 'language-not-supported' });
    await stt.readiness();
    expect(mockMod.getSupportedLocales).toHaveBeenCalledTimes(2);
  });

  it('a second listen while one is running → busy, without a second start', async () => {
    const [p] = await started();
    expect(await stt.listenOnce()).toEqual({ error: 'busy' });
    expect(mockMod.start).toHaveBeenCalledTimes(1);
    stt.abort();
    await p;
  });

  it('start() throwing → unknown', async () => {
    mockMod.start.mockImplementation(() => {
      throw new Error('boom');
    });
    expect(await stt.listenOnce()).toEqual({ error: 'unknown', message: 'start_failed' });
    expect(stt.isListening()).toBe(false);
  });
});

describe('error mapping', () => {
  const table: [string, stt.SttError][] = [
    ['aborted', 'aborted'],
    ['not-allowed', 'permission_denied'],
    ['no-speech', 'no_speech'],
    ['speech-timeout', 'no_speech'],
    ['network', 'network'],
    ['language-not-supported', 'language_not_supported'],
    ['service-not-allowed', 'not_ready'],
    ['busy', 'busy'],
    ['too-many-requests', 'busy'],
    ['audio-capture', 'busy'],
    ['client', 'unknown'],
    ['bad-grammar', 'unknown'],
    ['interrupted', 'unknown'],
    ['unknown', 'unknown'],
    ['something-new', 'unknown'],
  ];
  it.each(table)('%s → %s', (code, want) => {
    expect(stt.mapError(code)).toBe(want);
  });

  it.each([
    ['network', 'network'],
    ['not-allowed', 'permission_denied'],
    ['busy', 'busy'],
    ['service-not-allowed', 'not_ready'],
  ] as const)('a runtime `%s` event resolves %s', async (code, want) => {
    const [p] = await started();
    emit('error', { error: code, message: 'x' });
    await expect(p).resolves.toEqual({ error: want, message: code });
  });

  it('a runtime no-speech after partials keeps the partial', async () => {
    const [p] = await started();
    emit('result', result('so', false));
    emit('error', { error: 'no-speech', message: 'x' });
    await expect(p).resolves.toEqual({ text: 'so', partial: true });
  });
});

describe('stop / abort / signal', () => {
  it('stop() asks the recognizer to finish and resolves with the final result', async () => {
    const [p] = await started();
    emit('result', result('remind me', false));
    const s = stt.stop();
    expect(mockMod.stop).toHaveBeenCalledTimes(1);
    emit('result', result('Remind me.', true));
    emit('end');
    await s;
    await expect(p).resolves.toEqual({ text: 'Remind me.' });
  });

  it('stop() with no final within the grace period → last partial, and the session is aborted', async () => {
    jest.useFakeTimers();
    try {
      const p = stt.listenOnce();
      await flush();
      emit('result', result('almost', false));
      void stt.stop();
      jest.advanceTimersByTime(stt.END_GRACE_MS + 1);
      await expect(p).resolves.toEqual({ text: 'almost', partial: true });
      expect(mockMod.abort).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('an utterance is capped at MAX_LISTEN_MS (asks to finish)', async () => {
    jest.useFakeTimers();
    try {
      const p = stt.listenOnce();
      await flush();
      jest.advanceTimersByTime(stt.MAX_LISTEN_MS);
      expect(mockMod.stop).toHaveBeenCalledTimes(1);
      emit('result', result('long', true));
      emit('end');
      await expect(p).resolves.toEqual({ text: 'long' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('abort() discards: aborted at once, partials dropped', async () => {
    const [p] = await started();
    emit('result', result('secret', false));
    stt.abort();
    expect(mockMod.abort).toHaveBeenCalled();
    await expect(p).resolves.toEqual({ error: 'aborted' });
    emit('result', result('late', true)); // no listener left
    expect(stt.isListening()).toBe(false);
  });

  it('an AbortSignal aborts a running listen', async () => {
    const c = new AbortController();
    const [p] = await started({ signal: c.signal });
    c.abort();
    await expect(p).resolves.toEqual({ error: 'aborted' });
  });

  it('an already-aborted signal never starts', async () => {
    const c = new AbortController();
    c.abort();
    expect(await stt.listenOnce({ signal: c.signal })).toEqual({ error: 'aborted' });
    expect(mockMod.start).not.toHaveBeenCalled();
  });

  it('abort during the readiness check never starts', async () => {
    let release!: (v: { locales: string[]; installedLocales: string[] }) => void;
    mockMod.getSupportedLocales.mockImplementation(() => new Promise((r) => (release = r)));
    const p = stt.listenOnce();
    await flush();
    stt.abort();
    release({ locales: ['en-US'], installedLocales: ['en-US'] });
    await expect(p).resolves.toEqual({ error: 'aborted' });
    await flush();
    expect(mockMod.start).not.toHaveBeenCalled();
  });

  it('stop() and abort() with nothing running are no-ops', async () => {
    await stt.stop();
    stt.abort();
    expect(mockMod.stop).not.toHaveBeenCalled();
    expect(mockMod.abort).not.toHaveBeenCalled();
  });
});

describe('permission (D14)', () => {
  it('listenOnce never prompts: without the mic it refuses permission_denied and never starts', async () => {
    mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => ({ status: 'undetermined', granted: false, canAskAgain: true }));
    expect(await stt.listenOnce()).toEqual({ error: 'permission_denied' });
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();
    expect(mockMod.start).not.toHaveBeenCalled();
  });

  it('already granted → granted, no prompt, no explanation', async () => {
    const explain = jest.fn(async () => true);
    expect(await stt.ensureMicPermission({ explain })).toBe('granted');
    expect(explain).not.toHaveBeenCalled();
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();
  });

  it('first use: explains, then asks; "Not now" → denied without a prompt', async () => {
    mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => ({ status: 'undetermined', granted: false, canAskAgain: true }));
    const no = jest.fn(async () => false);
    expect(await stt.ensureMicPermission({ explain: no })).toBe('denied');
    expect(no).toHaveBeenCalledTimes(1);
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();

    const yes = jest.fn(async () => true);
    expect(await stt.ensureMicPermission({ explain: yes })).toBe('granted');
    expect(mockMod.requestMicrophonePermissionsAsync).toHaveBeenCalledTimes(1);
  });

  it('denied at the prompt → denied; denied and cannot ask again → blocked', async () => {
    mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => ({ status: 'undetermined', granted: false, canAskAgain: true }));
    mockMod.requestMicrophonePermissionsAsync.mockImplementationOnce(async () => ({ status: 'denied', granted: false, canAskAgain: true }));
    expect(await stt.ensureMicPermission()).toBe('denied');
    mockMod.requestMicrophonePermissionsAsync.mockImplementationOnce(async () => ({ status: 'denied', granted: false, canAskAgain: false }));
    expect(await stt.ensureMicPermission()).toBe('blocked');
  });

  it('blocked already → blocked, no explanation, no prompt', async () => {
    mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => ({ status: 'denied', granted: false, canAskAgain: false }));
    const explain = jest.fn(async () => true);
    expect(await stt.ensureMicPermission({ explain })).toBe('blocked');
    expect(explain).not.toHaveBeenCalled();
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();
  });

  it('a throwing permission call fails closed', async () => {
    mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => Promise.reject(new Error('x')));
    expect(await stt.micPermission()).toBe('denied');
    mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => ({ status: 'undetermined', granted: false, canAskAgain: true }));
    mockMod.requestMicrophonePermissionsAsync.mockImplementationOnce(async () => Promise.reject(new Error('x')));
    expect(await stt.ensureMicPermission()).toBe('denied');
  });
});

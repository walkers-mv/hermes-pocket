/**
 * Wave 3c V2: the composer's push-to-talk mic (expo-speech-recognition mocked, Android).
 * No prompt on mount; first tap explains, then asks (D14); interim text goes into the
 * draft; tap again stops; it NEVER sends; failure states with their links; a send or
 * leaving the chat drops the utterance.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { useState } from 'react';
import { Alert, AppState, Linking, Platform } from 'react-native';
import { parseHealth } from '@/lib/protocol';
import { MIC_EXPLAIN, resetReadinessCache, abort as sttAbort } from '@/voice/stt';
import { Composer } from '../Composer';

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('expo-image-picker', () => ({ getPendingResultAsync: async () => null }));
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
const mockPush = jest.fn();
jest.mock('expo-router', () => ({ router: { push: (...a: unknown[]) => mockPush(...a) } }));
const mockApp = { client: null, health: parseHealth({ status: 'ok', commands: {} }), reportError: jest.fn() };
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

type Handler = (e: unknown) => void;
const handlers = new Map<string, Set<Handler>>();
function emit(name: string, e: unknown = null) {
  for (const h of [...(handlers.get(name) ?? [])]) h(e);
}
const undetermined = { status: 'undetermined', granted: false, canAskAgain: true };
const granted = { status: 'granted', granted: true, canAskAgain: true };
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
  getMicrophonePermissionsAsync: jest.fn(async (): Promise<typeof granted> => undetermined),
  requestMicrophonePermissionsAsync: jest.fn(async (): Promise<typeof granted> => granted),
  requestPermissionsAsync: jest.fn(),
  start: jest.fn((_o: object) => {}),
  stop: jest.fn(),
  abort: jest.fn(),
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

const result = (transcript: string, isFinal: boolean) => ({ isFinal, results: [{ transcript, confidence: 0.9, segments: [] }] });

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

const sends = { onSubmit: jest.fn(), sendWith: jest.fn(() => 'local_1') };

/** A screen-like harness that owns the draft, like session/[id].tsx does. */
function Harness({ initial = '' }: { initial?: string }) {
  const [draft, setDraft] = useState(initial);
  return (
    <Composer
      sessionId="s1"
      draft={draft}
      onChangeDraft={setDraft}
      busy={false}
      onSubmit={() => {
        sends.onSubmit();
        setDraft('');
      }}
      sendWith={sends.sendWith}
    />
  );
}

const draftText = () => screen.getByLabelText('Message').props.value as string;
const mic = () => screen.getByTestId('composer-mic');

/** Grants the mic up front so a tap goes straight to listening. */
async function listening(initial = '') {
  mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => granted);
  await render(<Harness initial={initial} />);
  await fireEvent.press(mic());
  await waitFor(() => expect(mockMod.start).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.getByLabelText('Stop dictation')).toBeTruthy());
}

let alert: jest.SpyInstance;
beforeEach(() => {
  jest.clearAllMocks();
  handlers.clear();
  sttAbort();
  resetReadinessCache();
  setPlatform('android', 37);
  mockMod.supportsOnDeviceRecognition.mockImplementation(() => true);
  mockMod.getSupportedLocales.mockImplementation(async () => ({ locales: ['en-US'], installedLocales: ['en-US'] }));
  mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => undetermined);
  // Like Android: what the prompt returns is what later status checks see.
  mockMod.requestMicrophonePermissionsAsync.mockImplementation(async () => {
    mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => granted);
    return granted;
  });
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});
afterEach(() => {
  // Never sends by itself, never the combined permission request.
  expect(sends.sendWith).not.toHaveBeenCalled();
  expect(mockMod.requestPermissionsAsync).not.toHaveBeenCalled();
});

async function pressAlert(label: string, call = 0) {
  const buttons = alert.mock.calls[call][2] as { text: string; onPress?: () => void }[];
  await act(async () => buttons.find((b) => b.text === label)?.onPress?.());
}

describe('composer mic', () => {
  it('is Android-only', async () => {
    setPlatform('ios', 18);
    await render(<Harness />);
    expect(screen.queryByTestId('composer-mic')).toBeNull();
  });

  it('mount touches nothing: no permission check, no prompt, no gate', async () => {
    await render(<Harness />);
    expect(mic()).toBeTruthy();
    expect(screen.getByLabelText('Dictate')).toBeTruthy();
    for (const fn of [mockMod.getMicrophonePermissionsAsync, mockMod.requestMicrophonePermissionsAsync, mockMod.getSupportedLocales, mockMod.start]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it('first tap explains before Android asks; "Not now" asks nothing and starts nothing', async () => {
    await render(<Harness />);
    await fireEvent.press(mic());
    await waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    expect(alert.mock.calls[0][1]).toBe(MIC_EXPLAIN);
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();
    await pressAlert('Not now');
    expect(await screen.findByTestId('voice-notice')).toHaveTextContent(/needs the microphone/);
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();
    expect(mockMod.start).not.toHaveBeenCalled();
  });

  it('Continue → Android prompt → listening with the fixed on-device options; partials into the draft; never sends', async () => {
    await render(<Harness initial="Note:" />);
    await fireEvent.press(mic());
    await waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    await pressAlert('Continue');
    await waitFor(() => expect(mockMod.start).toHaveBeenCalledTimes(1));
    expect(mockMod.requestMicrophonePermissionsAsync).toHaveBeenCalledTimes(1);
    expect(mockMod.start.mock.calls[0][0]).toStrictEqual({
      requiresOnDeviceRecognition: true,
      interimResults: true,
      continuous: false,
      maxAlternatives: 1,
      lang: 'en-US',
    });
    expect(await screen.findByLabelText('Stop dictation')).toBeTruthy();
    expect(screen.getByLabelText('Message').props.editable).toBe(false);
    expect(screen.getByLabelText('Message').props.placeholder).toBe('Listening…');

    await act(async () => emit('result', result('buy', false)));
    expect(draftText()).toBe('Note: buy');
    await act(async () => emit('result', result('buy milk', false)));
    expect(draftText()).toBe('Note: buy milk');
    await act(async () => {
      emit('result', result('buy milk.', true));
      emit('end');
    });
    await waitFor(() => expect(screen.getByLabelText('Dictate')).toBeTruthy());
    expect(draftText()).toBe('Note: buy milk.');
    expect(screen.getByLabelText('Message').props.editable).toBe(true);
    expect(sends.onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByTestId('voice-notice')).toBeNull();
  });

  it('a second session after a grant skips the explanation', async () => {
    await listening();
    await act(async () => {
      emit('result', result('one', true));
      emit('end');
    });
    await waitFor(() => expect(screen.getByLabelText('Dictate')).toBeTruthy());
    await fireEvent.press(mic());
    await waitFor(() => expect(mockMod.start).toHaveBeenCalledTimes(2));
    expect(alert).not.toHaveBeenCalled();
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();
  });

  it('tap while listening stops (keeps what was heard)', async () => {
    await listening();
    await act(async () => emit('result', result('half', false)));
    await fireEvent.press(mic());
    expect(mockMod.stop).toHaveBeenCalledTimes(1);
    await act(async () => {
      emit('result', result('half done', true));
      emit('end');
    });
    await waitFor(() => expect(screen.getByLabelText('Dictate')).toBeTruthy());
    expect(draftText()).toBe('half done');
    expect(sends.onSubmit).not.toHaveBeenCalled();
  });

  it('not READY → explains, links to Voice check, and never asks for the mic or starts', async () => {
    mockMod.getSupportedLocales.mockImplementation(async () => ({ locales: ['en-US'], installedLocales: [] }));
    await render(<Harness />);
    await fireEvent.press(mic());
    expect(await screen.findByTestId('voice-notice')).toHaveTextContent(/isn’t ready/);
    // The gate reads the permission status (no prompt); it never asks.
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
    expect(mockMod.start).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText('Voice check'));
    expect(mockPush).toHaveBeenCalledWith('/settings/voice-diagnostics');
    expect(screen.queryByTestId('voice-notice')).toBeNull();
  });

  it('blocked (cannot ask again) → no explanation, no prompt, "Open settings"', async () => {
    mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => ({ status: 'denied', granted: false, canAskAgain: false }));
    const open = jest.spyOn(Linking, 'openSettings').mockImplementation(async () => {});
    await render(<Harness />);
    await fireEvent.press(mic());
    expect(await screen.findByTestId('voice-notice')).toHaveTextContent(/Turn it on in Settings/);
    expect(alert).not.toHaveBeenCalled();
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText('Open settings'));
    expect(open).toHaveBeenCalledTimes(1);
    expect(mockMod.start).not.toHaveBeenCalled();
  });

  it('denied at the Android prompt → a notice, no start', async () => {
    mockMod.requestMicrophonePermissionsAsync.mockImplementation(async () => ({ status: 'denied', granted: false, canAskAgain: true }));
    await render(<Harness />);
    await fireEvent.press(mic());
    await waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    await pressAlert('Continue');
    expect(await screen.findByTestId('voice-notice')).toHaveTextContent(/needs the microphone/);
    expect(mockMod.start).not.toHaveBeenCalled();
  });

  it.each([
    ['no-speech', /Didn’t catch that/],
    ['network', /only uses on-device recognition/],
    ['busy', /microphone is busy/],
    ['language-not-supported', /isn’t ready/],
  ])('recognizer error %s → its notice, draft untouched', async (code, text) => {
    await listening('keep');
    await act(async () => emit('error', { error: code, message: 'x' }));
    expect(await screen.findByTestId('voice-notice')).toHaveTextContent(text);
    expect(draftText()).toBe('keep');
    expect(screen.getByLabelText('Dictate')).toBeTruthy();
  });

  it('a notice can be dismissed', async () => {
    await listening();
    await act(async () => emit('error', { error: 'busy', message: 'x' }));
    await fireEvent.press(await screen.findByLabelText('Dismiss voice message'));
    expect(screen.queryByTestId('voice-notice')).toBeNull();
  });

  it('Send while listening aborts dictation: no late partial refills the cleared box', async () => {
    await listening();
    await act(async () => emit('result', result('send this', false)));
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(sends.onSubmit).toHaveBeenCalledTimes(1); // the user's tap, not the mic
    sends.onSubmit.mockClear();
    expect(mockMod.abort).toHaveBeenCalled();
    await act(async () => emit('result', result('send this please', false)));
    expect(draftText()).toBe('');
    expect(screen.getByLabelText('Dictate')).toBeTruthy();
  });

  it('leaving the chat discards the utterance', async () => {
    await listening();
    await act(async () => emit('result', result('bye', false)));
    await screen.unmount();
    expect(mockMod.abort).toHaveBeenCalled();
  });

  it('going to the background finishes listening (Android stops background capture)', async () => {
    const listeners: ((s: string) => void)[] = [];
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_t, fn) => {
      listeners.push(fn as (s: string) => void);
      return { remove: () => {} } as ReturnType<typeof AppState.addEventListener>;
    });
    await listening();
    await act(async () => listeners.forEach((l) => l('background')));
    expect(mockMod.stop).toHaveBeenCalledTimes(1);
  });

  it('double tap while starting starts once', async () => {
    mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => granted);
    await render(<Harness />);
    await fireEvent.press(mic());
    await fireEvent.press(mic());
    await waitFor(() => expect(mockMod.start).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockMod.start).toHaveBeenCalledTimes(1);
  });
});

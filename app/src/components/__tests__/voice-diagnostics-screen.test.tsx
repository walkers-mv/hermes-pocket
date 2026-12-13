/**
 * Settings → Voice check screen with expo-speech-recognition mocked: one state per
 * verdict, checking spinner, Copy report, and the D14 permission flow (asked only after
 * a tap on Run check plus a confirm, never on mount). start() is never called.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert, Platform } from 'react-native';
import VoiceDiagnosticsScreen from '../../app/settings/voice-diagnostics';
import { MIC_EXPLAIN } from '@/voice/diagnostics';

const mockSetString = jest.fn(async (_s: string) => true);
jest.mock('expo-clipboard', () => ({ setStringAsync: (s: string) => mockSetString(s) }));

const mockMod = {
  supportsOnDeviceRecognition: jest.fn(() => true),
  isRecognitionAvailable: jest.fn(() => true),
  getDefaultRecognitionService: jest.fn(() => ({ packageName: 'com.google.android.tts' })),
  getAssistantService: jest.fn(() => ({ packageName: 'com.samsung.android.bixby.agent' })),
  getSpeechRecognitionServices: jest.fn(() => ['com.google.android.tts']),
  getSupportedLocales: jest.fn(async (_o: object): Promise<{ locales: string[]; installedLocales: string[] }> => ({
    locales: ['en-US'],
    installedLocales: ['en-US'],
  })),
  getMicrophonePermissionsAsync: jest.fn(async () => ({ status: 'undetermined', granted: false, canAskAgain: true })),
  requestMicrophonePermissionsAsync: jest.fn(async () => ({ status: 'granted', granted: true, canAskAgain: true })),
  requestPermissionsAsync: jest.fn(),
  start: jest.fn(),
  stop: jest.fn(),
  abort: jest.fn(),
};
jest.mock('expo-speech-recognition', () => ({
  get ExpoSpeechRecognitionModule() {
    return mockMod;
  },
}));

const realOS = Platform.OS;
const realVersion = Platform.Version;
const realConstants = Platform.constants;
function setPlatform(OS: string, Version: number) {
  Object.defineProperty(Platform, 'OS', { configurable: true, get: () => OS });
  Object.defineProperty(Platform, 'Version', { configurable: true, get: () => Version });
  Object.defineProperty(Platform, 'constants', {
    configurable: true,
    get: () => ({ ...realConstants, Manufacturer: 'samsung', Model: 'SM-S936U', Release: '16' }),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  setPlatform('android', 36);
  mockMod.supportsOnDeviceRecognition.mockImplementation(() => true);
  mockMod.getSupportedLocales.mockImplementation(async () => ({ locales: ['en-US'], installedLocales: ['en-US'] }));
  mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => ({
    status: 'undetermined',
    granted: false,
    canAskAgain: true,
  }));
});
afterAll(() => {
  Object.defineProperty(Platform, 'OS', { configurable: true, get: () => realOS });
  Object.defineProperty(Platform, 'Version', { configurable: true, get: () => realVersion });
  Object.defineProperty(Platform, 'constants', { configurable: true, get: () => realConstants });
});
afterEach(() => {
  // Neither recording nor any prompt-free permission request, on any path.
  expect(mockMod.start).not.toHaveBeenCalled();
  expect(mockMod.requestPermissionsAsync).not.toHaveBeenCalled();
});

async function verdict() {
  const v = await screen.findByTestId('voice-verdict');
  return v;
}

describe('VoiceDiagnosticsScreen', () => {
  it('shows a spinner while checking, then READY with the device rows, without prompting', async () => {
    let resolve!: (v: { locales: string[]; installedLocales: string[] }) => void;
    mockMod.getSupportedLocales.mockImplementation(() => new Promise((r) => (resolve = r)));
    await render(<VoiceDiagnosticsScreen />);
    expect(await screen.findByTestId('voice-checking')).toBeTruthy();
    resolve({ locales: ['en-US'], installedLocales: ['en_US'] });
    expect(await verdict()).toHaveTextContent(/READY/);
    expect(screen.getByText('samsung SM-S936U · Android 16')).toBeTruthy();
    expect(screen.getByText('36')).toBeTruthy();
    expect(screen.getByText('com.samsung.android.bixby.agent')).toBeTruthy();
    expect(screen.getByText('undetermined')).toBeTruthy();
    expect(screen.getByText('Run check')).toBeTruthy();
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();
  });

  it('MODEL_NOT_INSTALLED', async () => {
    mockMod.getSupportedLocales.mockImplementation(async () => ({ locales: ['en-US', 'de-DE'], installedLocales: ['de-DE'] }));
    await render(<VoiceDiagnosticsScreen />);
    expect(await verdict()).toHaveTextContent(/MODEL_NOT_INSTALLED/);
    expect(screen.getByText('supported_not_installed')).toBeTruthy();
  });

  it('NO_ON_DEVICE_SERVICE, and the locale query is not made', async () => {
    mockMod.supportsOnDeviceRecognition.mockImplementation(() => false);
    await render(<VoiceDiagnosticsScreen />);
    expect(await verdict()).toHaveTextContent(/NO_ON_DEVICE_SERVICE/);
    expect(mockMod.getSupportedLocales).not.toHaveBeenCalled();
    expect(screen.getByText('not queried')).toBeTruthy();
  });

  it('ANDROID_TOO_OLD below API 33', async () => {
    setPlatform('android', 32);
    await render(<VoiceDiagnosticsScreen />);
    expect(await verdict()).toHaveTextContent(/ANDROID_TOO_OLD/);
    expect(mockMod.getSupportedLocales).not.toHaveBeenCalled();
  });

  it('UNKNOWN when the query fails with another code; Run check just re-runs', async () => {
    mockMod.getSupportedLocales.mockImplementation(async () => Promise.reject(Object.assign(new Error('x'), { code: 'error_5' })));
    const alert = jest.spyOn(Alert, 'alert');
    await render(<VoiceDiagnosticsScreen />);
    expect(await verdict()).toHaveTextContent(/UNKNOWN/);
    expect(screen.getAllByText('query_failed:error_5')).toHaveLength(2); // reason + locale row
    expect(screen.queryByTestId('voice-needs-mic')).toBeNull();
    await fireEvent.press(screen.getByTestId('voice-run'));
    await waitFor(() => expect(mockMod.getSupportedLocales).toHaveBeenCalledTimes(2));
    expect(alert).not.toHaveBeenCalled();
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();
  });

  it('error_9: explains, asks only after Run check + Continue, then re-checks', async () => {
    mockMod.getSupportedLocales.mockImplementation(async () => Promise.reject(Object.assign(new Error('x'), { code: 'error_9' })));
    const alert = jest.spyOn(Alert, 'alert');
    await render(<VoiceDiagnosticsScreen />);
    expect(await verdict()).toHaveTextContent(/UNKNOWN/);
    expect(screen.getByTestId('voice-needs-mic')).toHaveTextContent(MIC_EXPLAIN);
    expect(screen.getByText('Run check (asks for microphone)')).toBeTruthy();
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();

    // Cancel: nothing requested, nothing re-run.
    await fireEvent.press(screen.getByTestId('voice-run'));
    expect(alert).toHaveBeenCalledWith('Microphone permission', MIC_EXPLAIN, expect.any(Array));
    const buttons = alert.mock.calls[0][2] as { text: string; onPress?: () => void }[];
    buttons.find((b) => b.text === 'Cancel')?.onPress?.();
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();
    expect(mockMod.getSupportedLocales).toHaveBeenCalledTimes(1);

    // Continue: request, then the check runs again and now succeeds.
    mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => ({ status: 'granted', granted: true, canAskAgain: true }));
    mockMod.getSupportedLocales.mockImplementation(async () => ({ locales: ['en-US'], installedLocales: ['en-US'] }));
    await fireEvent.press(screen.getByTestId('voice-run'));
    const buttons2 = alert.mock.calls[1][2] as { text: string; onPress?: () => void }[];
    buttons2.find((b) => b.text === 'Continue')?.onPress?.();
    await waitFor(() => expect(screen.getByTestId('voice-verdict')).toHaveTextContent(/READY/));
    expect(mockMod.requestMicrophonePermissionsAsync).toHaveBeenCalledTimes(1);
    expect(screen.getByText('granted')).toBeTruthy();
  });

  it('error_9 with the permission permanently denied: points to Android settings, never prompts', async () => {
    mockMod.getSupportedLocales.mockImplementation(async () => Promise.reject(Object.assign(new Error('x'), { code: 'error_9' })));
    mockMod.getMicrophonePermissionsAsync.mockImplementation(async () => ({ status: 'denied', granted: false, canAskAgain: false }));
    const alert = jest.spyOn(Alert, 'alert');
    await render(<VoiceDiagnosticsScreen />);
    expect(await screen.findByTestId('voice-mic-blocked')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('voice-run'));
    await waitFor(() => expect(mockMod.getSupportedLocales).toHaveBeenCalledTimes(2));
    expect(alert).not.toHaveBeenCalled();
    expect(mockMod.requestMicrophonePermissionsAsync).not.toHaveBeenCalled();
  });

  it('Copy report copies the plain-text report', async () => {
    await render(<VoiceDiagnosticsScreen />);
    await verdict();
    await fireEvent.press(screen.getByTestId('voice-copy'));
    await waitFor(() => expect(mockSetString).toHaveBeenCalledTimes(1));
    const text = mockSetString.mock.calls[0][0];
    expect(text).toContain('Verdict: READY (installed)');
    expect(text).toContain('Device: samsung SM-S936U, Android 16 (API 36)');
    expect(text).toContain('en-US installed on-device: yes');
    expect(await screen.findByText('Copied')).toBeTruthy();
  });
});

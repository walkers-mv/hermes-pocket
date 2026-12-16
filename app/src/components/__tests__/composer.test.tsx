/**
 * W2-A2 composer: + menu → pickers, upload with progress, chips with
 * remove/retry, limits, send carries upload ids only when ready; S4 tool
 * toggles hidden unless the bridge says available, narrowing resets after a send.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import { forgetUploads, type Uploader } from '@/lib/attachments';
import { parseHealth } from '@/lib/protocol';
import { Composer } from '../Composer';

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

const mockPicker = {
  launchImageLibraryAsync: jest.fn(),
  launchCameraAsync: jest.fn(),
  getCameraPermissionsAsync: jest.fn(),
  requestCameraPermissionsAsync: jest.fn(),
  requestMediaLibraryPermissionsAsync: jest.fn(),
  getPendingResultAsync: jest.fn(async () => null),
};
// Forwarders: the factory runs before `mockPicker` is initialised (imports are hoisted).
jest.mock('expo-image-picker', () =>
  Object.fromEntries(
    [
      'launchImageLibraryAsync',
      'launchCameraAsync',
      'getCameraPermissionsAsync',
      'requestCameraPermissionsAsync',
      'requestMediaLibraryPermissionsAsync',
      'getPendingResultAsync',
    ].map((k) => [k, (...a: unknown[]) => (mockPicker as Record<string, (...x: unknown[]) => unknown>)[k](...a)]),
  ),
);
const mockDocs = { getDocumentAsync: jest.fn() };
jest.mock('expo-document-picker', () => ({ getDocumentAsync: (...a: unknown[]) => mockDocs.getDocumentAsync(...a) }));

const mockRequest = jest.fn<Promise<unknown>, [string, unknown?]>(async () => null);
const mockApp: { client: unknown; health: unknown; reportError: jest.Mock } = {
  client: { baseUrl: 'https://box', authHeaders: () => ({ Authorization: 'Bearer dev' }), request: mockRequest },
  health: parseHealth({ status: 'ok', commands: {} }),
  reportError: jest.fn(),
};
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

const ID = 'upl_0123456789abcdef';

/** An uploader the test resolves by hand. */
function manualUploader() {
  const pending: { resolve: (r: { status: number; body: string }) => void; onProgress: (p: number) => void }[] = [];
  const fn: Uploader = (req) =>
    new Promise((resolve) => {
      pending.push({ resolve, onProgress: req.onProgress });
    });
  return { fn: jest.fn(fn), pending };
}

const ok = (id = ID) => ({ status: 201, body: JSON.stringify({ upload_id: id, kind: 'file', size: 10, name: 'n' }) });

async function setup(over: Partial<React.ComponentProps<typeof Composer>> = {}) {
  const props = {
    sessionId: 's1',
    draft: '',
    onChangeDraft: jest.fn(),
    busy: false,
    onSubmit: jest.fn(),
    sendWith: jest.fn(() => 'local_1'),
    ...over,
  };
  await render(<Composer {...props} />);
  return { props };
}

async function openMenuAndPick(label: string) {
  await fireEvent.press(screen.getByLabelText('Add attachment'));
  await fireEvent.press(await screen.findByText(label));
  await act(async () => {
    jest.advanceTimersByTime(350); // the sheet closes before the picker opens
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  forgetUploads();
  mockApp.health = parseHealth({ status: 'ok', commands: {} });
  mockRequest.mockImplementation(async () => null);
});
afterEach(() => {
  jest.useRealTimers();
});

describe('attachments', () => {
  it('File → uploads with progress; send is blocked until ready, then carries the id', async () => {
    const up = manualUploader();
    mockDocs.getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///c/r.pdf', name: 'r.pdf', mimeType: 'application/pdf', size: 1000, lastModified: 0 }],
    });
    const { props } = await setup({ draft: 'read this', uploader: up.fn });
    await openMenuAndPick('File');
    expect(mockDocs.getDocumentAsync).toHaveBeenCalledWith({
      type: ['*/*'],
      multiple: true,
      copyToCacheDirectory: true,
    });
    await waitFor(() => expect(up.fn).toHaveBeenCalledTimes(1));
    expect(up.fn.mock.calls[0][0].url).toBe('https://box/sessions/s1/uploads');
    await act(async () => up.pending[0].onProgress(0.5));
    expect(screen.getByLabelText('Uploading r.pdf, 50 percent')).toBeTruthy();

    await fireEvent.press(screen.getByLabelText('Send'));
    expect(props.sendWith).not.toHaveBeenCalled();
    expect(props.onSubmit).not.toHaveBeenCalled();

    await act(async () => up.pending[0].resolve(ok()));
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(props.sendWith).toHaveBeenCalledWith('read this', { attachments: [ID] });
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(props.onChangeDraft).toHaveBeenCalledWith('');
    expect(screen.queryByLabelText('r.pdf')).toBeNull(); // chips cleared
  });

  it('a photo-only message can be sent (empty text)', async () => {
    const up = manualUploader();
    mockPicker.launchImageLibraryAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///c/p.jpg', fileName: 'p.jpg', mimeType: 'image/jpeg', fileSize: 500, width: 1, height: 1 }],
    });
    const { props } = await setup({ uploader: up.fn });
    await openMenuAndPick('Photo');
    // Library mode: the system photo picker, no media-library permission prompt.
    expect(mockPicker.launchImageLibraryAsync).toHaveBeenCalledWith(
      expect.objectContaining({ mediaTypes: ['images'], allowsMultipleSelection: true }),
    );
    expect(mockPicker.requestMediaLibraryPermissionsAsync).not.toHaveBeenCalled();
    expect(mockPicker.launchImageLibraryAsync.mock.calls[0][0].legacy).toBeUndefined();
    await waitFor(() => expect(up.pending).toHaveLength(1));
    await act(async () => up.pending[0].resolve(ok()));
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(props.sendWith).toHaveBeenCalledWith('', { attachments: [ID] });
  });

  it('refuses a file over the fallback 50 MB cap (bridge reports none) without uploading', async () => {
    const up = manualUploader();
    mockDocs.getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///c/big.pdf', name: 'big.pdf', mimeType: 'application/pdf', size: 51 * 1024 * 1024, lastModified: 0 }],
    });
    await setup({ uploader: up.fn });
    await openMenuAndPick('File');
    expect(await screen.findByText('big.pdf: Too big (51.0 MB). The limit is 50 MB.')).toBeTruthy();
    expect(up.fn).not.toHaveBeenCalled();
  });

  it('ANYFILE: zip, html and an unknown binary upload; the cap comes from /health uploads.max_bytes', async () => {
    mockApp.health = parseHealth({ status: 'ok', commands: {}, uploads: { max_bytes: 40 * 1024 * 1024, kinds: ['image', 'file'] } });
    const up = manualUploader();
    mockDocs.getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [
        { uri: 'file:///c/site.zip', name: 'site.zip', mimeType: 'application/zip', size: 30 * 1024 * 1024, lastModified: 0 },
        { uri: 'file:///c/index.html', name: 'index.html', mimeType: 'text/html', size: 10, lastModified: 0 },
        { uri: 'file:///c/fw.bin', name: 'fw.bin', mimeType: null, size: 10, lastModified: 0 },
        { uri: 'file:///c/v.mp4', name: 'v.mp4', mimeType: 'video/mp4', size: 41 * 1024 * 1024, lastModified: 0 },
      ],
    });
    await setup({ uploader: up.fn });
    await openMenuAndPick('File');
    await waitFor(() => expect(up.fn).toHaveBeenCalledTimes(3));
    expect(up.fn.mock.calls.map((c) => [c[0].file.name, c[0].file.mime])).toEqual([
      ['site.zip', 'application/zip'],
      ['index.html', 'text/html'],
      ['fw.bin', 'application/octet-stream'],
    ]);
    expect(screen.getByText(/v\.mp4: Too big .* limit is 40 MB/)).toBeTruthy();
    expect(screen.queryByText(/Only images/)).toBeNull();
  });

  describe('U1: gallery photos (quality 0.8 re-encodes; the asset keeps the source type and name)', () => {
    // A stand-in for the bridge's classify(): the declared type must match the sniffed bytes.
    const bytes: Record<string, string> = { 'file:///c/ImagePicker/a1.jpeg': 'image/jpeg', 'file:///c/ImagePicker/a2.png': 'image/png' };
    const bridge: Uploader = jest.fn(async (req) => {
      const sniffed = bytes[req.file.uri];
      if (req.file.mime !== sniffed)
        return { status: 415, body: JSON.stringify({ error: { code: 'unsupported_media_type', message: 'declared type does not match the file' } }) };
      return { status: 201, body: JSON.stringify({ upload_id: ID, kind: 'image', size: 10, name: req.file.name }) };
    });

    it.each([
      ['image/heic', 'IMG_20261128_155700.heic', 'file:///c/ImagePicker/a1.jpeg', 'image/jpeg', 'IMG_20261128_155700.jpg'],
      ['image/png', 'Screenshot_1.png', 'file:///c/ImagePicker/a2.png', 'image/png', 'Screenshot_1.png'],
      ['image/webp', 'w.webp', 'file:///c/ImagePicker/a1.jpeg', 'image/jpeg', 'w.jpg'],
    ])('picker says %s (%s) → sends the written type; the bridge accepts; chip ready', async (mimeType, fileName, uri, mime, name) => {
      (bridge as jest.Mock).mockClear();
      mockPicker.launchImageLibraryAsync.mockResolvedValue({
        canceled: false,
        assets: [{ uri, fileName, mimeType, fileSize: 4_000_000, width: 1, height: 1 }],
      });
      const { props } = await setup({ uploader: bridge });
      await openMenuAndPick('Photo');
      expect(mockPicker.launchImageLibraryAsync.mock.calls.at(-1)[0].quality).toBe(0.8);
      await waitFor(() => expect(bridge).toHaveBeenCalledTimes(1));
      expect((bridge as jest.Mock).mock.calls[0][0].file).toEqual({ uri, mime, name });
      // Ready: no progress, no failure, and the send carries the upload id.
      await waitFor(() => expect(screen.getByLabelText(name)).toBeTruthy());
      expect(screen.queryByTestId('chip-error')).toBeNull();
      await fireEvent.press(screen.getByLabelText('Send'));
      expect(props.sendWith).toHaveBeenCalledWith('', { attachments: [ID] });
    });

    it('the 1.11.1 behaviour (declared heic, JPEG bytes) is what the bridge refuses', async () => {
      const r = await bridge({ url: '', headers: {}, file: { uri: 'file:///c/ImagePicker/a1.jpeg', name: 'x.heic', mime: 'image/heic' }, onProgress: () => {}, signal: new AbortController().signal });
      expect(r.status).toBe(415);
    });
  });

  it('U1: a 415 shows the bridge\'s reason on the chip and offers no retry', async () => {
    const up = manualUploader();
    mockDocs.getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///c/x.png', name: 'x.png', mimeType: 'image/png', size: 10, lastModified: 0 }],
    });
    const { props } = await setup({ draft: 'x', uploader: up.fn });
    await openMenuAndPick('File');
    await waitFor(() => expect(up.pending).toHaveLength(1));
    await act(async () =>
      up.pending[0].resolve({ status: 415, body: JSON.stringify({ error: { code: 'unsupported_media_type', message: 'Not a supported file type: image/x-foo' } }) }),
    );
    expect(screen.getByTestId('chip-error')).toHaveTextContent('Not a supported file type: image/x-foo');
    expect(screen.queryByLabelText('Retry uploading x.png')).toBeNull();
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(props.sendWith).not.toHaveBeenCalled();
    expect(up.fn).toHaveBeenCalledTimes(1); // never retried
    await fireEvent.press(screen.getByLabelText('Remove x.png'));
    expect(screen.queryByTestId('chip-error')).toBeNull();
  });

  it('U1: a retry sends mimeFor(name, type), like the first upload', async () => {
    const up = manualUploader();
    mockDocs.getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///c/n.md', name: 'n.md', mimeType: 'application/octet-stream', size: 10, lastModified: 0 }],
    });
    await setup({ uploader: up.fn });
    await openMenuAndPick('File');
    await waitFor(() => expect(up.pending).toHaveLength(1));
    expect(up.fn.mock.calls[0][0].file.mime).toBe('text/markdown');
    await act(async () => up.pending[0].resolve({ status: 503, body: '' }));
    expect(screen.getByText('Upload failed (503). · Tap to retry')).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('Retry uploading n.md'));
    expect(up.fn).toHaveBeenCalledTimes(2);
    expect(up.fn.mock.calls[1][0].file.mime).toBe('text/markdown');
  });

  it('a failed upload blocks send; retry re-uploads; remove of a ready one DELETEs it', async () => {
    const up = manualUploader();
    mockDocs.getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///c/a.txt', name: 'a.txt', mimeType: 'text/plain', size: 10, lastModified: 0 }],
    });
    const { props } = await setup({ draft: 'x', uploader: up.fn });
    await openMenuAndPick('File');
    await waitFor(() => expect(up.pending).toHaveLength(1));
    await act(async () => up.pending[0].resolve({ status: 500, body: '' }));
    expect(screen.getByLabelText('a.txt, upload failed: Upload failed (500).')).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(props.sendWith).not.toHaveBeenCalled();
    expect(props.onSubmit).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByLabelText('Retry uploading a.txt'));
    expect(up.fn).toHaveBeenCalledTimes(2);
    await act(async () => up.pending[1].resolve(ok()));
    await fireEvent.press(screen.getByLabelText('Remove a.txt'));
    await waitFor(() => expect(mockRequest).toHaveBeenCalledWith(`/uploads/${ID}`, { method: 'DELETE' }));
    // Nothing attached any more → the plain path.
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
    expect(props.sendWith).not.toHaveBeenCalled();
  });

  it('keeps the attachments when it can’t send now (offline or busy)', async () => {
    const up = manualUploader();
    mockDocs.getDocumentAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///c/a.txt', name: 'a.txt', mimeType: 'text/plain', size: 10, lastModified: 0 }],
    });
    const { props } = await setup({ draft: 'x', uploader: up.fn, sendWith: jest.fn(() => null) });
    await openMenuAndPick('File');
    await waitFor(() => expect(up.pending).toHaveLength(1));
    await act(async () => up.pending[0].resolve(ok()));
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(props.sendWith).toHaveBeenCalled();
    expect(screen.getByText(/Can’t send attachments while offline/)).toBeTruthy();
    expect(screen.getByLabelText('a.txt')).toBeTruthy();
    expect(props.onChangeDraft).not.toHaveBeenCalledWith('');
  });

  it('Camera asks for the camera permission in context; denied → no camera, an explanation', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockPicker.getCameraPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
    mockPicker.requestCameraPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: false });
    await setup();
    await openMenuAndPick('Camera');
    await waitFor(() => expect(alert).toHaveBeenCalled());
    expect(mockPicker.requestCameraPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(mockPicker.launchCameraAsync).not.toHaveBeenCalled();
    expect(mockPicker.requestMediaLibraryPermissionsAsync).not.toHaveBeenCalled();
  });

  it('Camera granted → takes a photo and uploads it', async () => {
    const up = manualUploader();
    mockPicker.getCameraPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
    mockPicker.launchCameraAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///c/cam.jpg', fileName: null, mimeType: 'image/jpeg', fileSize: 100, width: 1, height: 1 }],
    });
    await setup({ uploader: up.fn });
    await openMenuAndPick('Camera');
    await waitFor(() => expect(up.fn).toHaveBeenCalledTimes(1));
    expect(up.fn.mock.calls[0][0].file).toMatchObject({ uri: 'file:///c/cam.jpg', mime: 'image/jpeg', name: expect.stringMatching(/^camera-.*\.jpg$/) });
    expect(mockPicker.requestCameraPermissionsAsync).not.toHaveBeenCalled();
  });
});

describe('S4 tool narrowing (RD-A2: set in the header chip, carried here)', () => {
  it('no tools item in the + menu any more; no /toolsets fetch from the composer', async () => {
    mockApp.health = parseHealth({ commands: { tool_toggles: { available: true } } });
    await setup({ draft: 'hi' });
    await fireEvent.press(screen.getByLabelText('Add attachment'));
    expect(await screen.findByText('Photo')).toBeTruthy();
    expect(screen.queryByText('Tools for the next message…')).toBeNull();
    expect(screen.queryByText(/next message only/)).toBeNull();
    expect(mockRequest).not.toHaveBeenCalledWith('/toolsets');
  });

  it('a narrowed chat sends its toolsets with every new turn (sticky, never reset by a send)', async () => {
    const { props } = await setup({ draft: 'hi', toolsets: ['web'] });
    await fireEvent.press(screen.getByLabelText('Send'));
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(props.sendWith).toHaveBeenNthCalledWith(1, 'hi', { toolsets: ['web'] });
    expect(props.sendWith).toHaveBeenNthCalledWith(2, 'hi', { toolsets: ['web'] });
    expect(props.onSubmit).not.toHaveBeenCalled();
  });

  it('untouched (no narrowing): the plain path, no toolsets field', async () => {
    const { props } = await setup({ draft: 'hi' });
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
    expect(props.sendWith).not.toHaveBeenCalled();
  });

  it('while busy a narrowed chat still steers through onSubmit (a steer never carries toolsets)', async () => {
    const { props } = await setup({ draft: 'only the bedroom', toolsets: ['web'], busy: true, onStop: jest.fn() });
    await fireEvent.press(screen.getByTestId('composer-send'));
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
    expect(props.sendWith).not.toHaveBeenCalled();
  });
});

describe('RD-A2 busy composer: Stop / Steer', () => {
  it('glass: the input row is the pill and its action; + rides the chip row above; Stop is a glass button', async () => {
    const { StyleSheet } = jest.requireActual('react-native');
    const { THEMES } = jest.requireActual('@/components/theme');
    await setup({ draft: '', busy: true, onStop: jest.fn() });
    const input = screen.getByLabelText('Message');
    const add = screen.getByLabelText('Add attachment');
    // Not siblings: + is in the chip row, the input in the pill row (the idle placeholder keeps one line).
    expect(add.parent?.parent).not.toBe(input.parent?.parent);
    expect(StyleSheet.flatten(input.props.style).fontSize).toBe(15);
    const stop = StyleSheet.flatten(screen.getByTestId('composer-stop').props.style);
    expect([THEMES.light.card, THEMES.dark.card]).toContain(stop.backgroundColor);
  });

  it('idle: placeholder "Message Hermes…", Send, no Stop', async () => {
    await setup({ draft: '' , onStop: jest.fn() });
    expect(screen.getByLabelText('Message').props.placeholder).toBe('Message Hermes, or / for commands');
    expect(screen.getByTestId('composer-send').props.accessibilityLabel).toBe('Send');
    expect(screen.queryByTestId('composer-stop')).toBeNull();
  });

  it('busy and empty: "Steer the run…", the main button is Stop (no confirm), no steer button', async () => {
    const onStop = jest.fn();
    await setup({ draft: '', busy: true, onStop });
    expect(screen.getByLabelText('Message').props.placeholder).toBe('Steer the run, or / for commands');
    expect(screen.queryByTestId('composer-send')).toBeNull();
    await fireEvent.press(screen.getByLabelText('Stop run'));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('busy with text: Steer appears next to Stop and submits', async () => {
    const onStop = jest.fn();
    const { props } = await setup({ draft: 'also the attic', busy: true, onStop });
    expect(screen.getByTestId('composer-stop')).toBeTruthy();
    expect(screen.getByTestId('composer-send').props.accessibilityLabel).toBe('Steer (sends into the running turn)');
    await fireEvent.press(screen.getByTestId('composer-send'));
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
    expect(onStop).not.toHaveBeenCalled();
  });

  it('stopping: Stop says "Stopping…" (no extra line), is disabled, and Steer is off too', async () => {
    const onStop = jest.fn();
    const { props } = await setup({ draft: 'more', busy: true, onStop, stopping: true });
    expect(screen.queryByText('Stopping…')).toBeNull();
    await fireEvent.press(screen.getByTestId('composer-send'));
    expect(props.onSubmit).not.toHaveBeenCalled();
    const stop = screen.getByTestId('composer-stop');
    expect(stop.props.accessibilityLabel).toBe('Stopping…');
    await fireEvent.press(stop);
    expect(onStop).not.toHaveBeenCalled();
  });

  it('offline with only the chat’s narrowing: the notice is about tools, not attachments', async () => {
    const { props } = await setup({ draft: 'hi', toolsets: ['web'], sendWith: jest.fn(() => null) });
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(props.sendWith).toHaveBeenCalledWith('hi', { toolsets: ['web'] });
    expect(screen.getByText(/this chat uses fewer tools/)).toBeTruthy();
    expect(screen.queryByText(/attachments/)).toBeNull();
  });

  it('RX-FWD: a quoted send while busy goes through sendWith with reply_to (useChat queues it, never steers)', async () => {
    const quote = { messageId: 7, role: 'assistant' as const, snippet: 'earlier' };
    const { props } = await setup({ draft: 'yes', busy: true, onStop: jest.fn(), quote });
    await fireEvent.press(screen.getByTestId('composer-send'));
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(props.sendWith).toHaveBeenCalledWith('yes', { replyTo: { messageId: 7, snippet: 'earlier' } });
  });
});

describe('RX quote bar', () => {
  const quote = { messageId: 1234, role: 'assistant' as const, snippet: 'Line one of the quoted reply that goes on and on' };

  it('shows the role and snippet; × cancels', async () => {
    const onCancelQuote = jest.fn();
    await setup({ draft: 'ok', quote, onCancelQuote });
    expect(screen.getByTestId('quote-bar')).toHaveTextContent(/Replying to Hermes/);
    expect(screen.getByTestId('quote-bar')).toHaveTextContent(/Line one of the quoted reply/);
    await fireEvent.press(screen.getByTestId('quote-cancel'));
    expect(onCancelQuote).toHaveBeenCalledTimes(1);
  });

  it('a plain send with a quote carries reply_to (not the outbox path) and reports the local id', async () => {
    const onQuoteSent = jest.fn();
    const { props } = await setup({ draft: ' sounds good ', quote, onQuoteSent });
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(props.sendWith).toHaveBeenCalledWith('sounds good', { replyTo: { messageId: 1234, snippet: quote.snippet } });
    expect(onQuoteSent).toHaveBeenCalledWith('local_1');
    expect(props.onChangeDraft).toHaveBeenCalledWith('');
  });

  it('a refused send keeps the quote and the draft', async () => {
    const onQuoteSent = jest.fn();
    const { props } = await setup({ draft: 'hi', quote, onQuoteSent, sendWith: jest.fn(() => null) });
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(onQuoteSent).not.toHaveBeenCalled();
    expect(props.onChangeDraft).not.toHaveBeenCalledWith('');
    expect(screen.getByTestId('quote-bar')).toBeTruthy();
    expect(screen.getByText(/Can’t send a reply while offline/)).toBeTruthy();
  });

  it('no quote: a plain send still goes through onSubmit unchanged', async () => {
    const { props } = await setup({ draft: 'hi' });
    expect(screen.queryByTestId('quote-bar')).toBeNull();
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
    expect(props.sendWith).not.toHaveBeenCalled();
  });
});

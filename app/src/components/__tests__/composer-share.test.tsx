/** W3b-A share target: files handed to the composer go through the W2 checks and upload path, once. */
import { render, screen, waitFor } from '@testing-library/react-native';
import { forgetUploads, type PickedFile, type Uploader } from '@/lib/attachments';
import { parseHealth } from '@/lib/protocol';
import { Composer } from '../Composer';

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('expo-image-picker', () => ({ getPendingResultAsync: async () => null }));
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
const mockApp = {
  client: { baseUrl: 'https://box', authHeaders: () => ({ Authorization: 'Bearer dev' }), request: jest.fn(async () => null) },
  health: parseHealth({ status: 'ok', commands: {} }),
  reportError: jest.fn(),
};
jest.mock('@/lib/AppContext', () => ({ useApp: () => mockApp }));

afterEach(() => forgetUploads());

const file = (name: string, mime: string, size = 10): PickedFile => ({ uri: `file:///cache/${name}`, name, mime, size, source: 'file' });

it('uploads shared files of any type on mount, and does not re-add on re-render', async () => {
  const calls: string[] = [];
  const uploader: Uploader = jest.fn(async (req) => {
    calls.push(req.url);
    return { status: 201, body: JSON.stringify({ upload_id: `upl_${calls.length}_0123456789abcdef`, kind: 'file', size: 10, name: 'n' }) };
  });
  const props = {
    sessionId: 's1',
    draft: 'shared text',
    onChangeDraft: jest.fn(),
    busy: false,
    onSubmit: jest.fn(),
    sendWith: jest.fn(() => 'local_1'),
    uploader,
    initialFiles: [file('a.jpg', 'image/jpeg'), file('r.pdf', 'application/pdf'), file('song.mp3', 'audio/mpeg')],
  };
  const r = await render(<Composer {...props} />);
  // ANYFILE: any type is shared through, the mp3 included.
  await waitFor(() => expect(uploader).toHaveBeenCalledTimes(3));
  expect(calls.every((u) => u === 'https://box/sessions/s1/uploads')).toBe(true);
  expect(screen.queryByText(/Only images/)).toBeNull();
  expect(props.sendWith).not.toHaveBeenCalled();
  await r.rerender(<Composer {...props} />);
  expect(uploader).toHaveBeenCalledTimes(3);
});

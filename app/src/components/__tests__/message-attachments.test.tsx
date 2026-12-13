/**
 * W2-A2: a user bubble shows its attachments; the bridge's "Attached:" note is
 * not shown as text; image thumbnails come from the signed URL (GET /uploads/{id}).
 */
import { render, screen, waitFor } from '@testing-library/react-native';
import { forgetUploads, setThumbClient } from '@/lib/attachments';
import type { ChatItem } from '@/lib/chat';
import { MessageBubble } from '../MessageBubble';

jest.mock('react-native-marked', () => ({
  __esModule: true,
  Renderer: class {
    getKey() {
      return 'k';
    }
  },
  useMarkdown: () => [],
}));
jest.mock('../CardView', () => ({ CardView: () => null }));

const ID = 'upl_AAAAAAAAAAAAAAAA';
const user = (content: string): ChatItem => ({ id: '7', role: 'user', content, status: 'sent', tools: [] });

beforeEach(() => {
  forgetUploads();
  setThumbClient(null);
});

it('shows the text without the note, and an image thumbnail from the signed URL', async () => {
  const request = jest.fn(async () => ({ upload_id: ID, url: `/u/tok/cat.jpg`, url_expires_at: Date.now() / 1000 + 600 }));
  setThumbClient({ baseUrl: 'https://box', request });
  await render(
    <MessageBubble
      item={user(`what is this?\nAttached: /data/u/default/alice/${ID}/cat.jpg (image/jpeg, 2048 B)\nAttached: /data/u/default/alice/upl_BBBBBBBBBBBBBBBB/r.pdf (application/pdf, 10 B)`)}
    />,
  );
  expect(screen.getByText('what is this?')).toBeTruthy();
  expect(screen.queryByText(/Attached:/)).toBeNull();
  expect(screen.getByLabelText('Attachment cat.jpg, 2 KB')).toBeTruthy();
  expect(screen.getByLabelText('Attachment r.pdf, 10 B')).toBeTruthy();
  expect(screen.getByText('r.pdf')).toBeTruthy(); // a file chip, not a thumbnail
  await waitFor(() => expect(request).toHaveBeenCalledWith(`/uploads/${ID}`));
  expect(request).toHaveBeenCalledTimes(1); // PDFs don't fetch a thumbnail
  await waitFor(() => expect(screen.getByTestId('attachment-thumb').props.source).toEqual({ uri: 'https://box/u/tok/cat.jpg' }));
});

it('a photo-only message shows no empty text bubble', async () => {
  await render(<MessageBubble item={user(`Attached: /d/${ID}/cat.jpg (image/jpeg, 10 B)`)} />);
  expect(screen.getByLabelText('Attachment cat.jpg, 10 B')).toBeTruthy();
  expect(screen.queryByText('')).toBeNull();
});

it('a message without a note renders as before', async () => {
  await render(<MessageBubble item={user('hello')} />);
  expect(screen.getByText('hello')).toBeTruthy();
  expect(screen.queryByLabelText(/^Attachment /)).toBeNull();
});

it('ANYFILE: a file chip is badged by its extension (ZIP, HTML, CSV, DOCX), PDF/TXT by type', async () => {
  const note = (name: string, mime: string, i: number) => `Attached: /d/upl_${String(i).repeat(16)}/${name} (${mime}, 10 B)`;
  const files: [string, string][] = [
    ['site.zip', 'application/zip'],
    ['index.html', 'text/html'],
    ['data.csv', 'text/csv'],
    ['r.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['r.pdf', 'application/pdf'],
    ['fw', 'application/octet-stream'],
  ];
  await render(<MessageBubble item={user(['look', ...files.map(([n, m], i) => note(n, m, i))].join('\n'))} />);
  expect(screen.getAllByTestId('attachment-badge').map((t) => t.props.children)).toEqual(['ZIP', 'HTML', 'CSV', 'DOCX', 'PDF', 'FILE']);
  expect(screen.queryByText('TXT')).toBeNull();
});

import { ApiError } from '../api';
import { parseHealth } from '../protocol';
import {
  attachReducer,
  bubbleAttachments,
  checkFile,
  deleteUpload,
  expiresAtMs,
  forgetUploads,
  MAX_ATTACHMENTS,
  MAX_UPLOAD_BYTES,
  mimeFor,
  parseAttachmentNote,
  pickedImage,
  retryableUploadStatus,
  attachmentBadge,
  uploadLimit,
  planSend,
  rememberSent,
  resolveSignedUrl,
  sendable,
  uploadAttachment,
  uploadErrorText,
  uploadUrl,
  type Attachment,
  type PickedFile,
  type Uploader,
} from '../attachments';

const pic = (over: Partial<PickedFile> = {}): PickedFile => ({
  uri: 'file:///cache/a.jpg',
  name: 'a.jpg',
  mime: 'image/jpeg',
  size: 1000,
  source: 'photo',
  ...over,
});

const run = (actions: Parameters<typeof attachReducer>[1][], start: Attachment[] = []) => actions.reduce(attachReducer, start);

beforeEach(() => forgetUploads());

describe('limits and types', () => {
  it('accepts images, PDFs and text up to the 50 MB fallback cap', () => {
    expect(checkFile({ name: 'a.jpg', mime: 'image/jpeg', size: MAX_UPLOAD_BYTES })).toBeNull();
    expect(checkFile({ name: 'a.pdf', mime: 'application/pdf', size: 10 })).toBeNull();
    expect(checkFile({ name: 'notes.md', mime: null, size: 10 })).toBeNull();
    expect(checkFile({ name: 'log.txt', mime: 'text/plain; charset=utf-8', size: 10 })).toBeNull();
  });
  it('refuses a file over 50 MB (the fallback cap) before it uploads', () => {
    expect(MAX_UPLOAD_BYTES).toBe(50 * 1024 * 1024);
    expect(checkFile({ name: 'big.jpg', mime: 'image/jpeg', size: MAX_UPLOAD_BYTES + 1 })).toBe('Too big (50.0 MB). The limit is 50 MB.');
  });
  it('ANYFILE: accepts any type (zip, html, video, unknown); only size is checked', () => {
    for (const f of [
      { name: 'v.mp4', mime: 'video/mp4' },
      { name: 'x.zip', mime: 'application/zip' },
      { name: 'p.html', mime: null },
      { name: 'p.html', mime: 'text/html' },
      { name: 'a.js', mime: 'text/javascript' },
      { name: 'r.docx', mime: null },
      { name: 'blob', mime: null },
    ])
      expect([f.name, checkFile({ ...f, size: 10 })]).toEqual([f.name, null]);
    expect(mimeFor('site.ZIP', 'application/octet-stream')).toBe('application/zip');
    expect(mimeFor('r.docx', null)).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(mimeFor('blob', null)).toBe('application/octet-stream');
  });
  it('ANYFILE: the cap comes from /health uploads.max_bytes, else 50 MB', () => {
    const big = 30 * 1024 * 1024;
    const h = parseHealth({ status: 'ok', uploads: { max_bytes: big, kinds: ['image', 'archive'] } });
    expect(h.uploads).toEqual({ maxBytes: big, kinds: ['image', 'archive'] });
    expect(uploadLimit(h)).toBe(big);
    expect(uploadLimit(parseHealth({ status: 'ok' }))).toBe(MAX_UPLOAD_BYTES);
    expect(uploadLimit(parseHealth({ uploads: { max_bytes: 'x' } }))).toBe(MAX_UPLOAD_BYTES);
    expect(uploadLimit('error')).toBe(MAX_UPLOAD_BYTES);
    expect(uploadLimit(null)).toBe(MAX_UPLOAD_BYTES);
    expect(checkFile({ name: 'x.zip', mime: null, size: big }, big)).toBeNull();
    expect(checkFile({ name: 'x.zip', mime: null, size: big + 1 }, big)).toBe('Too big (30.0 MB). The limit is 30 MB.');
  });
  it('ANYFILE: the chip badge comes from the extension, then the MIME subtype', () => {
    const b = (name: string, mime: string) => attachmentBadge({ name, mime });
    expect(b('site.zip', 'application/zip')).toBe('ZIP');
    expect(b('index.html', 'text/html')).toBe('HTML');
    expect(b('data.csv', 'text/csv')).toBe('CSV');
    expect(b('r.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe('DOCX');
    expect(b('r.pdf', 'application/pdf')).toBe('PDF');
    expect(b('notes.txt', 'text/plain')).toBe('TXT');
    expect(b('cat.jpg', 'image/jpeg')).toBe('IMG');
    expect(b('report', 'application/pdf')).toBe('PDF');
    expect(b('notes', 'text/plain')).toBe('TXT');
    expect(b('page', 'text/markdown')).toBe('TXT');
    expect(b('doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe('FILE');
    expect(b('blob', 'application/octet-stream')).toBe('FILE');
    expect(b('v.20261128', 'application/octet-stream')).toBe('FILE'); // digits only: not an extension
  });
  it('refuses an empty file; unknown size is left to the bridge', () => {
    expect(checkFile({ name: 'a.txt', mime: 'text/plain', size: 0 })).toMatch(/empty/);
    expect(checkFile({ name: 'a.txt', mime: 'text/plain', size: null })).toBeNull();
  });
  it('infers a MIME type from the extension when the picker gives none or octet-stream', () => {
    expect(mimeFor('scan.PDF', null)).toBe('application/pdf');
    expect(mimeFor('photo.heic', 'application/octet-stream')).toBe('image/heic');
    expect(mimeFor('a.png', 'IMAGE/PNG')).toBe('image/png');
  });
});

describe('state machine: picked → uploading → ready/failed → removed', () => {
  it('walks the happy path with progress', () => {
    const l = run([
      { type: 'add', key: 'k', file: pic() },
      { type: 'start', key: 'k' },
      { type: 'progress', key: 'k', progress: 0.4 },
      { type: 'progress', key: 'k', progress: 0.2 }, // never goes backwards
    ]);
    expect(l[0]).toMatchObject({ status: 'uploading', progress: 0.4, kind: 'image', uploadId: null });
    const done = attachReducer(l, { type: 'ready', key: 'k', uploadId: 'upl_0123456789abcdef', size: 999 });
    expect(done[0]).toMatchObject({ status: 'ready', progress: 1, uploadId: 'upl_0123456789abcdef', size: 999 });
  });
  it('fails, then a retry goes back to uploading and clears the error', () => {
    const failed = run([
      { type: 'add', key: 'k', file: pic({ name: 'a.pdf', mime: 'application/pdf' }) },
      { type: 'start', key: 'k' },
      { type: 'failed', key: 'k', error: 'Upload failed (500).' },
    ]);
    expect(failed[0]).toMatchObject({ status: 'failed', error: 'Upload failed (500).', kind: 'file' });
    const retry = attachReducer(failed, { type: 'start', key: 'k' });
    expect(retry[0]).toMatchObject({ status: 'uploading', progress: 0, error: null });
  });
  it('never restarts a ready upload, and ignores late events for other states', () => {
    const ready = run([
      { type: 'add', key: 'k', file: pic() },
      { type: 'start', key: 'k' },
      { type: 'ready', key: 'k', uploadId: 'u1' },
    ]);
    expect(attachReducer(ready, { type: 'start', key: 'k' })).toEqual(ready);
    expect(attachReducer(ready, { type: 'failed', key: 'k', error: 'x' })).toEqual(ready);
    expect(attachReducer(ready, { type: 'progress', key: 'k', progress: 0.1 })).toEqual(ready);
  });
  it('removes one, or clears all', () => {
    const two = run([
      { type: 'add', key: 'a', file: pic() },
      { type: 'add', key: 'b', file: pic() },
    ]);
    expect(attachReducer(two, { type: 'remove', key: 'a' }).map((x) => x.key)).toEqual(['b']);
    expect(attachReducer(two, { type: 'clear' })).toEqual([]);
  });
  it(`caps a message at ${MAX_ATTACHMENTS} attachments and ignores a duplicate key`, () => {
    let l: Attachment[] = [];
    for (let i = 0; i < MAX_ATTACHMENTS + 3; i++) l = attachReducer(l, { type: 'add', key: `k${i}`, file: pic() });
    expect(l).toHaveLength(MAX_ATTACHMENTS);
    expect(attachReducer(l.slice(0, 1), { type: 'add', key: 'k0', file: pic() })).toHaveLength(1);
  });
});

describe('send includes ids only when every attachment is ready', () => {
  const base = run([
    { type: 'add', key: 'a', file: pic() },
    { type: 'add', key: 'b', file: pic({ name: 'b.pdf', mime: 'application/pdf' }) },
    { type: 'start', key: 'a' },
    { type: 'start', key: 'b' },
    { type: 'ready', key: 'a', uploadId: 'id_a' },
  ]);
  it('blocks while one is still uploading', () => {
    expect(sendable(base, 'hi')).toEqual({ ok: false, ids: [], reason: 'Uploading…' });
    expect(planSend(base, 'hi', undefined)).toEqual({ kind: 'blocked', reason: 'Uploading…' });
  });
  it('blocks while one failed (no silent drop)', () => {
    const l = attachReducer(base, { type: 'failed', key: 'b', error: 'x' });
    expect(planSend(l, 'hi', undefined)).toMatchObject({ kind: 'blocked', reason: expect.stringMatching(/failed/) });
  });
  it('sends all ids once ready, in order; text may be empty', () => {
    const l = attachReducer(base, { type: 'ready', key: 'b', uploadId: 'id_b' });
    expect(planSend(l, '  look  ', undefined)).toEqual({ kind: 'extras', text: 'look', extra: { attachments: ['id_a', 'id_b'] } });
    expect(planSend(l, '', undefined)).toEqual({ kind: 'extras', text: '', extra: { attachments: ['id_a', 'id_b'] } });
  });
  it('a removed failed attachment unblocks the send without its id', () => {
    const l = attachReducer(attachReducer(base, { type: 'failed', key: 'b', error: 'x' }), { type: 'remove', key: 'b' });
    expect(planSend(l, 'hi', undefined)).toEqual({ kind: 'extras', text: 'hi', extra: { attachments: ['id_a'] } });
  });
  it('no attachments and no narrowed tools → the plain path; nothing at all → blocked', () => {
    expect(planSend([], 'hi', undefined)).toEqual({ kind: 'plain' });
    expect(planSend([], '   ', undefined)).toEqual({ kind: 'blocked', reason: null });
  });
  it('narrowed toolsets alone → extras with only toolsets', () => {
    expect(planSend([], 'hi', ['web'])).toEqual({ kind: 'extras', text: 'hi', extra: { toolsets: ['web'] } });
  });
});

describe('uploadAttachment', () => {
  const client = { baseUrl: 'https://box.ts.net', authHeaders: () => ({ Authorization: 'Bearer dev', 'X-Hermes-App': 'caps' }) };
  const file = { uri: 'file:///c/a.jpg', name: 'a.jpg', mime: 'image/jpeg' };

  it('POSTs to the session uploads route with the device token and reports progress', async () => {
    const seen: Parameters<Uploader>[0][] = [];
    const uploader: Uploader = async (req) => {
      seen.push(req);
      req.onProgress(0.5);
      req.onProgress(1);
      return { status: 201, body: JSON.stringify({ upload_id: 'upl_0123456789abcdef', kind: 'image', size: 42, name: 'a.jpg' }) };
    };
    const progress: number[] = [];
    const r = await uploadAttachment(client, 'sess/1', file, (p) => progress.push(p), new AbortController().signal, uploader);
    expect(r).toEqual({ uploadId: 'upl_0123456789abcdef', kind: 'image', size: 42, name: 'a.jpg' });
    expect(seen[0].url).toBe('https://box.ts.net/sessions/sess%2F1/uploads');
    expect(seen[0].headers.Authorization).toBe('Bearer dev');
    expect(seen[0].file).toEqual(file);
    expect(progress).toEqual([0.5, 1]);
  });
  it('maps 413/415/404 to short errors without the file name', async () => {
    for (const [status, re] of [
      [413, /upload limit/],
      [415, /file type/],
      [404, /can’t take attachments/],
      [500, /500/],
    ] as const) {
      const p = uploadAttachment(client, 's', file, () => {}, new AbortController().signal, async () => ({ status, body: '' }));
      await expect(p).rejects.toThrow(re);
      await expect(p).rejects.not.toThrow(/a\.jpg/);
    }
  });
  it('rejects a 2xx without an upload_id', async () => {
    await expect(
      uploadAttachment(client, 's', file, () => {}, new AbortController().signal, async () => ({ status: 200, body: '{}' })),
    ).rejects.toMatchObject({ code: 'bad_response' });
  });
});

describe('signed URLs and delete', () => {
  it('accepts only a bridge-relative path or one on this bridge', () => {
    const b = 'https://box.ts.net';
    expect(resolveSignedUrl(b, { url: '/u/tok/a.jpg' })).toBe('https://box.ts.net/u/tok/a.jpg');
    expect(resolveSignedUrl(b, { url: 'https://box.ts.net/u/tok/a.jpg' })).toBe('https://box.ts.net/u/tok/a.jpg');
    expect(resolveSignedUrl(b, { url: 'https://evil.example/u/x' })).toBeNull();
    expect(resolveSignedUrl(b, { url: '//evil.example/u/x' })).toBeNull();
    expect(resolveSignedUrl(b, { url: '/u/../a' })).toBeNull();
    expect(resolveSignedUrl(b, {})).toBeNull();
  });
  it('caches a signed URL until shortly before url_expires_at', async () => {
    const request = jest.fn(async () => ({ upload_id: 'u', url: '/u/t1/a.jpg', url_expires_at: 1_000_000 + 300 }));
    const client = { baseUrl: 'https://b', request };
    const now = 1_000_000 * 1000;
    expect(await uploadUrl(client, 'u', now)).toBe('https://b/u/t1/a.jpg');
    await uploadUrl(client, 'u', now + 60_000);
    expect(request).toHaveBeenCalledTimes(1);
    await uploadUrl(client, 'u', now + 250_000); // within a minute of expiry → refetch
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledWith('/uploads/u');
  });
  it('parses url_expires_at as seconds, ms or ISO', () => {
    expect(expiresAtMs(1_700_000_000)).toBe(1_700_000_000_000);
    expect(expiresAtMs(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(expiresAtMs('2026-11-27T00:00:00Z')).toBe(Date.parse('2026-11-27T00:00:00Z'));
    expect(expiresAtMs('nope')).toBeNull();
  });
  it('rejects when the bridge gives no usable URL', async () => {
    await expect(uploadUrl({ baseUrl: 'https://b', request: async () => ({ url: 'https://x/y' }) }, 'u')).rejects.toBeInstanceOf(ApiError);
  });
  it('DELETEs /uploads/{id}', async () => {
    const request = jest.fn(async () => null);
    await deleteUpload({ request }, 'a b');
    expect(request).toHaveBeenCalledWith('/uploads/a%20b', { method: 'DELETE' });
  });
});

describe('what a bubble shows', () => {
  const id1 = 'upl_AAAAAAAAAAAAAAAA';
  const id2 = 'upl_BBBBBBBBBBBBBBBB';
  const note =
    `look at these\n\n` +
    `Attached: /var/lib/hm/uploads/default/alice/${id1}/cat.jpg (image/jpeg, 204800 B)\n` +
    `Attached: /var/lib/hm/uploads/default/alice/${id2}/report.pdf (application/pdf, 1048576 B)`;

  it('splits the bridge note off the text and maps the parent dir to the upload id', () => {
    const r = parseAttachmentNote(note);
    expect(r.text).toBe('look at these');
    expect(r.attachments).toEqual([
      { uploadId: id1, name: 'cat.jpg', mime: 'image/jpeg', sizeText: '200 KB', localUri: null },
      { uploadId: id2, name: 'report.pdf', mime: 'application/pdf', sizeText: '1.0 MB', localUri: null },
    ]);
  });
  it('a photo-only message has empty text', () => {
    expect(parseAttachmentNote(`Attached: /d/p/u/${id1}/cat.jpg (image/jpeg, 10 B)`).text).toBe('');
  });
  it('leaves a message alone when "Attached:" is not a trailing note', () => {
    const t = `Attached: /x/${id1}/a.jpg (image/jpeg, 10 B)\nwhat is this?`;
    expect(parseAttachmentNote(t)).toEqual({ text: t, attachments: [] });
    expect(parseAttachmentNote('plain')).toEqual({ text: 'plain', attachments: [] });
  });
  it('a short parent dir is not taken for an upload id', () => {
    expect(parseAttachmentNote('hi\nAttached: /tmp/x/a.jpg (image/jpeg, 10 B)').attachments[0].uploadId).toBeNull();
  });
  it('a local send shows its own files (local thumbnail) until history has the note', () => {
    const ready = run([
      { type: 'add', key: 'k', file: pic({ uri: 'file:///c/cat.jpg', name: 'cat.jpg', size: 2048 }) },
      { type: 'start', key: 'k' },
      { type: 'ready', key: 'k', uploadId: id1 },
    ]);
    rememberSent('local_1', ready);
    expect(bubbleAttachments({ id: 'local_1', content: 'look' })).toEqual({
      text: 'look',
      attachments: [{ uploadId: id1, name: 'cat.jpg', mime: 'image/jpeg', sizeText: '2 KB', localUri: 'file:///c/cat.jpg' }],
    });
    // After the refresh: the history row's note maps back to the same local file.
    const fromHistory = bubbleAttachments({ id: '17', content: `look\nAttached: /d/${id1}/cat.jpg (image/jpeg, 2048 B)` });
    expect(fromHistory.attachments[0]).toMatchObject({ uploadId: id1, localUri: 'file:///c/cat.jpg' });
    expect(bubbleAttachments({ id: 'other', content: 'x' })).toEqual({ text: 'x', attachments: [] });
  });
});


describe('U1', () => {
  it('pickedImage: a re-encoded gallery photo is typed and named by what the picker wrote', () => {
    expect(pickedImage({ uri: 'file:///c/ImagePicker/1.jpeg', fileName: 'IMG_1.heic', mimeType: 'image/heic', fileSize: 9e6 }, 'photo', 'photo-x')).toEqual({
      uri: 'file:///c/ImagePicker/1.jpeg', name: 'IMG_1.jpg', mime: 'image/jpeg', size: null, source: 'photo',
    });
    expect(pickedImage({ uri: 'file:///c/ImagePicker/2.png', fileName: 'S.png', mimeType: 'image/png', fileSize: 10 }, 'photo', 'p')).toMatchObject({ name: 'S.png', mime: 'image/png' });
    // WebP/GIF sources: the file keeps the source extension but the bytes are JPEG.
    expect(pickedImage({ uri: 'file:///c/ImagePicker/3.webp', fileName: 'w.webp', mimeType: 'image/webp' }, 'photo', 'p')).toMatchObject({ name: 'w.jpg', mime: 'image/jpeg' });
    expect(pickedImage({ uri: 'file:///c/ImagePicker/4.jpeg', fileName: null, mimeType: 'image/heif' }, 'camera', 'camera-1-0')).toMatchObject({ name: 'camera-1-0.jpg', mime: 'image/jpeg' });
    expect(pickedImage({ uri: 'file:///c/5.jpeg', fileName: 'IMG.HEIC', mimeType: null }, 'photo', 'p')).toMatchObject({ name: 'IMG.jpg', mime: 'image/jpeg' });
  });

  it('pickedImage at full quality (no re-encode) keeps the picker\'s type, name and size', () => {
    expect(pickedImage({ uri: 'file:///c/a.heic', fileName: 'a.heic', mimeType: 'image/heic', fileSize: 7 }, 'photo', 'p', 1)).toEqual({
      uri: 'file:///c/a.heic', name: 'a.heic', mime: 'image/heic', size: 7, source: 'photo',
    });
  });

  it('a refused upload shows the bridge\'s message; 413/415 are not retryable', () => {
    const body = JSON.stringify({ error: { code: 'unsupported_media_type', message: 'Not a supported file type: image/x-foo' } });
    expect(uploadErrorText(415, body)).toBe('Not a supported file type: image/x-foo');
    expect(uploadErrorText(415, 'nope')).toBe('The bridge doesn’t accept this file type.');
    expect(uploadErrorText(413, JSON.stringify({ error: { message: 'x'.repeat(400) } }))).toHaveLength(160);
    expect(uploadErrorText(500, JSON.stringify({ error: { code: 'internal', message: 'Traceback …' } }))).toBe('Upload failed (500).'); // other errors keep the short text
    expect(retryableUploadStatus(415)).toBe(false);
    expect(retryableUploadStatus(413)).toBe(false);
    expect(retryableUploadStatus(500)).toBe(true);
    expect(retryableUploadStatus(null)).toBe(true);
  });

  it('a non-retryable failure can\'t be restarted by the reducer', () => {
    let l = attachReducer([], { type: 'add', key: 'k', file: { uri: 'u', name: 'a.png', mime: 'image/png', size: 1, source: 'file' } });
    l = attachReducer(l, { type: 'start', key: 'k' });
    l = attachReducer(l, { type: 'failed', key: 'k', error: 'no', retryable: false });
    expect(attachReducer(l, { type: 'start', key: 'k' })[0].status).toBe('failed');
  });
});

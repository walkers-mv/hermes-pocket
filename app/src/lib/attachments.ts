/**
 * W2-A2 attachments: what the composer holds before a send, and how it gets to
 * the bridge.
 *
 * Lifecycle of one attachment (pure reducer below, no I/O):
 *   picked → uploading → ready | failed
 *   failed → uploading (retry)
 *   any → removed (dropped from the list; a ready upload is also DELETEd)
 * A send carries upload ids only when every attachment is ready (sendable()).
 *
 * Bridge contract (W2-B):
 *   POST   /sessions/{id}/uploads   multipart field "file" → {upload_id, kind, size, name}
 *   GET    /uploads/{id}            → {upload_id, kind, size, name, mime, url, url_expires_at};
 *                                     url is bridge-relative /u/<token>/<name> (thumbnails)
 *   DELETE /uploads/{id}
 *   POST   /sessions/{id}/messages  {message, attachments: [upload_id]}
 * The bridge appends one "Attached: <abs path> (<mime>, <size> B)" line per file,
 * stored at …/<upload_id>/<name> (upload_id URL-safe, ≥ 16 chars), so history
 * shows it; parseAttachmentNote() turns those lines back into chips.
 *
 * Never logs file names, paths or content.
 */
import type { BridgeClient } from './api';
import { ApiError } from './api';
import type { Health } from './protocol';

/**
 * ANYFILE: the per-file cap when /health has no `uploads.max_bytes` (the bridge's
 * default; the 50 MB bridge deploys before any app relying on it). A bridge that
 * reports its own wins; see uploadLimit(). Enforced here so a too-big file never starts.
 */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** ANYFILE: the bridge's cap from /health → uploads.max_bytes, else MAX_UPLOAD_BYTES (50 MB). */
export function uploadLimit(health: Health | 'error' | null | undefined): number {
  const max = health && health !== 'error' ? health.uploads?.maxBytes : null;
  return typeof max === 'number' && max > 0 ? max : MAX_UPLOAD_BYTES;
}

/** "50 MB" for a whole number of MB, else humanSize(). */
export function limitText(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? `${mb} MB` : humanSize(bytes);
}
/** Per message: keeps the composer row and the turn's note sane. */
export const MAX_ATTACHMENTS = 10;

const EXT_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  bmp: 'image/bmp',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  log: 'text/plain',
  json: 'application/json',
  html: 'text/html',
  htm: 'text/html',
  xml: 'text/xml',
  css: 'text/css',
  js: 'text/javascript',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  epub: 'application/epub+zip',
  apk: 'application/vnd.android.package-archive',
  jar: 'application/java-archive',
};

/** The picker's MIME type, or one inferred from the extension; lowercased, no parameters. */
export function mimeFor(name: string, given?: string | null): string {
  const g = (given ?? '').split(';')[0].trim().toLowerCase();
  if (g && g !== 'application/octet-stream') return g;
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return (ext && EXT_MIME[ext]) || g || 'application/octet-stream';
}

/**
 * U1: a photo from expo-image-picker. With quality < 1 it re-encodes: PNG stays PNG,
 * everything else (HEIC, WebP, GIF, BMP, JPEG) becomes JPEG bytes (expo-image-picker
 * CompressionImageExporter: format from the output extension, png → PNG, else JPEG).
 * But the asset still reports the SOURCE's mimeType and fileName (IMG_1.heic, image/heic),
 * and fileSize is the source's. So for a re-encoded photo the type comes from what was
 * written, the name gets the matching extension, and the size is left to the bridge.
 */
export const PICKER_QUALITY = 0.8;
export function pickedImage(
  a: { uri: string; fileName?: string | null; mimeType?: string | null; fileSize?: number | null },
  source: 'photo' | 'camera',
  fallbackStem: string,
  quality: number = PICKER_QUALITY,
): PickedFile {
  const size = typeof a.fileSize === 'number' ? a.fileSize : null;
  const declared = a.mimeType ? mimeFor('', a.mimeType) : null;
  if (quality >= 1) {
    const ext = (declared ?? 'image/jpeg').split('/')[1] ?? 'jpg';
    return { uri: a.uri, name: a.fileName || `${fallbackStem}.${ext}`, mime: declared, size, source };
  }
  const png = declared === 'image/png' || /\.png$/i.test(a.uri.split('?')[0]);
  const ext = png ? '.png' : '.jpg';
  const stem = (a.fileName || fallbackStem).replace(/\.[A-Za-z0-9]{1,10}$/, '') || fallbackStem;
  return { uri: a.uri, name: `${stem}${ext}`, mime: png ? 'image/png' : 'image/jpeg', size: null, source };
}

export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** A file from a picker, before it's in the list. `size` is null when the picker didn't say. */
export type PickedFile = { uri: string; name: string; mime: string | null; size: number | null; source: 'photo' | 'camera' | 'file' };

/**
 * Why a picked file was refused, or null if it can be uploaded. ANYFILE: any type
 * goes up (the bridge sniffs and stores it as image|pdf|archive|text|file); only
 * size is checked here. `maxBytes` = uploadLimit(health).
 */
export function checkFile(f: { name: string; mime: string | null; size: number | null }, maxBytes: number = MAX_UPLOAD_BYTES): string | null {
  if (f.size !== null && f.size > maxBytes) return `Too big (${humanSize(f.size)}). The limit is ${limitText(maxBytes)}.`;
  if (f.size === 0) return 'That file is empty.';
  return null;
}

/**
 * ANYFILE: the chip badge for a file without a thumbnail: its extension (ZIP, HTML,
 * CSV, DOCX, PDF, TXT, …), else the MIME subtype (application/pdf → PDF), else FILE.
 * IMG only for an image (shown when its thumbnail is missing).
 */
export function attachmentBadge(a: { name: string; mime: string }): string {
  const mime = a.mime.split(';')[0].trim().toLowerCase();
  if (mime.startsWith('image/')) return 'IMG';
  const ext = /\.([A-Za-z0-9]{1,5})$/.exec(a.name)?.[1];
  if (ext && /[A-Za-z]/.test(ext)) return ext.toUpperCase();
  if (mime === 'text/plain') return 'TXT';
  const sub = mime.split('/')[1] ?? '';
  if (/^[a-z0-9]{1,5}$/.test(sub)) return sub.toUpperCase();
  if (mime.startsWith('text/')) return 'TXT';
  return 'FILE';
}

export type AttachmentStatus = 'picked' | 'uploading' | 'ready' | 'failed';

export type Attachment = {
  /** Local key (stable across retries). */
  key: string;
  uri: string;
  name: string;
  mime: string;
  size: number | null;
  kind: 'image' | 'file';
  status: AttachmentStatus;
  /** 0..1 while uploading (null if the platform gives no progress). */
  progress: number | null;
  uploadId: string | null;
  error: string | null;
  /** U1: false when a retry can't help (415 wrong type, 413 too big): the chip offers only Remove. */
  retryable: boolean;
};

export type AttachAction =
  | { type: 'add'; key: string; file: PickedFile }
  | { type: 'start'; key: string }
  | { type: 'progress'; key: string; progress: number }
  | { type: 'ready'; key: string; uploadId: string; size?: number | null }
  | { type: 'failed'; key: string; error: string; retryable?: boolean }
  | { type: 'remove'; key: string }
  | { type: 'clear' };

export function attachReducer(list: Attachment[], a: AttachAction): Attachment[] {
  const patch = (key: string, fn: (x: Attachment) => Attachment | null) =>
    list.map((x) => (x.key === key ? (fn(x) ?? x) : x));
  switch (a.type) {
    case 'add': {
      if (list.some((x) => x.key === a.key) || list.length >= MAX_ATTACHMENTS) return list;
      const mime = mimeFor(a.file.name, a.file.mime);
      return [
        ...list,
        {
          key: a.key,
          uri: a.file.uri,
          name: a.file.name,
          mime,
          size: a.file.size,
          kind: mime.startsWith('image/') ? 'image' : 'file',
          status: 'picked',
          progress: null,
          uploadId: null,
          error: null,
          retryable: true,
        },
      ];
    }
    case 'start':
      // From picked (first try) or a retryable failure only; never restarts a ready upload or a 415.
      return patch(a.key, (x) =>
        x.status === 'picked' || (x.status === 'failed' && x.retryable)
          ? { ...x, status: 'uploading', progress: 0, error: null, retryable: true }
          : null,
      );
    case 'progress':
      return patch(a.key, (x) =>
        x.status === 'uploading' ? { ...x, progress: Math.max(x.progress ?? 0, Math.min(1, Math.max(0, a.progress))) } : null,
      );
    case 'ready':
      return patch(a.key, (x) =>
        x.status === 'uploading'
          ? { ...x, status: 'ready', progress: 1, uploadId: a.uploadId, size: a.size ?? x.size, error: null }
          : null,
      );
    case 'failed':
      return patch(a.key, (x) =>
        x.status === 'uploading' ? { ...x, status: 'failed', progress: null, error: a.error, retryable: a.retryable ?? true } : null,
      );
    case 'remove':
      return list.filter((x) => x.key !== a.key);
    case 'clear':
      return [];
  }
}

/**
 * Whether the composer may send now, and the ids to send. Ids go out only when
 * every attachment is ready: a send never silently drops a file that is still
 * uploading or failed.
 */
export function sendable(list: Attachment[], text: string): { ok: boolean; ids: string[]; reason: string | null } {
  const ids = list.filter((x) => x.status === 'ready' && x.uploadId).map((x) => x.uploadId as string);
  if (list.some((x) => x.status === 'picked' || x.status === 'uploading')) return { ok: false, ids: [], reason: 'Uploading…' };
  if (list.some((x) => x.status === 'failed')) return { ok: false, ids: [], reason: 'Retry or remove the failed attachment.' };
  if (!text.trim() && ids.length === 0) return { ok: false, ids: [], reason: null };
  return { ok: true, ids, reason: null };
}

// ------------------------------------------------------------------ bridge I/O

export type UploadResult = { uploadId: string; kind: string | null; size: number | null; name: string | null };

export function parseUploadResult(raw: unknown): UploadResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.upload_id !== 'string' || !o.upload_id) return null;
  return {
    uploadId: o.upload_id,
    kind: typeof o.kind === 'string' ? o.kind : null,
    size: typeof o.size === 'number' ? o.size : null,
    name: typeof o.name === 'string' ? o.name : null,
  };
}

/** Upload transport (XHR on device: fetch has no upload progress). Injectable for tests. */
export type Uploader = (req: {
  url: string;
  headers: Record<string, string>;
  file: { uri: string; name: string; mime: string };
  onProgress: (fraction: number) => void;
  signal: AbortSignal;
}) => Promise<{ status: number; body: string }>;

export const xhrUploader: Uploader = ({ url, headers, file, onProgress, signal }) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => resolve({ status: xhr.status, body: xhr.responseText ?? '' });
    xhr.onerror = () => reject(new ApiError('Network request failed', null, 'network'));
    xhr.onabort = () => reject(new ApiError('Upload cancelled', null, 'network'));
    xhr.ontimeout = () => reject(new ApiError('Upload timed out', null, 'network'));
    xhr.timeout = 5 * 60_000;
    if (signal.aborted) {
      reject(new ApiError('Upload cancelled', null, 'network'));
      return;
    }
    signal.addEventListener('abort', () => xhr.abort(), { once: true });
    const form = new FormData();
    // React Native's FormData streams a local file from {uri, name, type}.
    form.append('file', { uri: file.uri, name: file.name, type: file.mime } as unknown as Blob);
    xhr.send(form);
  });

/** U1: a retry can't fix these (the same bytes get the same answer). */
export function retryableUploadStatus(status: number | null): boolean {
  return status !== 413 && status !== 415;
}

/**
 * Short, user-facing upload error (never the file name). U1: for a refused file (413/415)
 * the bridge's own error.message is shown ("Not a supported file type: …"), since it says why.
 */
export function uploadErrorText(status: number, body: string): string {
  let code: string | null = null;
  let message: string | null = null;
  try {
    const b = JSON.parse(body) as { error?: { code?: unknown; message?: unknown } };
    code = typeof b?.error?.code === 'string' ? b.error.code : null;
    const m = typeof b?.error?.message === 'string' ? b.error.message.replace(/\s+/g, ' ').trim() : '';
    message = m ? (m.length > 160 ? `${m.slice(0, 159)}…` : m) : null;
  } catch {
    // non-JSON body
  }
  const refused = status === 413 || status === 415 || code === 'too_large' || code === 'unsupported_type' || code === 'unsupported_media_type';
  if (refused && message) return message;
  if (status === 413 || code === 'too_large') return 'Too big for the bridge’s upload limit.';
  if (status === 415 || code === 'unsupported_type' || code === 'unsupported_media_type') return 'The bridge doesn’t accept this file type.';
  if (status === 401 || status === 403) return 'This device is not paired.';
  if (status === 404 || status === 405) return 'This bridge can’t take attachments yet.';
  return `Upload failed (${status}).`;
}

export async function uploadAttachment(
  client: Pick<BridgeClient, 'baseUrl' | 'authHeaders'>,
  sessionId: string,
  file: { uri: string; name: string; mime: string },
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
  uploader: Uploader = xhrUploader,
): Promise<UploadResult> {
  const res = await uploader({
    url: `${client.baseUrl}/sessions/${encodeURIComponent(sessionId)}/uploads`,
    headers: client.authHeaders(),
    file,
    onProgress,
    signal,
  });
  if (res.status < 200 || res.status >= 300) throw new ApiError(uploadErrorText(res.status, res.body), res.status, 'http');
  let parsed: UploadResult | null = null;
  try {
    parsed = parseUploadResult(JSON.parse(res.body));
  } catch {
    parsed = null;
  }
  if (!parsed) throw new ApiError('Bridge did not return an upload id', res.status, 'bad_response');
  return parsed;
}

/** Best-effort: a removed attachment shouldn't linger on the box. */
export async function deleteUpload(client: Pick<BridgeClient, 'request'>, uploadId: string): Promise<void> {
  await client.request(`/uploads/${encodeURIComponent(uploadId)}`, { method: 'DELETE' });
}

/** Signed URL for a thumbnail; only a bridge-relative path (or one on this bridge) is accepted. */
export function resolveSignedUrl(baseUrl: string, raw: unknown): string | null {
  const url = raw && typeof raw === 'object' ? (raw as { url?: unknown }).url : null;
  if (typeof url !== 'string' || !url || url.includes('..') || /\s/.test(url)) return null;
  if (url.startsWith('/') && !url.startsWith('//')) return `${baseUrl}${url}`;
  if (url.startsWith(`${baseUrl}/`)) return url;
  return null;
}

/** url_expires_at as epoch seconds, epoch ms or an ISO string → epoch ms. */
export function expiresAtMs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

const urlCache = new Map<string, { url: string; at: number }>();
/** Signed URLs are short-lived; refetch after this. */
const URL_TTL_MS = 4 * 60_000;

export async function uploadUrl(client: Pick<BridgeClient, 'baseUrl' | 'request'>, uploadId: string, now = Date.now()): Promise<string> {
  const hit = urlCache.get(uploadId);
  if (hit && now - hit.at < URL_TTL_MS) return hit.url;
  const raw = await client.request(`/uploads/${encodeURIComponent(uploadId)}`);
  const url = resolveSignedUrl(client.baseUrl, raw);
  if (!url) throw new ApiError('Bridge did not return an upload link', null, 'bad_response');
  // Refetch a minute before the bridge's expiry, or after URL_TTL_MS if it gave none.
  const exp = expiresAtMs((raw as { url_expires_at?: unknown }).url_expires_at);
  const ttl = exp !== null ? Math.max(0, Math.min(URL_TTL_MS, exp - now - 60_000)) : URL_TTL_MS;
  urlCache.set(uploadId, { url, at: now - (URL_TTL_MS - ttl) });
  return url;
}

// ------------------------------------------------------- what a bubble shows

/**
 * The bridge client for bubble thumbnails. The composer publishes it, so the
 * message bubble needn't import AppContext (keeps MessageBubble light).
 */
type ThumbClient = Pick<BridgeClient, 'baseUrl' | 'request'>;
let thumbClient: ThumbClient | null = null;
const thumbListeners = new Set<() => void>();
export function setThumbClient(c: ThumbClient | null): void {
  if (thumbClient === c) return;
  thumbClient = c;
  for (const l of thumbListeners) l();
}
export function getThumbClient(): ThumbClient | null {
  return thumbClient;
}
export function subscribeThumbClient(l: () => void): () => void {
  thumbListeners.add(l);
  return () => thumbListeners.delete(l);
}

/** One attachment as a sent message shows it. */
export type SentAttachment = { uploadId: string | null; name: string; mime: string; sizeText: string | null; localUri: string | null };

/**
 * Attachments of messages sent from this device, by upload id, so a bubble can
 * show the local thumbnail at once and map history notes back to an id.
 * In memory only (no file names on disk).
 */
const known = new Map<string, { name: string; mime: string; localUri: string }>();

export function rememberUploads(list: Attachment[]): void {
  for (const a of list) if (a.uploadId) known.set(a.uploadId, { name: a.name, mime: a.mime, localUri: a.uri });
}

/** Attachments of a message still shown under its local id (before history replaces it). */
const sentByLocalId = new Map<string, SentAttachment[]>();

/** After a sendWith(): the bubble for `localId` shows these until history has the note. */
export function rememberSent(localId: string, list: Attachment[]): void {
  rememberUploads(list);
  sentByLocalId.set(
    localId,
    list
      .filter((a) => a.status === 'ready' && a.uploadId)
      .map((a) => ({ uploadId: a.uploadId, name: a.name, mime: a.mime, sizeText: a.size !== null ? humanSize(a.size) : null, localUri: a.uri })),
  );
}

/** What a user bubble shows: its text without the bridge's note, and its attachments. */
export function bubbleAttachments(item: { id: string; content: string }): { text: string; attachments: SentAttachment[] } {
  const parsed = parseAttachmentNote(item.content);
  if (parsed.attachments.length) return parsed;
  const local = sentByLocalId.get(item.id);
  return local?.length ? { text: item.content, attachments: local } : parsed;
}

/** For tests. */
export function forgetUploads(): void {
  known.clear();
  urlCache.clear();
  sentByLocalId.clear();
}

/** "12345 B" (W2-B) → "12 KB"; anything else as given. */
function noteSize(raw: string): string {
  const m = /^(\d+)\s*B$/.exec(raw.trim());
  return m ? humanSize(Number(m[1])) : raw.trim();
}

const NOTE_LINE = /^Attached: (.+) \(([^,()]+), ([^()]+)\)\s*$/;

/**
 * Split a user message into its text and the bridge's "Attached: …" note lines
 * (W2-B). The note is always appended after the user's text, so only trailing
 * lines are taken; a user who typed "Attached: x (y, z)" mid-message keeps it.
 */
export function parseAttachmentNote(content: string): { text: string; attachments: SentAttachment[] } {
  const lines = content.split('\n');
  const found: SentAttachment[] = [];
  let end = lines.length;
  while (end > 0) {
    const line = lines[end - 1];
    if (!line.trim() && found.length > 0) {
      end--;
      continue;
    }
    const m = NOTE_LINE.exec(line);
    if (!m) break;
    const path = m[1].trim();
    const segs = path.split('/').filter(Boolean);
    const name = segs[segs.length - 1] ?? path;
    const parent = segs.length >= 2 ? segs[segs.length - 2] : null;
    // A known id anywhere in the path wins; else the parent dir (…/<upload_id>/<name>).
    let uploadId: string | null = null;
    for (const id of known.keys()) if (segs.includes(id)) uploadId = id;
    if (!uploadId && parent && /^[A-Za-z0-9_-]{16,}$/.test(parent)) uploadId = parent;
    const local = uploadId ? known.get(uploadId) : undefined;
    found.unshift({ uploadId, name: local?.name ?? name, mime: m[2].trim().toLowerCase(), sizeText: noteSize(m[3]), localUri: local?.localUri ?? null });
    end--;
  }
  if (!found.length) return { text: content, attachments: [] };
  return { text: lines.slice(0, end).join('\n').replace(/\s+$/, ''), attachments: found };
}

// ------------------------------------------------------------ the send button

/**
 * What the composer's send does (pure):
 * - 'plain': no attachments and no narrowed toolsets → the screen's normal submit
 *   (slash commands, outbox) exactly as before W2.
 * - 'extras': POST with `attachments` (ready upload ids) and/or `toolsets`; each
 *   field only when non-empty.
 * - 'blocked': something is still uploading or failed, or there's nothing to send.
 */
export type SendPlan =
  | { kind: 'plain' }
  | { kind: 'extras'; text: string; extra: { attachments?: string[]; toolsets?: string[] } }
  | { kind: 'blocked'; reason: string | null };

export function planSend(list: Attachment[], text: string, toolsets: string[] | undefined): SendPlan {
  const s = sendable(list, text);
  if (!s.ok) return { kind: 'blocked', reason: s.reason };
  if (!s.ids.length && !toolsets?.length) return { kind: 'plain' };
  const extra: { attachments?: string[]; toolsets?: string[] } = {};
  if (s.ids.length) extra.attachments = s.ids;
  if (toolsets?.length) extra.toolsets = toolsets;
  return { kind: 'extras', text: text.trim(), extra };
}

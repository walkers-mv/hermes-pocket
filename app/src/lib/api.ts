/**
 * Bridge client. All wire shapes go through ./protocol.
 * Never logs message text or tokens.
 */
import Constants from 'expo-constants';
import { fetch as expoFetch } from 'expo/fetch';
import { appCapsHeader } from './cards';
import {
  parseBranch,
  parseCompressResult,
  parseHealth,
  parseModelChoice,
  parseModelList,
  parseRewind,
  parseSkillList,
  parseUsage,
  parseMessageList,
  parsePairResponse,
  parseSession,
  parseSessionList,
  parseStreamEvent,
  parseReactResult,
  parseReactions,
  parseReplies,
  type ChatEvent,
  type ReactionKind,
  type ReactionMap,
  type ReactResult,
  type ReplyMap,
  type ReplyTo,
  type CompressResult,
  type Health,
  type ModelList,
  type Skill,
  type Usage,
  type Message,
  type PairResponse,
  type Session,
} from './protocol';
import { SSEParser } from './sse';
import { bodyBeforeDeadline } from './bodyDeadline';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code:
      | 'unauthorized'
      | 'not_found'
      | 'http'
      | 'network'
      | 'bad_response'
      /** The reply stream dropped mid-way (read error, or it ended with no terminal event). */
      | 'interrupted'
      /** This bridge has no resume route (plain 404/405/501 on GET /sessions/{id}/runs/{run_id}/events). */
      | 'resume_unsupported'
      /** The run already ended or was pruned (404 run_not_available, 409, 410, 204). Refetch history. */
      | 'resume_gone' = 'http',
    /** From the bridge's error body `{error: {code, ...}}`, when it sent one. */
    readonly info: ErrorInfo = {},
  ) {
    super(message);
  }
  /** The bridge's `error.code` (e.g. `stream_active`, `session_rotated`, `command_unavailable`), or null. */
  get serverCode(): string | null {
    return this.info.code ?? null;
  }
  get isAuth() {
    return this.code === 'unauthorized';
  }
}

/** The parts of a bridge error body the app acts on. Never message text, except `messageText` (the user's own retry text). */
export type ErrorInfo = {
  code?: string;
  /** 409 session_rotated: the session to continue in. */
  sessionId?: string;
  /** /retry failed after the rewind: the old turn is gone, put this back in the composer. */
  rewound?: boolean;
  messageText?: string;
};

type FetchLike = typeof expoFetch;

/** Optional parts of a send: upload ids (W2-A2) and a narrowed toolset list (S4). */
export type SendExtras = {
  attachments?: string[];
  toolsets?: string[];
  /**
   * SEND (P1-A): the app's id for this user message, the same on every attempt
   * (body field `turn_id`). The bridge never starts a second run for it.
   */
  turnId?: string;
  /** RX: bind this turn to an earlier message (body field `reply_to`). */
  replyTo?: ReplyTo;
};

/** /compress runs a summarisation call; the bridge allows 600 s upstream. */
const COMPRESS_TIMEOUT_MS = 610_000;

/** Tells the bridge this build renders cards (and how), so it can shape them per request. */
export const APP_CAPS = appCapsHeader(Constants.expoConfig?.version ?? '0.0.0');

const REQUEST_TIMEOUT_MS = 15_000;

/** The bridge writes `: keepalive` after this long with nothing else to send (bridge routes/chat.py KEEPALIVE_S). */
export const BRIDGE_KEEPALIVE_MS = 10_000;
/**
 * A reply stream that delivers no bytes at all (not even a keepalive) for this
 * long is a dead, half-open socket: readStream gives up on it as 'interrupted'.
 */
export const STREAM_IDLE_MS = 3 * BRIDGE_KEEPALIVE_MS;

export function normalizeBaseUrl(input: string): string {
  let url = input.trim();
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  return url.replace(/\/+$/, '');
}

/**
 * http:// is only usable in development builds: release builds ship no cleartext
 * permission (no usesCleartextTraffic, no network security config), so Android
 * refuses every http:// request (APP-12).
 */
export const HTTP_ONLY_IN_DEV =
  'This build needs an https:// address (for example from `tailscale serve`). http:// only works in development builds.';

/**
 * Validate a bridge address typed by the user. Accepts https (a bare host gets
 * https://, as on the pair screen), and http only when `allowHttp` (development
 * builds, see HTTP_ONLY_IN_DEV). Strips trailing slashes, and rejects anything
 * with whitespace, credentials, a query or a fragment.
 */
export function validateBridgeUrl(
  input: string,
  { allowHttp = typeof __DEV__ !== 'undefined' && __DEV__ }: { allowHttp?: boolean } = {},
): { ok: true; url: string } | { ok: false; error: string } {
  const raw = input.trim();
  if (!raw) return { ok: false, error: 'Enter the bridge address.' };
  if (/\s/.test(raw)) return { ok: false, error: 'The address can’t contain spaces.' };
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw)?.[1]?.toLowerCase();
  if (scheme && scheme !== 'http' && scheme !== 'https') {
    return { ok: false, error: allowHttp ? 'Use an https:// or http:// address.' : 'Use an https:// address.' };
  }
  if (scheme === 'http' && !allowHttp) return { ok: false, error: HTTP_ONLY_IN_DEV };
  const url = normalizeBaseUrl(raw);
  const m = /^(https?):\/\/([^/?#@]+)(\/[^?#]*)?$/i.exec(url);
  if (!m) return { ok: false, error: 'That doesn’t look like a bridge address (no query, # or user@ parts).' };
  const hostPort = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(:(\d{1,5}))?$/i.exec(m[2]);
  if (!hostPort || hostPort[1].startsWith('.') || hostPort[1].endsWith('.') || hostPort[1].includes('..')) {
    return { ok: false, error: 'That host name isn’t valid.' };
  }
  if (hostPort[3] !== undefined && (Number(hostPort[3]) < 1 || Number(hostPort[3]) > 65535)) {
    return { ok: false, error: 'The port must be between 1 and 65535.' };
  }
  return { ok: true, url: `${m[1].toLowerCase()}://${m[2]}${m[3] ?? ''}` };
}

export class BridgeClient {
  constructor(
    readonly baseUrl: string,
    private readonly token: string | null,
    private readonly fetchImpl: FetchLike = expoFetch,
  ) {}

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { Accept: 'application/json', 'X-Hermes-App': APP_CAPS, ...extra };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  /** Headers for a non-JSON request (W2-A2 multipart uploads): device token + app caps. */
  authHeaders(): Record<string, string> {
    return this.headers();
  }

  /** Raw JSON request with the device token; feature modules (lib/chatlist.ts) parse the result. */
  async request(
    path: string,
    init: { method?: string; body?: unknown; timeoutMs?: number; headers?: Record<string, string> } = {},
  ): Promise<unknown> {
    const ctrl = new AbortController();
    // P2-3: the deadline runs until the body is read, not just the headers.
    const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? REQUEST_TIMEOUT_MS);
    let text: string;
    let status: number;
    try {
      let raw: Response;
      try {
        raw = (await this.fetchImpl(`${this.baseUrl}${path}`, {
          method: init.method ?? 'GET',
          headers: this.headers({ ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...init.headers }),
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
          signal: ctrl.signal,
        })) as unknown as Response;
      } catch {
        throw new ApiError(ctrl.signal.aborted ? 'Request timed out' : 'Network request failed', null, 'network');
      }
      const res = bodyBeforeDeadline(raw, ctrl.signal, () => new ApiError('Request timed out', null, 'network'));
      status = res.status;
      // A stalled error body ends at the deadline too; the status is still reported.
      await throwForStatus(res);
      if (res.status === 204) return null;
      text = await res.text();
    } finally {
      clearTimeout(timer);
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new ApiError('Bridge returned invalid JSON', status, 'bad_response');
    }
  }

  async health(): Promise<Health> {
    return parseHealth(await this.request('/health', { timeoutMs: 5_000 }));
  }

  async pair(code: string, deviceName: string): Promise<PairResponse> {
    const out = parsePairResponse(await this.request('/pair', { method: 'POST', body: { code: code.trim(), device_name: deviceName } }));
    if (!out) throw new ApiError('Bridge did not return a device token', null, 'bad_response');
    return out;
  }

  /**
   * APP-06: DELETE /devices/me revokes this device's token on the bridge (unpair).
   * Best-effort: 'revoked' on 2xx or when the bridge already rejects the token
   * (401/403); 'unsupported' when an older bridge has no such route (404/405);
   * 'failed' for anything else (unreachable, 5xx). Never throws.
   */
  async revokeSelf(): Promise<'revoked' | 'unsupported' | 'failed'> {
    try {
      await this.request('/devices/me', { method: 'DELETE', timeoutMs: 5_000 });
      return 'revoked';
    } catch (e) {
      if (e instanceof ApiError && e.isAuth) return 'revoked';
      if (e instanceof ApiError && (e.status === 404 || e.status === 405)) return 'unsupported';
      return 'failed';
    }
  }

  async listSessions(limit = 50, offset = 0): Promise<{ sessions: Session[]; hasMore: boolean }> {
    return parseSessionList(await this.request(`/sessions?limit=${limit}&offset=${offset}`));
  }

  async createSession(title?: string): Promise<Session> {
    const s = parseSession(await this.request('/sessions', { method: 'POST', body: title ? { title } : {} }));
    if (!s) throw new ApiError('Bridge did not return a session', null, 'bad_response');
    return s;
  }

  async renameSession(id: string, title: string): Promise<void> {
    await this.request(`/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: { title } });
  }

  async deleteSession(id: string): Promise<void> {
    await this.request(`/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async messages(id: string): Promise<Message[]> {
    return parseMessageList(await this.request(`/sessions/${encodeURIComponent(id)}/messages`));
  }

  /** Signed, short-lived URL for the full-screen artifact viewer. */
  async artifactUrl(id: string): Promise<string> {
    const raw = (await this.request(`/artifacts/${encodeURIComponent(id)}`)) as { url?: unknown } | null;
    const url = raw && typeof raw.url === 'string' && /^\/a\/[A-Za-z0-9_.-]+\/$/.test(raw.url) ? raw.url : null;
    if (!url) throw new ApiError('Bridge did not return an artifact link', null, 'bad_response');
    return `${this.baseUrl}${url}`;
  }

  /** One Inbox item, GET /notifications/{event_id}. Raw: callers parse with push.parseNotificationItem. */
  async notification(eventId: string): Promise<unknown> {
    return this.request(`/notifications/${encodeURIComponent(eventId)}`);
  }

  /** RX: set (or, posting the same kind again, clear) a reaction. `up`/`down` start no turn. */
  async react(id: string, messageId: number, reaction: ReactionKind): Promise<ReactResult> {
    const raw = await this.request(`/sessions/${encodeURIComponent(id)}/reactions`, {
      method: 'POST',
      body: { message_id: messageId, reaction },
    });
    const out = parseReactResult(raw);
    if (!out) throw new Error('Unexpected reaction response from the bridge');
    return out;
  }

  /** RX: this chat's current reactions by Hermes message id. */
  async reactions(id: string): Promise<ReactionMap> {
    return parseReactions(await this.request(`/sessions/${encodeURIComponent(id)}/reactions`));
  }

  /** RX: which sent user messages replied to which earlier message. */
  async replies(id: string): Promise<ReplyMap> {
    return parseReplies(await this.request(`/sessions/${encodeURIComponent(id)}/replies`));
  }

  /**
   * STEER: add `text` to the turn that is running now (Hermes reads it at its next
   * step). 409 `no_active_run` / `run_not_started`: nothing to steer, so the caller
   * queues it as a normal message instead. `no_active_run` also tells the caller that
   * any stream it still reads for that run is dead (useChat kicks it).
   */
  async steer(id: string, text: string): Promise<void> {
    await this.request(`/sessions/${encodeURIComponent(id)}/steer`, { method: 'POST', body: { text }, timeoutMs: 10_000 });
  }

  async cancel(id: string): Promise<void> {
    await this.request(`/sessions/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {}, timeoutMs: 5_000 });
  }

  /**
   * Send a user message and stream the reply. Resolves when the stream ends.
   * Abort `signal` to stop reading (the caller also calls cancel()).
   */
  async sendMessage(
    id: string,
    text: string,
    onEvent: (e: ChatEvent) => void,
    signal: AbortSignal,
    extra: SendExtras = {},
  ): Promise<void> {
    const body: Record<string, unknown> = { message: text };
    // W2-A2 / S4: sent only when present, so a plain send's body is unchanged.
    if (extra.attachments?.length) body.attachments = extra.attachments;
    if (extra.toolsets?.length) body.toolsets = extra.toolsets;
    if (extra.turnId) body.turn_id = extra.turnId;
    if (extra.replyTo) body.reply_to = { message_id: extra.replyTo.messageId, snippet: extra.replyTo.snippet };
    await this.postStream(`/sessions/${encodeURIComponent(id)}/messages`, body, onEvent, signal);
  }

  /**
   * /retry (S2): the bridge rewinds the last exchange and re-sends that user
   * message as a new turn, streamed exactly like sendMessage.
   */
  async retryTurn(id: string, onEvent: (e: ChatEvent) => void, signal: AbortSignal, model?: string | null): Promise<void> {
    // W2-B: optional per-retry model override ("Regenerate with…").
    await this.postStream(`/sessions/${encodeURIComponent(id)}/retry`, model ? { model } : {}, onEvent, signal);
  }

  /** W2-B edit & resend: rewind to user message `messageId`, then a new turn with `text` (streams; 409 while a run is active). */
  async editTurn(id: string, messageId: number, text: string, onEvent: (e: ChatEvent) => void, signal: AbortSignal): Promise<void> {
    await this.postStream(`/sessions/${encodeURIComponent(id)}/edit`, { message_id: messageId, text }, onEvent, signal);
  }

  /**
   * W2-B remember / save-skill: the bridge sends a visible instruction turn
   * ("Please save this to memory: …") that the agent carries out with its own tools.
   */
  async instructionTurn(
    id: string,
    kind: 'remember' | 'save-skill',
    body: { message_id: number; name?: string },
    onEvent: (e: ChatEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    await this.postStream(`/sessions/${encodeURIComponent(id)}/${kind}`, body, onEvent, signal);
  }

  private async postStream(path: string, body: unknown, onEvent: (e: ChatEvent) => void, signal: AbortSignal): Promise<void> {
    const req = streamRequest(signal);
    try {
      let res: Response;
      try {
        res = (await this.fetchImpl(`${this.baseUrl}${path}`, {
          method: 'POST',
          headers: this.headers({ 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
          body: JSON.stringify(body),
          signal: req.signal,
        })) as unknown as Response;
      } catch {
        if (signal.aborted) return;
        throw new ApiError('Network request failed', null, 'network');
      }
      await throwForStatus(res);
      if (/application\/json/i.test(res.headers?.get?.('content-type') ?? '')) {
        // Accepted without a stream (e.g. an instruction turn run on the box, or a repeated
        // turn_id whose run can't be streamed): history has it, or will.
        let pending = false;
        try {
          const raw = (await res.json()) as { state?: unknown } | null;
          if (raw && raw.state === 'accepted') pending = true;
        } catch {
          // no body
        }
        onEvent(pending ? { kind: 'end', pending: true } : { kind: 'end' });
        return;
      }
      await readStream(res, onEvent, signal, req.abort);
    } finally {
      req.release();
    }
  }

  // ------------------------------------------------ S2 slash commands, F1 fork

  async skills(): Promise<Skill[]> {
    return parseSkillList(await this.request('/skills'));
  }

  async models(): Promise<ModelList> {
    return parseModelList(await this.request('/models'));
  }

  async sessionModel(id: string): Promise<string | null> {
    return parseModelChoice(await this.request(`/sessions/${encodeURIComponent(id)}/model`));
  }

  /** null = back to the box's default model. */
  async setSessionModel(id: string, model: string | null): Promise<string | null> {
    return parseModelChoice(await this.request(`/sessions/${encodeURIComponent(id)}/model`, { method: 'POST', body: { model } }));
  }

  async usage(id: string): Promise<Usage> {
    return parseUsage(await this.request(`/sessions/${encodeURIComponent(id)}/usage`));
  }

  async undo(id: string): Promise<{ rewoundCount: number | null }> {
    return parseRewind(await this.request(`/sessions/${encodeURIComponent(id)}/undo`, { method: 'POST', body: {} }));
  }

  async compress(id: string): Promise<CompressResult> {
    const raw = await this.request(`/sessions/${encodeURIComponent(id)}/compress`, {
      method: 'POST',
      body: {},
      timeoutMs: COMPRESS_TIMEOUT_MS,
    });
    return parseCompressResult(raw, id);
  }

  /** F1: a copy of the whole chat; the source stays usable. */
  async fork(id: string): Promise<Session> {
    const s = parseSession(await this.request(`/sessions/${encodeURIComponent(id)}/fork`, { method: 'POST', body: {} }));
    if (!s) throw new ApiError('Bridge did not return the new chat', null, 'bad_response');
    return s;
  }

  /** A new chat holding everything before user message `messageId`; `cutText` is that message, for the composer. */
  async branch(id: string, messageId: number): Promise<{ session: Session; cutText: string | null }> {
    const out = parseBranch(
      await this.request(`/sessions/${encodeURIComponent(id)}/branch`, { method: 'POST', body: { message_id: messageId } }),
    );
    if (!out.session) throw new ApiError('Bridge did not return the new chat', null, 'bad_response');
    return { session: out.session, cutText: out.cutText };
  }

  /**
   * Reconnect to a run that is already going and continue after `afterSeq`.
   * Never starts a new turn. Bridge contract (runs outlive connections):
   * GET /sessions/{id}/runs/{run_id}/events?after=N (Last-Event-ID is also sent;
   * the bridge prefers the query)
   *  200: SSE replay of the original events with seq > N, then live
   *  404 {error.code: run_not_available} or 409 (buffer trimmed past N):
   *       the run is gone/pruned → 'resume_gone' (settle, refetch history)
   *  204/410: also 'resume_gone'
   *  plain 404 / 405 / 501: an older bridge without the route → 'resume_unsupported'
   */
  async resumeStream(
    id: string,
    runId: string,
    afterSeq: number,
    onEvent: (e: ChatEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const req = streamRequest(signal);
    try {
      let res: Response;
      try {
        res = (await this.fetchImpl(
          `${this.baseUrl}/sessions/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/events?after=${afterSeq}`,
          {
            method: 'GET',
            headers: this.headers({ Accept: 'text/event-stream', 'Last-Event-ID': String(afterSeq) }),
            signal: req.signal,
          },
        )) as unknown as Response;
      } catch {
        if (signal.aborted) return;
        throw new ApiError('Network request failed', null, 'network');
      }
      if (res.status === 204 || res.status === 410 || res.status === 409) {
        throw new ApiError('The reply already finished', res.status, 'resume_gone');
      }
      if (res.status === 404) {
        const code = await errorCode(res);
        if (code === 'run_not_available') throw new ApiError('The reply already finished', 404, 'resume_gone');
        throw new ApiError('This bridge can’t resume replies', 404, 'resume_unsupported');
      }
      if (res.status === 405 || res.status === 501) {
        throw new ApiError('This bridge can’t resume replies', res.status, 'resume_unsupported');
      }
      await throwForStatus(res);
      await readStream(res, onEvent, signal, req.abort);
    } finally {
      req.release();
    }
  }
}

/** `error.code` from a bridge error body `{error: {code, message}}`, or null. */
async function errorCode(res: Response): Promise<string | null> {
  try {
    const body = JSON.parse(await res.text()) as { error?: { code?: unknown } } | null;
    return typeof body?.error?.code === 'string' ? body.error.code : null;
  } catch {
    return null;
  }
}

/**
 * One streaming request's own controller. It aborts with the caller's `outer`
 * signal (Stop, unmount, sign-out), and the read watchdog can abort it alone,
 * which tears the request down without looking like the caller gave up.
 */
function streamRequest(outer: AbortSignal): { signal: AbortSignal; abort: () => void; release: () => void } {
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  if (outer.aborted) abort();
  else outer.addEventListener('abort', abort, { once: true });
  return { signal: ctrl.signal, abort, release: () => outer.removeEventListener('abort', abort) };
}

/** Events after which the bridge closes the stream on purpose. */
const TERMINAL = new Set<ChatEvent['kind']>(['end', 'run.done', 'error', 'cancelled']);

/**
 * Read an SSE reply to the end. Throws ApiError('interrupted') if the connection
 * drops or the stream ends before a terminal event (a silent EOF used to be
 * treated as "done", which left a half-written reply looking complete). Returns
 * quietly if `signal` aborts.
 *
 * Read watchdog: the bridge writes `: keepalive` whenever it has been silent for
 * BRIDGE_KEEPALIVE_MS, so STREAM_IDLE_MS with no bytes at all means a half-open
 * socket (after a doze or a wifi↔cellular switch), where read() never resolves and
 * never throws. Then `onStall` aborts the request and this throws 'interrupted', so
 * the caller resumes from the last seq. Never 'aborted': that path doesn't resume.
 * The timer is reset by raw chunks, not parsed events: the parser drops the
 * keepalive comments, and a long tool call sends nothing else.
 */
async function readStream(
  res: Response,
  onEvent: (e: ChatEvent) => void,
  signal: AbortSignal,
  onStall: () => void = () => {},
): Promise<void> {
  if (!res.body) throw new ApiError('Bridge returned no stream', res.status, 'bad_response');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SSEParser();
  let terminal = false;
  let ended = false;
  // Settles the pending read() on abort or stall. Don't rely on the fetch
  // implementation to wake it: on a half-open socket nothing does.
  let wake: (why: Error) => void = () => {};
  const woken = new Promise<never>((_, reject) => {
    wake = reject;
  });
  woken.catch(() => {});
  let idle: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    if (idle !== null) clearTimeout(idle);
    idle = setTimeout(() => {
      idle = null;
      wake(new Error('stream idle'));
      onStall();
      reader.cancel().catch(() => {});
    }, STREAM_IDLE_MS);
  };
  const onAbort = () => {
    wake(new Error('aborted'));
    reader.cancel().catch(() => {});
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  try {
    arm();
    while (!ended) {
      const { done, value } = await Promise.race([reader.read(), woken]);
      if (done) break;
      if (value?.byteLength) arm(); // any bytes, keepalive comments included
      for (const raw of parser.push(decoder.decode(value, { stream: true }))) {
        const ev = parseStreamEvent(raw.event, raw.data);
        if (!ev) continue;
        onEvent(ev);
        if (TERMINAL.has(ev.kind)) terminal = true;
        if (ev.kind === 'end') ended = true;
      }
    }
  } catch {
    if (signal.aborted) return;
    throw new ApiError('Stream interrupted', null, 'interrupted');
  } finally {
    if (idle !== null) clearTimeout(idle);
    signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  }
  if (signal.aborted) return;
  if (!terminal) throw new ApiError('Stream interrupted', null, 'interrupted');
  if (!ended) onEvent({ kind: 'end' });
}

async function throwForStatus(res: Response): Promise<void> {
  if (res.ok) return;
  let detail = '';
  const info: ErrorInfo = {};
  try {
    const body = JSON.parse(await res.text());
    detail = body?.detail ?? body?.error?.message ?? body?.error ?? '';
    if (typeof detail !== 'string') detail = '';
    const err = body?.error;
    if (err && typeof err === 'object') {
      if (typeof err.code === 'string') info.code = err.code;
      if (typeof err.session_id === 'string') info.sessionId = err.session_id;
      if (err.rewound === true) info.rewound = true;
      if (typeof err.message_text === 'string') info.messageText = err.message_text;
    }
  } catch {
    // non-JSON error body
  }
  if (res.status === 401 || res.status === 403) throw new ApiError(detail || 'This device is not paired', res.status, 'unauthorized', info);
  if (res.status === 404) throw new ApiError(detail || 'Not found', res.status, 'not_found', info);
  throw new ApiError(detail || `Bridge error ${res.status}`, res.status, 'http', info);
}

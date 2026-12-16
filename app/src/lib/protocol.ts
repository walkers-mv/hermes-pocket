/**
 * The only module that knows the bridge's wire shapes.
 * Everything else uses the normalized types below.
 *
 * Sessions/messages are Hermes 0.19.0 passthrough (api_server.py
 * `_session_response` / `_message_response`). Stream events accept both the
 * Hermes names the bridge preserves (bridge/README.md) and the PRD envelope.
 */

import { parseCard, parseCards, type Card } from './cards';

export type Session = {
  id: string;
  title: string | null;
  preview: string | null;
  source: string | null;
  messageCount: number;
  startedAt: number | null; // epoch seconds
  lastActive: number | null; // epoch seconds
};

export type Role = 'user' | 'assistant' | 'tool' | 'system';

export type Message = {
  id: string;
  role: Role;
  content: string;
  toolName: string | null;
  timestamp: number | null;
  /**
   * Server-rendered cards (fences and artifact MEDIA: lines are already stripped
   * from content). Optional: messages cached by 1.1.0 don't have it.
   */
  cards?: Card[];
  /**
   * Names of the tools an assistant message called (`tool_calls[].function.name`).
   * Names only: the arguments are never parsed or kept. Optional: older caches lack it.
   */
  toolCalls?: string[];
  /** Artifacts this message links (bridge adds them to assistant messages). Optional: older caches lack it. */
  artifacts?: ArtifactRef[];
};

/** One entry of a message's `artifacts` envelope: `{id, name, kind, size, modified_at}`. */
export type ArtifactRef = {
  id: string;
  name: string;
  kind: 'file' | 'dir';
  size: number | null;
  /** Epoch seconds. */
  modifiedAt: number | null;
};

/** Normalized stream event. */
export type ChatEvent =
  | { kind: 'run.started'; runId: string | null; seq: number | null }
  | { kind: 'message.started'; runId: string | null; seq: number | null; messageId: string }
  | { kind: 'delta'; runId: string | null; seq: number | null; messageId: string | null; text: string }
  | {
      kind: 'tool';
      runId: string | null;
      seq: number | null;
      messageId: string | null;
      status: 'started' | 'progress' | 'completed' | 'failed';
      toolName: string;
      preview: string;
      /** Server wall clock (epoch seconds) when Hermes emitted the event; null if absent. */
      ts: number | null;
      /** Hermes's own measured run time in seconds (tool.completed on the runs path); null/absent if not sent. */
      duration?: number | null;
    }
  | { kind: 'message.done'; runId: string | null; seq: number | null; messageId: string | null; content: string | null }
  | { kind: 'run.done'; runId: string | null; seq: number | null }
  | { kind: 'error'; runId: string | null; seq: number | null; message: string }
  /** No seq of its own (it shares a position with the event that produced it); dedupe by card.id. */
  | { kind: 'card'; runId: string | null; seq: null; messageId: string | null; card: Card }
  /** Someone (this phone or another client) answered the run's oldest pending approval. */
  | { kind: 'approval.responded'; runId: string | null; seq: number | null; choice: string | null; approvalId: string | null }
  /** SEND (P1-B): the bridge confirmed a Stop (`bridge.cancelled`); the turn ended cancelled. */
  | { kind: 'cancelled'; runId: string | null; seq: null }
  /**
   * The stream ended. `pending`: the bridge took the turn but can't stream it (a lost
   * acknowledgment reconciled through history, SEND P1-A); the reply lands in history.
   */
  | { kind: 'end'; pending?: boolean };

type Json = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});

/** Hermes content can be a string or a list of {type:'text', text} parts. */
export function contentText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    return v
      .map((p) => {
        const o = obj(p);
        return typeof o.text === 'string' ? o.text : '';
      })
      .join('');
  }
  return '';
}

export function parseSession(raw: unknown): Session | null {
  const o = obj(raw);
  const s = obj(o.session ?? o);
  const id = str(s.id);
  if (!id) return null;
  return {
    id,
    title: str(s.title),
    preview: str(s.preview),
    source: str(s.source),
    messageCount: num(s.message_count) ?? 0,
    startedAt: num(s.started_at),
    lastActive: num(s.last_active) ?? num(s.started_at),
  };
}

export function parseSessionList(raw: unknown): { sessions: Session[]; hasMore: boolean } {
  const o = obj(raw);
  const list = Array.isArray(raw) ? raw : Array.isArray(o.data) ? o.data : Array.isArray(o.sessions) ? o.sessions : [];
  return {
    sessions: list.map(parseSession).filter((s): s is Session => s !== null),
    hasMore: o.has_more === true,
  };
}

const ROLES: Role[] = ['user', 'assistant', 'tool', 'system'];

export function parseMessage(raw: unknown, index = 0): Message | null {
  const m = obj(raw);
  const role = str(m.role);
  if (!role || !ROLES.includes(role as Role)) return null;
  const id = m.id === undefined || m.id === null ? `idx_${index}` : String(m.id);
  return {
    id,
    role: role as Role,
    content: contentText(m.content),
    toolName: str(m.tool_name),
    timestamp: num(m.timestamp),
    cards: parseCards(m.cards),
    toolCalls: toolCallNames(m.tool_calls),
    artifacts: parseArtifactRefs(m.artifacts),
  };
}

function toolCallNames(raw: unknown): string[] {
  const out: string[] = [];
  for (const tc of Array.isArray(raw) ? raw : []) {
    const o = obj(tc);
    const name = str(obj(o.function).name) ?? str(o.name);
    if (name) out.push(name);
  }
  return out;
}

export function parseArtifactRefs(raw: unknown): ArtifactRef[] {
  const out: ArtifactRef[] = [];
  for (const a of Array.isArray(raw) ? raw : []) {
    const o = obj(a);
    const id = str(o.id);
    if (!id) continue;
    out.push({
      id,
      name: str(o.name) ?? id,
      kind: o.kind === 'dir' ? 'dir' : 'file',
      size: num(o.size),
      modifiedAt: num(o.modified_at),
    });
  }
  return out;
}

export function parseMessageList(raw: unknown): Message[] {
  const o = obj(raw);
  const list = Array.isArray(raw) ? raw : Array.isArray(o.data) ? o.data : Array.isArray(o.messages) ? o.messages : [];
  return list.map((m, i) => parseMessage(m, i)).filter((m): m is Message => m !== null);
}

export type PairResponse = { token: string; user: string | null; deviceId: string | null };

export function parsePairResponse(raw: unknown): PairResponse | null {
  const o = obj(raw);
  const token = str(o.token) ?? str(o.device_token) ?? str(o.access_token);
  if (!token) return null;
  const user = obj(o.user);
  const did = o.device_id;
  const deviceId = typeof did === 'number' && Number.isFinite(did) ? String(did) : str(did);
  return { token, user: str(o.user) ?? str(user.name) ?? str(user.id), deviceId };
}

/**
 * Major version of the bridge's app-facing API this build understands.
 * The bridge reports `api_version` in /health. A higher major means the bridge
 * made a breaking change and this app build must be updated; a missing value
 * is treated as compatible (pre-versioning bridge).
 */
export const SUPPORTED_API_MAJOR = 1;

export type Health = {
  bridge: boolean;
  upstream: boolean | null;
  apiVersion: number | null;
  /** Informational, shown in Settings. All optional on the wire. */
  bridgeVersion: string | null;
  hermesVersion: string | null;
  upstreamLatencyMs: number | null;
  user: string | null;
  profile: string | null;
  /**
   * F5/R5 (`/health` → `admin`): may this device make owner decisions (dispatch opt-in,
   * Ready for a dispatch task, its gates)? Null when the bridge doesn't say; the bridge's
   * 403 admin_required is the real control, this only hides what would be refused.
   */
  admin?: boolean | null;
  /**
   * S2 slash-command availability from the bridge (`/health` → `commands`).
   * Null when this bridge predates S2 and reports no map.
   */
  commands: CommandMap | null;
  /** HARDEN R1: are Block rules enforced by Hermes? Null when this bridge doesn't say. */
  rules: RulesStatus | null;
  /** ANYFILE (`/health` → `uploads`): the bridge's per-file cap. Absent/null on an older bridge. */
  uploads?: UploadLimits | null;
  /**
   * RX (`/health` → `commands.reactions` / `commands.reply`): reaction chips and
   * reply-to-message. Capability, never version: absent = hide the affordances.
   */
  messageCaps?: MessageCaps;
  /**
   * R1 (`/health` → `approvals`): {bound, reason}. `bound` false = Hermes lacks the
   * approval-binding patch, so the bridge refuses answers from the phone (the
   * ApprovalCard shows no buttons). Undefined when this bridge doesn't say.
   */
  approvals?: ApprovalBinding;
};

export type ApprovalBinding = { bound: boolean | null; reason: string | null };

export function parseApprovalBinding(raw: unknown): ApprovalBinding | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Json;
  if (!('bound' in o)) return undefined;
  return { bound: typeof o.bound === 'boolean' ? o.bound : null, reason: str(o.reason) };
}

export type MessageCaps = { reactions: boolean; reply: boolean };

/** `true`, or the S2 command shape `{available: true}`; anything else is off. */
const capOn = (v: unknown): boolean => v === true || (!!v && typeof v === 'object' && (v as Json).available === true);

export function parseMessageCaps(raw: unknown): MessageCaps {
  const o = obj(raw);
  return { reactions: capOn(o.reactions), reply: capOn(o.reply) };
}

export type UploadLimits = { maxBytes: number | null; kinds: string[] };

export function parseUploadLimits(raw: unknown): UploadLimits | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Json;
  const max = typeof o.max_bytes === 'number' && Number.isFinite(o.max_bytes) && o.max_bytes > 0 ? Math.floor(o.max_bytes) : null;
  const kinds = Array.isArray(o.kinds) ? o.kinds.filter((k): k is string => typeof k === 'string') : [];
  return { maxBytes: max, kinds };
}

/**
 * HARDEN R1 (`/health` → `rules`, `/agent/status` → `rules`): {enforced: true|false|null,
 * state, reason, deny_rules}. enforced false = Block rules are in config.yaml but Hermes
 * can't enforce them (a `hermes update` dropped the S5 patch); null = couldn't tell.
 */
export type RulesStatus = { enforced: boolean | null; state: string | null; reason: string | null; denyRules: number | null };

export function parseRulesStatus(raw: unknown): RulesStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Json;
  if (!('enforced' in o)) return null;
  return {
    enforced: typeof o.enforced === 'boolean' ? o.enforced : null,
    state: str(o.state),
    reason: str(o.reason),
    denyRules: num(o.deny_rules),
  };
}

/** The red alert: only a definite "not enforced". */
export const rulesNotEnforced = (r: RulesStatus | null | undefined): boolean => r?.enforced === false;

/** The commands S2's `/health` reports, in the bridge's order. */
export const COMMAND_NAMES = ['new', 'retry', 'undo', 'compress', 'model', 'skills', 'usage', 'fork', 'branch', 'tool_toggles', 'cancel', 'steer'] as const;
export type CommandName = (typeof COMMAND_NAMES)[number];
export type CommandStatus = { available: boolean; reason: string | null };
export type CommandMap = Partial<Record<CommandName, CommandStatus>>;

export function parseCommandMap(raw: unknown): CommandMap | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Json;
  const out: CommandMap = {};
  for (const name of COMMAND_NAMES) {
    const c = obj(o[name]);
    if (typeof c.available !== 'boolean') continue;
    out[name] = { available: c.available, reason: str(c.reason) };
  }
  return out;
}

export function parseHealth(raw: unknown): Health {
  const o = obj(raw);
  const av = o.api_version;
  const apiVersion = typeof av === 'number' ? Math.floor(av) : typeof av === 'string' && /^\d+/.test(av) ? parseInt(av, 10) : null;
  const up = o.upstream ?? obj(o.hermes).status ?? o.hermes;
  let upstream: boolean | null = null;
  if (typeof up === 'boolean') upstream = up;
  else if (typeof up === 'string') upstream = ['ok', 'up', 'healthy', 'reachable'].includes(up.toLowerCase());
  else if (up && typeof up === 'object') {
    const u = obj(up);
    if (typeof u.ok === 'boolean') upstream = u.ok;
    else if (typeof u.reachable === 'boolean') upstream = u.reachable;
    else if (typeof u.status === 'string') upstream = ['ok', 'up', 'healthy'].includes(u.status.toLowerCase());
  }
  const upObj = obj(o.upstream);
  return {
    bridge: true,
    upstream,
    apiVersion,
    bridgeVersion: str(obj(o.bridge).version) ?? str(o.version),
    hermesVersion: str(upObj.version) ?? str(obj(o.hermes).version),
    upstreamLatencyMs: num(upObj.latency_ms),
    user: str(o.user),
    profile: str(o.profile),
    admin: typeof o.admin === 'boolean' ? o.admin : null,
    commands: parseCommandMap(o.commands),
    rules: parseRulesStatus(o.rules),
    uploads: parseUploadLimits(o.uploads),
    messageCaps: parseMessageCaps(o.commands),
    approvals: parseApprovalBinding(o.approvals),
  };
}

// ------------------------------------------------------------ RX reactions + reply

/** One reaction per message per user. `up`/`down` are silent acks; the rest are answers (a turn). */
export const REACTION_KINDS = ['up', 'down', 'yes', 'no', 'too_long'] as const;
export type ReactionKind = (typeof REACTION_KINDS)[number];
export const isReactionKind = (v: unknown): v is ReactionKind => typeof v === 'string' && (REACTION_KINDS as readonly string[]).includes(v);

/** `POST /sessions/{id}/reactions` → posting the current reaction again clears it. */
export type ReactResult = { messageId: number; reaction: ReactionKind; state: 'set' | 'cleared' };

/** `reply_to` on `POST /sessions/{id}/messages`: a Hermes message id and display-only snippet. */
export type ReplyTo = { messageId: number; snippet: string };

/** Hermes message id → current reaction. */
export type ReactionMap = Record<number, ReactionKind>;
/** Sent user message id → the message id it replied to. */
export type ReplyMap = Record<number, number>;

const msgId = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : typeof v === 'string' && /^[1-9]\d*$/.test(v) ? Number(v) : null;

export function parseReactResult(raw: unknown): ReactResult | null {
  const o = obj(raw);
  const id = msgId(o.message_id);
  if (id === null || !isReactionKind(o.reaction) || (o.state !== 'set' && o.state !== 'cleared')) return null;
  return { messageId: id, reaction: o.reaction, state: o.state };
}

/** `GET /sessions/{id}/reactions` → `{reactions: {"1234": "up"}}`. Unknown kinds are dropped. */
export function parseReactions(raw: unknown): ReactionMap {
  const out: ReactionMap = {};
  for (const [k, v] of Object.entries(obj(obj(raw).reactions))) {
    const id = msgId(k);
    if (id !== null && isReactionKind(v)) out[id] = v;
  }
  return out;
}

/** `GET /sessions/{id}/replies` → `{items: [{message_id, reply_to_id}]}`. */
export function parseReplies(raw: unknown): ReplyMap {
  const items = obj(raw).items;
  const out: ReplyMap = {};
  if (!Array.isArray(items)) return out;
  for (const it of items) {
    const o = obj(it);
    const id = msgId(o.message_id);
    const to = msgId(o.reply_to_id);
    if (id !== null && to !== null) out[id] = to;
  }
  return out;
}

// ------------------------------------------------------------ S2 command shapes

/** A list price, per 1M tokens, as exact decimal strings from the bridge (never floats). */
export type ModelPrice = {
  currency: 'USD';
  unit: 'per_million_tokens';
  input: string;
  output: string;
  cacheRead: string | null;
  cacheWrite: string | null;
  /** USD per request, when the catalogue has one. */
  request: string | null;
};
export type ModelChoice = {
  id: string;
  root: string | null;
  isDefault: boolean;
  /** Route provider from the box config ("openrouter", "ollama-cloud", …); null when unknown. */
  provider: string | null;
  /** Non-null only when priceStatus is 'known'. */
  price: ModelPrice | null;
  priceStatus: 'known' | 'unknown';
  /** Why the price is unknown, from the bridge. */
  priceNote: string | null;
};
/** The basis every 'known' price in the list comes from. */
export type ModelPricing = { basis: string | null; label: string | null; fetchedAt: string | null; known: number; unknown: number };
export type ModelList = { models: ModelChoice[]; selectable: CommandStatus | null; pricing: ModelPricing | null };

/** A non-negative plain decimal string ("5", "0.075"); anything else is not a price. */
const decimal = (v: unknown): string | null => (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? v : null);

function parseModelPrice(raw: unknown): ModelPrice | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Json;
  if (p.currency !== 'USD' || p.unit !== 'per_million_tokens') return null;
  const input = decimal(p.input);
  const output = decimal(p.output);
  if (input === null || output === null) return null;
  return { currency: 'USD', unit: 'per_million_tokens', input, output, cacheRead: decimal(p.cache_read), cacheWrite: decimal(p.cache_write), request: decimal(p.request) };
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0);

/**
 * GET /models → `{data: [{id, root, default, provider, price, price_status, price_note}],
 * selectable: {available, reason}, pricing: {basis, label, fetched_at, known, unknown}}`.
 * Order is the server's (cheapest first) and is kept. An older bridge sends no price
 * fields: every model is then 'unknown' and pricing is null.
 */
export function parseModelList(raw: unknown): ModelList {
  const o = obj(raw);
  const models: ModelChoice[] = [];
  for (const m of Array.isArray(o.data) ? o.data : []) {
    const r = obj(m);
    const id = str(r.id);
    if (!id) continue;
    const price = r.price_status === 'known' ? parseModelPrice(r.price) : null;
    models.push({
      id,
      root: str(r.root),
      isDefault: r.default === true,
      provider: str(r.provider),
      price,
      priceStatus: price ? 'known' : 'unknown',
      priceNote: price ? null : str(r.price_note),
    });
  }
  const sel = obj(o.selectable);
  const pr = o.pricing && typeof o.pricing === 'object' && !Array.isArray(o.pricing) ? (o.pricing as Json) : null;
  return {
    models,
    selectable: typeof sel.available === 'boolean' ? { available: sel.available, reason: str(sel.reason) } : null,
    pricing: pr
      ? { basis: str(pr.basis), label: str(pr.label), fetchedAt: str(pr.fetched_at), known: count(pr.known), unknown: count(pr.unknown) }
      : null,
  };
}

/** GET|POST /sessions/{id}/model → `{session_id, model: str|null}`. */
export function parseModelChoice(raw: unknown): string | null {
  return str(obj(raw).model);
}

export type Skill = { name: string; description: string | null; category: string | null };

/** GET /skills → `{object: list, data: [{name, description, category}]}`. */
export function parseSkillList(raw: unknown): Skill[] {
  const o = obj(raw);
  const out: Skill[] = [];
  for (const s of Array.isArray(o.data) ? o.data : []) {
    const r = obj(s);
    const name = str(r.name);
    if (name) out.push({ name, description: str(r.description), category: str(r.category) });
  }
  return out;
}

export type Usage = {
  /** Hermes session counters (USAGE_FIELDS in the bridge's commands.py); numbers or a model name. */
  session: Record<string, number | string | null>;
  modelChoice: string | null;
  lastRun: { runId: string | null; status: string | null; usage: Record<string, number> } | null;
};

/** GET /sessions/{id}/usage. Only scalar fields are kept. */
export function parseUsage(raw: unknown): Usage {
  const o = obj(raw);
  const session: Usage['session'] = {};
  for (const [k, v] of Object.entries(obj(o.session))) {
    if (typeof v === 'number' || typeof v === 'string' || v === null) session[k] = v;
  }
  const lr = o.last_run && typeof o.last_run === 'object' ? obj(o.last_run) : null;
  let lastRun: Usage['lastRun'] = null;
  if (lr) {
    const usage: Record<string, number> = {};
    for (const [k, v] of Object.entries(obj(lr.usage))) if (typeof v === 'number' && Number.isFinite(v)) usage[k] = v;
    lastRun = { runId: str(lr.run_id), status: str(lr.status), usage };
  }
  return { session, modelChoice: str(o.model_choice), lastRun };
}

export type CompressResult = {
  compressed: boolean;
  /** The session to continue in: differs from the one asked for when Hermes rotated it. */
  sessionId: string | null;
  rotated: boolean;
  messagesBefore: number | null;
  messagesAfter: number | null;
};

/** POST /sessions/{id}/compress (S1's `hermes.session.compress`). */
export function parseCompressResult(raw: unknown, askedFor: string): CompressResult {
  const o = obj(raw);
  const sessionId = str(o.session_id);
  return {
    compressed: o.compressed === true,
    sessionId,
    rotated: o.rotated === true || (sessionId !== null && sessionId !== askedFor),
    messagesBefore: num(o.messages_before),
    messagesAfter: num(o.messages_after),
  };
}

/** POST /sessions/{id}/undo (S1's `hermes.session.rewind`). */
export function parseRewind(raw: unknown): { rewoundCount: number | null } {
  return { rewoundCount: num(obj(raw).rewound_count) };
}

/** POST /sessions/{id}/branch → fork's `{session}` + `rewind.target_message` (the cut user message). */
export function parseBranch(raw: unknown): { session: Session | null; cutText: string | null } {
  const o = obj(raw);
  const target = obj(obj(o.rewind).target_message);
  return { session: parseSession(o), cutText: target.content === undefined ? null : contentText(target.content) || null };
}

/**
 * Map one SSE event to a ChatEvent. Unknown events return null and are ignored,
 * so the bridge can add event types without breaking older app builds.
 */
export function parseStreamEvent(eventName: string, dataText: string): ChatEvent | null {
  let data: Json = {};
  if (dataText) {
    try {
      data = obj(JSON.parse(dataText));
    } catch {
      data = {};
    }
  }
  // PRD envelope: {"type": "...", "session", "message", "seq", "data": {...}}
  let name = eventName;
  let body = data;
  if ((name === 'message' || name === '') && typeof data.type === 'string') {
    name = data.type;
    body = { ts: data.ts, ...obj(data.data), seq: data.seq, message_id: data.message, run_id: data.run ?? data.run_id };
  }
  const runId = str(body.run_id);
  const seq = num(body.seq);
  const messageId = str(body.message_id) ?? str(obj(body.message).id);

  switch (name) {
    case 'run.started':
      return { kind: 'run.started', runId, seq };
    case 'message.started':
      return messageId ? { kind: 'message.started', runId, seq, messageId } : null;
    case 'assistant.delta':
    case 'message.delta': {
      const text = str(body.delta) ?? str(body.text) ?? '';
      return { kind: 'delta', runId, seq, messageId, text };
    }
    case 'tool.started':
    case 'tool.start':
    case 'tool.progress':
    case 'tool.completed':
    case 'tool.end':
    case 'tool.failed': {
      const status =
        name === 'tool.started' || name === 'tool.start'
          ? 'started'
          : name === 'tool.progress'
            ? 'progress'
            : name === 'tool.failed'
              ? 'failed'
              : 'completed';
      return {
        kind: 'tool',
        runId,
        seq,
        messageId,
        status,
        toolName: str(body.tool_name) ?? str(body.tool) ?? 'tool',
        preview: str(body.preview) ?? str(body.delta) ?? '',
        ts: num(body.ts),
        duration: num(body.duration),
      };
    }
    case 'assistant.completed':
    case 'message.done':
      return { kind: 'message.done', runId, seq, messageId, content: body.content === undefined ? null : contentText(body.content) };
    case 'run.completed':
      return { kind: 'run.done', runId, seq };
    case 'error':
    case 'message.error':
      return { kind: 'error', runId, seq, message: str(body.message) ?? str(body.error) ?? 'Hermes reported an error' };
    case 'card': {
      const card = parseCard(body.card);
      return card ? { kind: 'card', runId, seq: null, messageId, card } : null;
    }
    case 'approval.responded':
      return { kind: 'approval.responded', runId, seq, choice: str(body.choice), approvalId: str(body.approval_id) };
    case 'bridge.cancelled':
      return { kind: 'cancelled', runId, seq: null };
    case 'done':
      return { kind: 'end' };
    default:
      return null;
  }
}

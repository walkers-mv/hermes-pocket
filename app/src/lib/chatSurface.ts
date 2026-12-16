/**
 * W2-A1: the chat surface's pure rules. The context meter, tool-scope badges,
 * the in-chat approval card's states, which long-press actions a message offers,
 * the Trace sheet's data, and Read-aloud chunking.
 *
 * Wire shapes (W2-B; bridge side: bridge/README.md):
 *   GET /sessions/{id}/context → {used_tokens, context_window, percent, model}, fields null if unknown
 *   GET /toolsets             → {data: [{name, label, description, enabled}]}
 *   GET /sessions/{id}/messages (Hermes passthrough) → tool_calls, reasoning, reasoning_content
 */
import { APPROVAL_ID, type Card } from './cards';
import type { ChatItem } from './chat';
import { serverMessageId } from './commands';
import { approvalView, type ApprovalLocal, type ApprovalView } from './inbox';
import { contentText } from './protocol';

/** The one BridgeClient method these helpers need (tests pass a fake). */
export type Requester = { request(path: string, init?: { method?: string; body?: unknown; timeoutMs?: number }): Promise<unknown> };

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// ------------------------------------------------------------ context meter

export type ContextInfo = {
  usedTokens: number | null;
  contextWindow: number | null;
  percent: number | null;
  model: string | null;
};

export function parseContext(raw: unknown): ContextInfo {
  const o = obj(raw);
  return {
    usedTokens: num(o.used_tokens),
    contextWindow: num(o.context_window),
    percent: num(o.percent),
    model: str(o.model),
  };
}

export type MeterLevel = 'ok' | 'warn' | 'high';
export type MeterView = { percent: number; label: string; level: MeterLevel; a11y: string };

const compact = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/**
 * What the header meter shows, or null to hide it: no data, or nothing the
 * percent can be worked out from. The bridge's `percent` wins; otherwise
 * used / window. Clamped to 0–100, rounded to a whole percent.
 */
export function meterView(ctx: ContextInfo | null): MeterView | null {
  if (!ctx) return null;
  let p = ctx.percent;
  if (p === null && ctx.usedTokens !== null && ctx.contextWindow) p = (ctx.usedTokens / ctx.contextWindow) * 100;
  if (p === null || !Number.isFinite(p)) return null;
  const percent = Math.max(0, Math.min(100, Math.round(p)));
  const level: MeterLevel = percent >= 90 ? 'high' : percent >= 70 ? 'warn' : 'ok';
  const of =
    ctx.usedTokens !== null && ctx.contextWindow ? ` (${compact(ctx.usedTokens)} of ${compact(ctx.contextWindow)} tokens)` : '';
  return { percent, label: `${percent}%`, level, a11y: `Context ${percent}% full${of}` };
}

export async function fetchContext(client: Requester, sessionId: string): Promise<ContextInfo> {
  return parseContext(await client.request(`/sessions/${encodeURIComponent(sessionId)}/context`));
}

// ------------------------------------------------------------ tool scope

export type Toolset = { name: string; label: string; description: string | null; enabled: boolean };

export function parseToolsets(raw: unknown): Toolset[] {
  const o = obj(raw);
  const list = Array.isArray(raw) ? raw : Array.isArray(o.data) ? o.data : [];
  const out: Toolset[] = [];
  for (const t of list) {
    const r = obj(t);
    const name = str(r.name);
    if (!name) continue;
    out.push({ name, label: str(r.label) || name, description: str(r.description), enabled: r.enabled === true });
  }
  return out;
}

/** Badges: the enabled toolsets, in the bridge's order; at most `max` shown, the rest as "+N". */
export function toolsetBadges(sets: Toolset[], max = 3): { shown: string[]; more: number; enabled: number } {
  const on = sets.filter((t) => t.enabled).map((t) => t.label);
  return { shown: on.slice(0, max), more: Math.max(0, on.length - max), enabled: on.length };
}

export async function fetchToolsets(client: Requester): Promise<Toolset[]> {
  return parseToolsets(await client.request('/toolsets'));
}

// ------------------------------------------------------------ approvals in chat

/**
 * The approval.responded choice that belongs to `card`. R1: answers are bound to one
 * approval, so a card is matched by its approvalId only; an answer for another
 * approval (or one without an id) never marks this card answered.
 */
export function answerFor(
  card: Card,
  allCards: Card[],
  answers: Record<string, (string | null)[]> | undefined,
  answersById?: Record<string, string | null>,
): string | null | undefined {
  const run = card.approval?.runId;
  if (!run) return undefined;
  const approvalId = card.approval?.approvalId;
  if (approvalId) return answersById && approvalId in answersById ? answersById[approvalId] : undefined;
  // Legacy (a card without an id; not produced by an R1 bridge): oldest-first order.
  const sameRun = allCards.filter((c) => c.approval?.runId === run);
  const i = sameRun.findIndex((c) => c.id === card.id);
  const list = answers?.[run] ?? [];
  return i >= 0 && i < list.length ? list[i] : undefined;
}

/**
 * State of an approval card in the chat.
 * - answered here → resolved (that choice)
 * - an approval.responded arrived → resolved ('once'/'deny', or answered elsewhere)
 * - expires_at passed, or the run is no longer live with no answer seen → expired
 *   (Hermes denies an unanswered approval when its timeout ends)
 * - the route said nothing is pending (409/404) → closed
 */
export function chatApprovalView(
  card: Card,
  opts: { local: ApprovalLocal; answer: string | null | undefined; runLive: boolean; nowSec: number },
): ApprovalView {
  const { local, answer, runLive, nowSec } = opts;
  const expiresAt = card.approval?.expiresAt ?? null;
  if (local.phase === 'answered') return { status: 'resolved', choice: local.choice };
  if (answer !== undefined) return { status: 'resolved', choice: answer === 'once' || answer === 'deny' ? answer : null };
  if (!runLive && local.phase !== 'sending') return { status: 'expired' };
  return approvalView({ approvalState: null, expiresAt }, local, nowSec);
}

/**
 * POST /sessions/{id}/runs/{run_id}/approval. Only 'once' or 'deny' ever leave the
 * phone (R2), always with the approval_id of the card the user tapped (R1): the
 * bridge and Hermes apply it to that approval or to nothing (409 approval_stale).
 */
export async function postApproval(
  client: Requester,
  sessionId: string,
  runId: string,
  approvalId: string,
  choice: 'once' | 'deny',
): Promise<void> {
  if (choice !== 'once' && choice !== 'deny') throw new Error('unsupported approval choice');
  if (!APPROVAL_ID.test(approvalId)) throw new Error('approval id required');
  await client.request(`/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/approval`, {
    method: 'POST',
    body: { choice, approval_id: approvalId },
  });
}

/** Only the two buttons the phone may send, in a fixed order (never 'session' or 'always'). */
export function approvalButtons(card: Card): { id: string; label: string; choice: 'once' | 'deny' }[] {
  const out: { id: string; label: string; choice: 'once' | 'deny' }[] = [];
  for (const choice of ['once', 'deny'] as const) {
    const b = card.buttons.find((x) => x.action.type === 'approve' && x.action.choice === choice);
    if (b) out.push({ id: b.id, label: choice === 'once' ? 'Approve once' : 'Deny', choice });
  }
  return out;
}

// ------------------------------------------------------------ message actions

export type MessageActionKey =
  | 'reply'
  | 'copy'
  | 'select'
  | 'share'
  | 'speak'
  | 'regenerate'
  | 'edit'
  | 'branch'
  | 'remember'
  | 'save_skill'
  | 'trace';

export const ACTION_LABELS: Record<MessageActionKey, string> = {
  reply: 'Reply',
  copy: 'Copy',
  select: 'Select text',
  share: 'Share',
  speak: 'Read aloud',
  regenerate: 'Regenerate…',
  edit: 'Edit & resend',
  branch: 'Branch from here',
  remember: 'Remember this',
  save_skill: 'Save as skill',
  trace: 'Trace',
};

export type ActionContext = {
  /** A reply is streaming (or a command turn is running). */
  busy: boolean;
  /** This is the newest assistant reply (the only one /retry can replace). */
  isLastAssistant: boolean;
  canBranch: boolean;
  canRetry: boolean;
  /** RX: the bridge advertises reply-to-message (`/health` → commands.reply). */
  canReply?: boolean;
  /** Text-to-speech is currently reading this message (label flips to Stop). */
  speaking?: boolean;
};

/**
 * Which actions a message offers, in sheet order. Anything that needs the
 * server's message id (edit, branch, remember, skill, trace) waits until the
 * message is in history; anything that starts a turn waits until nothing runs.
 */
export function messageActions(item: ChatItem, ctx: ActionContext): MessageActionKey[] {
  const settled = item.role === 'user' ? item.status === 'sent' : item.status === 'done' || item.status === 'stopped';
  if (!settled) return [];
  const hasText = item.content.trim().length > 0;
  const sid = serverMessageId(item.id) !== null;
  const out: MessageActionKey[] = [];
  if (ctx.canReply && sid) out.push('reply'); // RX: first, both roles
  if (hasText) out.push('copy', 'select', 'share', 'speak');
  if (item.role === 'assistant') {
    if (ctx.isLastAssistant && ctx.canRetry && !ctx.busy) out.push('regenerate');
  } else {
    if (sid && hasText && !ctx.busy) out.push('edit');
    if (sid && ctx.canBranch) out.push('branch');
  }
  if (sid && hasText && !ctx.busy) out.push('remember', 'save_skill');
  if (item.role === 'assistant' && sid) out.push('trace');
  return out;
}

/** The newest assistant item id, the target of Regenerate. */
export function lastAssistantId(items: ChatItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) if (items[i].role === 'assistant') return items[i].id;
  return null;
}

/** Local placeholder for an instruction turn until history shows the bridge's real text. */
export function instructionLabel(kind: 'remember' | 'save-skill', name?: string): string {
  return kind === 'remember' ? 'Please save this to memory.' : `Please save this as a skill${name ? ` named “${name}”` : ''}.`;
}

/** A skill name the user typed: trimmed, ≤ 64 chars, letters/digits/space/-/_ only; '' = let Hermes choose. */
export function cleanSkillName(raw: string): string | null {
  const t = raw.trim();
  if (!t) return '';
  return t.length <= 64 && /^[\p{L}\p{N} _-]+$/u.test(t) ? t : null;
}

// ------------------------------------------------------------ trace

export type TraceEntry =
  | { kind: 'reasoning'; text: string }
  | { kind: 'call'; name: string; args: string; id: string | null }
  | { kind: 'result'; name: string | null; text: string; truncated: boolean; callId: string | null }
  | { kind: 'reply'; text: string };

const RESULT_MAX = 4000;
const ARGS_MAX = 4000;

function prettyArgs(raw: unknown): string {
  let s = typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : JSON.stringify(raw);
  try {
    if (typeof raw === 'string' && raw.trim().startsWith('{')) s = JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    // not JSON: show as sent
  }
  return s.length > ARGS_MAX ? `${s.slice(0, ARGS_MAX)}…` : s;
}

/**
 * The trace behind one assistant reply, read from raw history: every row from
 * just after the user message before it up to and including the reply. Shown,
 * never logged or cached.
 */
export function parseTrace(raw: unknown, messageId: string): TraceEntry[] {
  const o = obj(raw);
  const list: unknown[] = Array.isArray(raw) ? raw : Array.isArray(o.data) ? o.data : Array.isArray(o.messages) ? o.messages : [];
  const rows = list.map(obj);
  const end = rows.findIndex((m) => m.id !== undefined && m.id !== null && String(m.id) === messageId);
  if (end === -1) return [];
  let start = end;
  while (start > 0 && rows[start - 1].role !== 'user') start--;
  const out: TraceEntry[] = [];
  for (const m of rows.slice(start, end + 1)) {
    if (m.role === 'assistant') {
      const reasoning = str(m.reasoning_content) || str(m.reasoning);
      if (reasoning?.trim()) out.push({ kind: 'reasoning', text: reasoning.trim() });
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        const c = obj(tc);
        const fn = obj(c.function);
        out.push({ kind: 'call', name: str(fn.name) ?? str(c.name) ?? 'tool', args: prettyArgs(fn.arguments ?? c.arguments), id: str(c.id) });
      }
      const text = contentText(m.content).trim();
      if (text && m === rows[end]) out.push({ kind: 'reply', text });
    } else if (m.role === 'tool') {
      const text = contentText(m.content);
      out.push({
        kind: 'result',
        name: str(m.tool_name),
        text: text.length > RESULT_MAX ? `${text.slice(0, RESULT_MAX)}…` : text,
        truncated: text.length > RESULT_MAX,
        callId: str(m.tool_call_id),
      });
    }
  }
  return out;
}

export async function fetchTrace(client: Requester, sessionId: string, messageId: string): Promise<TraceEntry[]> {
  return parseTrace(await client.request(`/sessions/${encodeURIComponent(sessionId)}/messages`), messageId);
}

// ------------------------------------------------------------ read aloud

/** Markdown → something a voice can read: no fences' code, links as their text, no symbols. */
export function speakableText(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' (code block) ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([^*_~]+?)\1/g, '$2')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\|/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Split for Speech.speak, whose input is capped per platform
 * (Speech.maxSpeechInputLength, ~4000 on Android). Breaks at a paragraph, then
 * a sentence, then a space; never mid-word unless a word is longer than `max`.
 */
export function speechChunks(text: string, max: number): string[] {
  const limit = Math.max(1, Math.floor(Number.isFinite(max) && max > 0 ? Math.min(max, 100_000) : 4000));
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf('\n\n');
    if (cut < limit / 3) {
      const m = /[.!?…]\s(?![\s\S]*[.!?…]\s)/.exec(window);
      cut = m ? m.index + 1 : -1;
    }
    if (cut < limit / 3) cut = window.lastIndexOf(' ');
    if (cut <= 0) cut = limit;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

// ------------------------------------------------------------ RD-A2 header chips

/** "anthropic/claude-x-1" → "claude-x-1"; at most `max` chars; null/blank → "model". */
export function shortModel(model: string | null | undefined, max = 18): string {
  const m = (model ?? '').trim();
  if (!m) return 'model';
  const base = m.includes('/') ? m.slice(m.lastIndexOf('/') + 1) || m : m;
  return base.length > max ? `${base.slice(0, max - 1)}…` : base;
}

/** "ctx 38%", or "ctx —" when the percent isn't known; level colours the chip. */
export function contextChip(ctx: ContextInfo | null): { label: string; level: MeterLevel | null; a11y: string } {
  const v = meterView(ctx);
  if (!v) return { label: 'ctx —', level: null, a11y: 'Context size not known yet' };
  return { label: `ctx ${v.percent}%`, level: v.level, a11y: v.a11y };
}

// ------------------------------------------------------------ RD-A2 approval record

/**
 * The one-line record an approval leaves in the message list once it is no longer
 * waiting (answered here or elsewhere, expired, closed). Null while it still waits.
 * `always`: this phone answered it with "Always" (a rule was saved, then once).
 */
export function approvalRecordText(view: ApprovalView, always = false): string | null {
  switch (view.status) {
    case 'pending':
    case 'sending':
      return null;
    case 'resolved':
      return view.choice === 'once' ? (always ? 'Approved · rule saved' : 'Approved once') : view.choice === 'deny' ? 'Denied' : 'Answered';
    case 'expired':
      return 'Expired: unanswered, so Hermes denied it';
    case 'closed':
      return 'No longer waiting for an answer';
  }
}

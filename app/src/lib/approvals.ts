/**
 * RD-C2: the shared approvals client. One model (ApprovalCardModel) for every place
 * an approval shows (Chats Pulse, Work, Chat dock, Inbox), parsed from:
 *   - B2 `GET /approvals` → {object:"list", bound, data:[{approval_id, session_id, run_id,
 *     session_title, command, description, expires_at, trigger}]}
 *   - a bridge approval card in a chat (approvalFromCard)
 * and the admin "Always" flow (PLAN.md §0): the run approval route only ever gets
 * `once|deny` (R2); "Always" = add a custom rule {glob: <command>, rule: auto} with
 * PUT /approval-rules (If-Match), then answer `once` for this approval.
 *
 * Never logs commands, descriptions, globs or pattern keys.
 */
import { ApiError, type BridgeClient } from './api';
import { applyEdit, desiredOf, globError, RulesApi, type RulesDoc } from './approvalRules';
import { APPROVAL_ID, type Card } from './cards';
import { postApproval } from './chatSurface';
import type { Health } from './protocol';

export type ApprovalRule = 'auto' | 'ask' | 'block';
export type ApprovalTrigger = { label: string; rule: ApprovalRule | null; patternKeys: string[]; smart: boolean };
export type ApprovalCardModel = {
  sessionId: string;
  runId: string;
  approvalId: string;
  /** "Approval · “Frigate keeps dropping”" */
  sessionTitle: string | null;
  /** What would run. Shown in full; Approve/Always need it complete (R4, approvalActions). */
  command: string;
  /** Supplementary text only: never enough to approve. */
  description: string;
  /**
   * F1/F2: `command` is the exact, whole command (bridge `command_complete: true`, or on
   * an older bridge non-empty and under COMMAND_LIMIT). False for empty, cut or
   * fallback-text-derived commands: then only Deny is offered.
   */
  commandComplete: boolean;
  /** Epoch seconds. */
  expiresAt: number | null;
  /** Null = a bridge without B3: no rule line. */
  trigger: ApprovalTrigger | null;
  /** Resolved elsewhere (choice null = unknown). */
  answered?: { choice: string | null } | null;
};

type Client = Pick<BridgeClient, 'request'>;
type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
/** Same rule push.ts / inbox.ts use for ids carried in data. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const id = (v: unknown): string | null => (typeof v === 'string' && ID_RE.test(v) ? v : null);

function epoch(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v) {
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? null : ms / 1000;
  }
  return null;
}

/** B3 `trigger` {label, rule, pattern_keys, smart}; null when absent or unreadable. */
export function parseTrigger(raw: unknown): ApprovalTrigger | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Json;
  const label = text(o.label).trim();
  const rule = o.rule === 'auto' || o.rule === 'ask' || o.rule === 'block' ? o.rule : null;
  const patternKeys = Array.isArray(o.pattern_keys) ? o.pattern_keys.filter((k): k is string => typeof k === 'string' && !!k) : [];
  const smart = o.smart === true;
  if (!label && !rule && !patternKeys.length && !smart) return null;
  return { label, rule, patternKeys, smart };
}

/**
 * The bridge's storage limit for a pending command (approval_binding.pending_entry).
 * A bridge without `command_complete` cut longer commands silently, so there a command
 * at or over it can't be trusted to be whole.
 */
export const COMMAND_LIMIT = 4000;

/**
 * F2 completeness from the wire: `command_complete === true` and a non-empty command.
 * Field absent (older bridge): fail closed, complete only when non-empty and shorter
 * than COMMAND_LIMIT. Any other value (false, junk) → incomplete.
 */
export function isCommandComplete(flag: unknown, command: string): boolean {
  if (!command.trim()) return false;
  if (flag === undefined) return command.length < COMMAND_LIMIT;
  return flag === true;
}

/** One B2 item → model; null if it can't be answered by id (R1). */
export function parseApproval(raw: unknown): ApprovalCardModel | null {
  const o = obj(raw);
  const approvalId = typeof o.approval_id === 'string' && APPROVAL_ID.test(o.approval_id) ? o.approval_id : null;
  const sessionId = id(o.session_id);
  const runId = id(o.run_id);
  if (!approvalId || !sessionId || !runId) return null;
  const title = text(o.session_title).trim();
  const command = text(o.command);
  return {
    sessionId,
    runId,
    approvalId,
    sessionTitle: title || null,
    command,
    description: text(o.description),
    commandComplete: isCommandComplete(o.command_complete, command),
    expiresAt: epoch(o.expires_at),
    trigger: parseTrigger(o.trigger),
    answered: null,
  };
}

/** GET /approvals (B2) body → models, oldest bridge order kept. Throws on a wrong shape. */
export function parseApprovalList(raw: unknown): ApprovalCardModel[] {
  const o = obj(raw);
  if (!Array.isArray(o.data)) throw new ApiError('Bridge returned an unexpected approval list', null, 'bad_response');
  const seen = new Set<string>();
  const out: ApprovalCardModel[] = [];
  for (const r of o.data) {
    const m = parseApproval(r);
    if (m && !seen.has(m.approvalId)) {
      seen.add(m.approvalId);
      out.push(m);
    }
  }
  return out;
}

/** A bridge that predates the route: 404 (no server code) / 405 / 501. */
export const isUnsupportedRoute = (e: unknown): boolean =>
  e instanceof ApiError && (e.status === 405 || e.status === 501 || (e.status === 404 && (e.serverCode === null || e.message === 'Not Found')));

/** B2, or 'unsupported' on an older bridge (callers fall back to the Inbox approval items). */
export async function fetchApprovals(client: Client): Promise<ApprovalCardModel[] | 'unsupported'> {
  try {
    return parseApprovalList(await client.request('/approvals', { timeoutMs: 8_000 }));
  } catch (e) {
    if (isUnsupportedRoute(e)) return 'unsupported';
    throw e;
  }
}

const FALLBACK_PREFIX = 'Approval needed: ';
const FALLBACK_SUFFIX = /\. Answer it in an app that supports approvals; unanswered means denied\.$/;

/**
 * The chat dock's model for a bridge approval card. Prefers structured fields on
 * `card.approval` (command, description, trigger: B3, once cards.ts keeps them);
 * otherwise reads the card's fallback text "Approval needed: <desc> — <cmd>. …".
 * Null for a card that isn't an answerable approval.
 */
export function approvalFromCard(card: Card, sessionId: string, sessionTitle: string | null): ApprovalCardModel | null {
  const a = card.approval;
  if (!a || !APPROVAL_ID.test(a.approvalId)) return null;
  const extra = a as unknown as Json;
  let command = text(extra.command);
  let description = text(extra.description);
  // Structured fields (cards.ts keeps `command_complete` as commandComplete, or the raw key).
  let commandComplete = isCommandComplete(extra.commandComplete ?? extra.command_complete, command);
  if (!command && !description) {
    // F2: the fallback text is ambiguous (" — " may sit inside the description): display only.
    commandComplete = false;
    let t = card.text.replace(FALLBACK_SUFFIX, '');
    if (t.startsWith(FALLBACK_PREFIX)) t = t.slice(FALLBACK_PREFIX.length);
    const i = t.indexOf(' — ');
    if (i >= 0) {
      description = t.slice(0, i);
      command = t.slice(i + 3);
    } else {
      description = t;
    }
    // The bridge's placeholder when Hermes sent no description.
    if (description === 'a command' && command) description = '';
  }
  return {
    sessionId,
    runId: a.runId,
    approvalId: a.approvalId,
    sessionTitle,
    command,
    description,
    commandComplete,
    expiresAt: a.expiresAt,
    trigger: parseTrigger(extra.trigger),
    answered: null,
  };
}

// ------------------------------------------------------------------ "Always"

export type AlwaysReason = 'not_admin' | 'rules_unavailable' | 'unsafe_command' | 'no_command' | 'incomplete_command';
export type AlwaysEligibility = { ok: true; glob: string } | { ok: false; reason: AlwaysReason };

/** Glob metacharacters (the rule would match more than this command) or a line break. */
const UNSAFE_RE = /[*?[\]\r\n]/;

/**
 * May this device offer "Always" for this approval? Admin only (`/health` admin true),
 * a non-empty single-line command with no glob metacharacters, and rules editable
 * (`rules` = the doc, or 'unavailable' after a 501/403; undefined = not fetched yet).
 */
export function alwaysEligibility(
  model: Pick<ApprovalCardModel, 'command' | 'commandComplete'>,
  health: Health | 'error' | null | undefined,
  rules?: RulesDoc | 'unavailable' | null,
): AlwaysEligibility {
  const glob = model.command.trim();
  if (!glob) return { ok: false, reason: 'no_command' };
  // A rule from a cut or reconstructed command would allow something else (F2).
  if (!model.commandComplete) return { ok: false, reason: 'incomplete_command' };
  const h = health && health !== 'error' ? health : null;
  if (h?.admin !== true) return { ok: false, reason: 'not_admin' };
  if (UNSAFE_RE.test(model.command) || globError(glob, []) !== null) return { ok: false, reason: 'unsafe_command' };
  if (rules === 'unavailable') return { ok: false, reason: 'rules_unavailable' };
  if (rules && rules.custom.some((c) => c.glob === glob && c.rule === 'block')) return { ok: false, reason: 'rules_unavailable' };
  return { ok: true, glob };
}

export type AlwaysFailure =
  /** The rules changed since the confirm sheet was shown (etag moved, or PUT 409/412): re-fetch, ask again. */
  | 'rules_changed'
  /** 501 (no S5 / non-default profile), 403 (not admin), 404/405 (old bridge). */
  | 'rules_unavailable'
  /** The command can't become a rule (unsafe, empty, or a Block rule already names it). */
  | 'not_eligible';

export class AlwaysError extends Error {
  constructor(
    readonly reason: AlwaysFailure,
    /** The current rules when known (rules_changed), for the next confirm sheet. */
    readonly doc: RulesDoc | null = null,
  ) {
    super(reason);
    this.name = 'AlwaysError';
  }
}

const rulesUnavailable = (e: unknown): boolean =>
  e instanceof ApiError && (e.status === 501 || e.status === 403 || e.status === 405 || (e.status === 404 && (e.serverCode === null || e.message === 'Not Found')));

/** GET /approval-rules for the confirm sheet; AlwaysError('rules_unavailable') when it can't be edited. */
export async function loadRulesForAlways(client: Client): Promise<RulesDoc> {
  try {
    return await new RulesApi(client).get();
  } catch (e) {
    if (rulesUnavailable(e)) throw new AlwaysError('rules_unavailable');
    throw e;
  }
}

/**
 * Admin "Always" (PLAN.md §0): GET the rules → PUT them back with a custom
 * {glob: <command>, rule: auto} (If-Match: the etag) → postApproval `once` for this
 * approval_id. `opts.etag` is the etag of the rules the confirm sheet showed: if the
 * rules moved since, nothing is written and AlwaysError('rules_changed') says ask again.
 * An existing Auto rule for the same glob skips the PUT. The approval answer is a
 * separate step: a 409 approval_stale from it (ApiError) means the rule was saved but
 * this approval was answered elsewhere.
 */
export async function alwaysAllow(client: Client, model: ApprovalCardModel, opts: { etag?: string } = {}): Promise<void> {
  const glob = model.command.trim();
  if (!glob || !model.commandComplete || UNSAFE_RE.test(model.command) || globError(glob, []) !== null) throw new AlwaysError('not_eligible');
  const api = new RulesApi(client);
  const doc = await loadRulesForAlways(client);
  if (opts.etag !== undefined && opts.etag !== doc.etag) throw new AlwaysError('rules_changed', doc);
  const existing = doc.custom.find((c) => c.glob === glob);
  if (existing?.rule === 'block') throw new AlwaysError('not_eligible');
  if (!existing) {
    const next = applyEdit(doc, desiredOf(doc), { type: 'custom_add', glob, rule: 'auto' });
    if (!next) throw new AlwaysError('not_eligible');
    try {
      await api.put(doc, next);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 409 || e.status === 412)) {
        let fresh: RulesDoc | null = null;
        try {
          fresh = await api.get();
        } catch {
          // the next attempt fetches again
        }
        throw new AlwaysError('rules_changed', fresh);
      }
      if (rulesUnavailable(e)) throw new AlwaysError('rules_unavailable');
      throw e;
    }
  }
  await postApproval(client, model.sessionId, model.runId, model.approvalId, 'once');
}

// ------------------------------------------------------------------ what may be answered

export const APPROVAL_ACTION_COPY = {
  incomplete: 'The full command isn’t available. Open the chat or deny.',
  unbound:
    'This box can’t take answers from the phone yet (Hermes needs the approval-binding patch). Answer it on the box; unanswered means denied.',
};

export type ApprovalActions = {
  /** Approve once: a bound approval with a complete command (R4). */
  once: boolean;
  /** Deny: any bound approval, whatever its content. */
  deny: boolean;
  /** Admin "Always": `once` plus alwaysEligibility. */
  always: boolean;
  /** Why Approve (or everything) is off; null when nothing is withheld for content/binding. */
  reason: string | null;
};

/**
 * F1: the ONE rule every approval renderer and answer path uses. `canAnswer` = the
 * approval is still pending and this phone may send now (online, not already sending);
 * `health` supplies `approvals.bound` and `admin`; `rules` as for alwaysEligibility.
 * Description never enables anything: it is supplementary text.
 */
export function approvalActions(
  model: Pick<ApprovalCardModel, 'approvalId' | 'command' | 'commandComplete'>,
  ctx: { canAnswer: boolean; health?: Health | 'error' | null; rules?: RulesDoc | 'unavailable' | null },
): ApprovalActions {
  const h = ctx.health && ctx.health !== 'error' ? ctx.health : null;
  const bound = APPROVAL_ID.test(model.approvalId) && h?.approvals?.bound !== false;
  if (!bound) return { once: false, deny: false, always: false, reason: APPROVAL_ACTION_COPY.unbound };
  const complete = model.commandComplete && !!model.command.trim();
  const deny = ctx.canAnswer;
  const once = deny && complete;
  const always = once && alwaysEligibility(model, ctx.health, ctx.rules).ok;
  return { once, deny, always, reason: complete ? null : APPROVAL_ACTION_COPY.incomplete };
}

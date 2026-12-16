/**
 * Server-driven cards: wire parsing and the pure rules the WebViews enforce.
 *
 * The bridge renders every card to HTML (cards/templates on the box), so this
 * app has ONE generic card view and no per-kind code: a new card kind ships from
 * the server. See docs/design/server-driven-cards.md and bridge/README.md.
 */

/** What this build can do; sent on every request as X-Hermes-App. */
export const CARD_ACTIONS = ['open_artifact', 'reply', 'prefill', 'copy', 'approve'] as const;
export type CardActionType = (typeof CARD_ACTIONS)[number];

export function appCapsHeader(version: string): string {
  return `${version}; cards=1; render=html; actions=${CARD_ACTIONS.join(',')}`;
}

export type CardAction =
  | { type: 'open_artifact'; artifact: string }
  | { type: 'reply'; text: string; confirm: boolean }
  | { type: 'prefill'; text: string }
  | { type: 'copy'; text: string }
  /**
   * Answer a pending approval (bridge-authored approval cards only). The phone
   * only ever sends 'once' or 'deny': 'session' and 'always' buttons are dropped
   * at parse time, so they can't be tapped even if the bridge offers them.
   * R1: `approvalId` names the one approval the button answers (Hermes's id); a
   * button without one is dropped, so an answer can never reach another command.
   */
  | { type: 'approve'; runId: string; approvalId: string; choice: 'once' | 'deny' };

/** What an approval card is about (`kind: approval`, `author: bridge`). */
export type CardApproval = {
  runId: string;
  /** R1: the approval this card answers; sent with every answer. */
  approvalId: string;
  /** Epoch seconds when Hermes gives up and denies; null when the bridge doesn't say. */
  expiresAt: number | null;
  /** RD-B3: the bridge's structured `approval.command` / `approval.description` (already redacted by Hermes). */
  command?: string;
  description?: string;
  /**
   * F2 `approval.command_complete`: the bridge says `command` is whole. Absent on an older
   * bridge (lib/approvals.ts isCommandComplete then fails closed); any non-true value → false.
   */
  commandComplete?: boolean;
  /**
   * RD-B3 `approval.trigger`, sanitised but kept in its wire shape so the shared
   * lib/approvals.ts parseTrigger (approvalFromCard) reads it unchanged. Null when
   * absent or unreadable (a bridge without B3: no rule line).
   */
  trigger?: CardApprovalTrigger | null;
};

/** B3 `{label, rule, pattern_keys, smart}`, wire shape. */
export type CardApprovalTrigger = { label: string; rule: 'auto' | 'ask' | 'block' | null; pattern_keys: string[]; smart: boolean };

/**
 * RD-B3: `approval.trigger` from a bridge approval card. Null when absent, not an
 * object, or carrying nothing usable. Strings are capped (label 120, keys 128, at
 * most 16 keys); an unknown rule becomes null. Never logged (pattern keys are config
 * identifiers, but they sit next to commands).
 */
export function parseCardTrigger(raw: unknown): CardApprovalTrigger | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const label = typeof o.label === 'string' ? o.label.trim().slice(0, 120) : '';
  const rule = o.rule === 'auto' || o.rule === 'ask' || o.rule === 'block' ? o.rule : null;
  const keys = Array.isArray(o.pattern_keys)
    ? o.pattern_keys.filter((k): k is string => typeof k === 'string' && k.length > 0 && k.length <= 128).slice(0, 16)
    : [];
  const smart = o.smart === true;
  if (!label && !rule && !keys.length && !smart) return null;
  return { label, rule, pattern_keys: keys, smart };
}

export type CardButton = { id: string; label: string; action: CardAction };

export type Card = {
  id: string;
  kind: string;
  /** Plain text: shown offline, when rendering fails, or before the page loads. */
  text: string;
  /** Bridge-relative signed URL of the rendered page, e.g. /c/<token>/. */
  renderUrl: string | null;
  /** First-paint height in dp; the page reports its real height once loaded. */
  height: number;
  buttons: CardButton[];
  /** Set when the card is about an artifact: tapping the card opens it in full. */
  artifactId: string | null;
  /** Set on a bridge-authored approval card: rendered natively, never as a page. */
  approval: CardApproval | null;
  /** The card's title when it has one (RD-A2: the inline artifact row shows it). */
  title?: string;
};

/** RD-A2: what the inline artifact row calls an artifact card. */
export function artifactTitle(card: Pick<Card, 'title' | 'text'>): string {
  const t = card.title?.trim();
  if (t) return t;
  return card.text.replace(/^Artifact:\s*/, '').trim() || 'Artifact';
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

const RUN_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** Same rule as the bridge's approval_binding.APPROVAL_ID_RE. */
export const APPROVAL_ID = /^[A-Za-z0-9_-]{16,128}$/;

function parseAction(raw: unknown, bridgeApproval: boolean): CardAction | null {
  const a = obj(raw);
  switch (a.type) {
    case 'approve': {
      // Only the bridge can author an approval card; agent cards never carry `approve`.
      const runId = str(a.approval);
      const approvalId = str(a.approval_id);
      if (!bridgeApproval || !runId || !RUN_ID.test(runId) || !approvalId || !APPROVAL_ID.test(approvalId)) return null;
      return a.choice === 'once' || a.choice === 'deny' ? { type: 'approve', runId, approvalId, choice: a.choice } : null;
    }
    case 'open_artifact': {
      const artifact = str(a.artifact);
      return artifact ? { type: 'open_artifact', artifact } : null;
    }
    case 'reply': {
      const text = str(a.text);
      return text ? { type: 'reply', text, confirm: a.confirm === true } : null;
    }
    case 'prefill':
    case 'copy': {
      const text = str(a.text);
      return text ? { type: a.type, text } : null;
    }
    default:
      return null; // open_session/unknown: not in this build
  }
}

export function parseCard(raw: unknown): Card | null {
  const c = obj(raw);
  const id = str(c.id);
  if (!id) return null;
  const render = obj(c.render);
  const url = str(render.url);
  const h = typeof render.height === 'number' && Number.isFinite(render.height) ? render.height : 120;
  const bridgeApproval = c.kind === 'approval' && c.author === 'bridge';
  const buttons: CardButton[] = [];
  for (const b of Array.isArray(c.actions) ? c.actions : []) {
    const bo = obj(b);
    const bid = str(bo.id);
    const label = str(bo.label);
    const action = parseAction(bo.action, bridgeApproval);
    if (bid && label && action) buttons.push({ id: bid, label, action });
  }
  let approval: CardApproval | null = null;
  if (bridgeApproval) {
    const first = buttons.find((b) => b.action.type === 'approve');
    const act = first && first.action.type === 'approve' ? first.action : null;
    const ap = obj(c.approval);
    const exp = c.expires_at ?? ap.expires_at;
    if (act) {
      // Every button of the card must answer the same approval; otherwise none do.
      const same = buttons.every((b) => b.action.type !== 'approve' || (b.action.runId === act.runId && b.action.approvalId === act.approvalId));
      // RD-B3 structured fields count only when they name the same approval as the buttons.
      const sameApproval = (ap.approval_id === undefined || ap.approval_id === act.approvalId) && (ap.run_id === undefined || ap.run_id === act.runId);
      if (same)
        approval = {
          runId: act.runId,
          approvalId: act.approvalId,
          expiresAt: typeof exp === 'number' && Number.isFinite(exp) ? exp : null,
          ...(sameApproval ? structuredFields(ap) : { trigger: null }),
        };
      else buttons.splice(0, buttons.length, ...buttons.filter((b) => b.action.type !== 'approve'));
    } else {
      // N2: no recognised approve button (upstream choices left out `deny`, or a minimal
      // card), but the structured `approval` names a bound approval: it stays answerable.
      // Deny needs only the binding; Approve still needs approvalActions().once and a
      // rendered, matching complete command (CardView), and an offered once button.
      const runId = str(ap.run_id);
      const approvalId = str(ap.approval_id);
      if (runId && RUN_ID.test(runId) && approvalId && APPROVAL_ID.test(approvalId))
        approval = { runId, approvalId, expiresAt: typeof exp === 'number' && Number.isFinite(exp) ? exp : null, ...structuredFields(ap) };
    }
  }
  return {
    id,
    kind: str(c.kind) ?? 'custom',
    text: str(c.text) ?? str(obj(c.fallback).text) ?? str(c.title) ?? '',
    // Only bridge-relative paths: a card can't point the WebView anywhere else.
    renderUrl: url && /^\/c\/[A-Za-z0-9_.-]+\/$/.test(url) ? url : null,
    height: clampHeight(h),
    buttons,
    // Bridge artifact cards carry `artifact.id`; validated agent cards may name one
    // in `fallback.artifact` (the bridge checked it exists).
    artifactId: str(obj(c.artifact).id) ?? str(obj(c.fallback).artifact),
    approval,
    ...(str(c.title)?.trim() ? { title: (str(c.title) as string).trim().slice(0, 200) } : {}),
  };
}

/** RD-B3 / F2 structured fields of a bridge approval card, as CardApproval carries them. */
function structuredFields(ap: Record<string, unknown>): Pick<CardApproval, 'command' | 'description' | 'commandComplete' | 'trigger'> {
  return {
    ...(typeof ap.command === 'string' ? { command: ap.command } : {}),
    ...(typeof ap.description === 'string' ? { description: ap.description } : {}),
    ...('command_complete' in ap ? { commandComplete: ap.command_complete === true } : {}),
    trigger: parseCardTrigger(ap.trigger),
  };
}

export function parseCards(raw: unknown): Card[] {
  return (Array.isArray(raw) ? raw : []).map(parseCard).filter((c): c is Card => c !== null);
}

export function clampHeight(h: number): number {
  return Math.max(40, Math.min(Math.round(h), 1600));
}

/** The card page reports its height as document.title = "h:<px>". */
export function heightFromTitle(title: unknown): number | null {
  const m = typeof title === 'string' ? /^h:(\d{1,5})$/.exec(title) : null;
  return m ? clampHeight(parseInt(m[1], 10)) : null;
}

/**
 * Height from a navigation-state event. The page sets the title and, after load,
 * mirrors it into the URL fragment (`#h:<px>`): react-native-webview has no
 * title-change event, so that same-document navigation is how a later height
 * reaches the app. Title first; the fragment covers a title that lags.
 */
export function heightFromNav(title: unknown, url: unknown): number | null {
  const t = heightFromTitle(title);
  if (t !== null) return t;
  const m = typeof url === 'string' ? /#(h:\d{1,5})$/.exec(url) : null;
  return m ? heightFromTitle(m[1]) : null;
}

/** A touch that started and ended close together, quickly: a tap, not a scroll. */
export type TouchPoint = { x: number; y: number; t: number };
export function isTap(start: TouchPoint | null, end: TouchPoint): boolean {
  if (!start) return false;
  return Math.abs(end.x - start.x) <= 10 && Math.abs(end.y - start.y) <= 10 && end.t - start.t <= 500;
}

/**
 * How long a frame tap waits before opening the artifact. A card button inside the
 * page navigates to `hermes-action:` a moment after the touch ends; if that arrives
 * in this window the button wins and the frame tap is dropped.
 */
export const FRAME_TAP_DELAY_MS = 350;

/** Verbs an artifact page may ask for (docs/design/artifact-actions-and-state.md §1). Closed set. */
export const ARTIFACT_VERBS = ['reply', 'prefill', 'copy'] as const;
export type ArtifactVerb = (typeof ARTIFACT_VERBS)[number];

/** Payload caps: ≤ 700 base64url chars on the wire, ≤ 512 bytes of UTF-8 once decoded. */
export const ARTIFACT_PAYLOAD_MAX_ENCODED = 700;
export const ARTIFACT_PAYLOAD_MAX_BYTES = 512;

export type NavDecision =
  | { kind: 'allow' }
  | { kind: 'action'; buttonId: string }
  /** `hermes-action:<verb>#<payload>`; payload is still base64url — decode with decodeActionPayload. */
  | { kind: 'artifact_action'; verb: ArtifactVerb; payload: string }
  | { kind: 'block' };

const ARTIFACT_ACTION = new RegExp(
  `^hermes-action:(${ARTIFACT_VERBS.join('|')})#([A-Za-z0-9_-]{1,${ARTIFACT_PAYLOAD_MAX_ENCODED}})$`,
);

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Strict UTF-8 → string; null on any malformed, overlong, surrogate or out-of-range sequence. */
function utf8Decode(bytes: number[]): string | null {
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i];
    let cp: number;
    let n: number;
    if (b < 0x80) {
      cp = b;
      n = 0;
    } else if (b >= 0xc2 && b <= 0xdf) {
      cp = b & 0x1f;
      n = 1;
    } else if (b >= 0xe0 && b <= 0xef) {
      cp = b & 0x0f;
      n = 2;
    } else if (b >= 0xf0 && b <= 0xf4) {
      cp = b & 0x07;
      n = 3;
    } else return null;
    for (let k = 1; k <= n; k++) {
      const c = bytes[i + k];
      if (c === undefined || (c & 0xc0) !== 0x80) return null;
      cp = (cp << 6) | (c & 0x3f);
    }
    if ((n === 2 && cp < 0x800) || (n === 3 && (cp < 0x10000 || cp > 0x10ffff))) return null; // overlong / range
    if (cp >= 0xd800 && cp <= 0xdfff) return null; // UTF-16 surrogates are not valid UTF-8
    out += String.fromCodePoint(cp);
    i += n + 1;
  }
  return out;
}

/**
 * Decode an artifact action payload (base64url, no padding, of UTF-8 text).
 * Returns null — never throws — on bad base64, invalid UTF-8, empty text, or more
 * than ARTIFACT_PAYLOAD_MAX_BYTES decoded bytes.
 */
export function decodeActionPayload(payload: unknown): string | null {
  if (typeof payload !== 'string' || payload.length === 0 || payload.length > ARTIFACT_PAYLOAD_MAX_ENCODED) return null;
  if (payload.length % 4 === 1) return null; // no valid base64 length leaves one stray char
  const bytes: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const ch of payload) {
    const v = B64URL.indexOf(ch);
    if (v < 0) return null;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
      acc &= (1 << bits) - 1;
    }
  }
  if (acc !== 0) return null; // non-zero leftover bits: not a canonical encoding
  if (bytes.length === 0 || bytes.length > ARTIFACT_PAYLOAD_MAX_BYTES) return null;
  return utf8Decode(bytes);
}

/**
 * Navigation rule for WebViews showing bridge-rendered pages (cards and artifacts).
 * Only the page's own signed URL may load (sub-resources such as /kit/v1/ don't
 * pass through this hook); `hermes-action:<id>` runs a card button;
 * `hermes-action:<verb>#<payload>` is an artifact page asking for reply/prefill/copy
 * (cards ignore it: CardView only honours `action`); everything else is refused. Callers must pass originWhitelist={['*']}: react-native-webview
 * hands any URL that fails originWhitelist to the OS browser before this hook runs.
 */
export function navDecision(url: string, pageUrl: string): NavDecision {
  const verbAction = ARTIFACT_ACTION.exec(url);
  if (verbAction) return { kind: 'artifact_action', verb: verbAction[1] as ArtifactVerb, payload: verbAction[2] };
  const action = /^hermes-action:([a-z0-9_-]{1,16})$/.exec(url);
  if (action) return { kind: 'action', buttonId: action[1] };
  if (url === 'about:blank') return { kind: 'allow' };
  const base = pageUrl.replace(/[?#].*$/, '');
  if (url === base || url === base.replace(/\/$/, '') || (url.startsWith(base) && /^[?#]/.test(url.slice(base.length)))) {
    return { kind: 'allow' };
  }
  if (url.startsWith(base) && pageUrl.includes('/a/')) {
    // Inside a multi-file artifact (e.g. /a/<token>/page2.html): same signed root.
    return /\.\.|\/\//.test(url.slice(base.length)) ? { kind: 'block' } : { kind: 'allow' };
  }
  return { kind: 'block' };
}

/** Merge cards by id, keeping order of first appearance. */
export function mergeCards(existing: Card[], incoming: Card[]): Card[] {
  const out = existing.slice();
  for (const c of incoming) {
    const i = out.findIndex((x) => x.id === c.id);
    if (i === -1) out.push(c);
    else out[i] = c; // newer signed URL / height
  }
  return out;
}

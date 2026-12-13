/**
 * W3-A approval rules: wire parsing, the edit/confirm/save state machine, and the
 * exact diff shown before every save. Bridge side: bridge/README.md.
 *
 *   GET /approval-rules → {mode, cron_mode, etag, patterns:[{key, description, hardline, rule}],
 *                          custom:[{glob, rule: auto|block}], suggestions:[{key, count, days, last_at}]}
 *   PUT /approval-rules, If-Match: "<etag>" (required), body = the FULL desired state
 *       {patterns:[{key, rule}], custom:[{glob, rule}], mode?}; left-out patterns = ask.
 *       200 = GET shape · 409 changed elsewhere · 501 no S5 · 400 validation · 423 lock held.
 *
 * Nothing here logs rule contents; commands and globs stay on screen only.
 */
import { ApiError, type BridgeClient } from './api';

export type Rule = 'auto' | 'ask' | 'block';
export type CustomRule = 'auto' | 'block';

export type PatternRow = { key: string; description: string; hardline: boolean; rule: Rule };
export type CustomRow = { glob: string; rule: CustomRule };
export type Suggestion = { key: string; count: number; days: number; lastAt: number | null };

export type RulesDoc = {
  /** `approvals.mode`: 'smart' | 'manual' | … (shown as-is when unknown). */
  mode: string | null;
  cronMode: string | null;
  etag: string;
  patterns: PatternRow[];
  custom: CustomRow[];
  suggestions: Suggestion[];
};

export const RULE_LABEL: Record<Rule, string> = { auto: 'Auto', ask: 'Ask', block: 'Block' };
export const RULES: Rule[] = ['auto', 'ask', 'block'];

export const COPY = {
  smartBanner: 'Ask isn’t guaranteed while smart mode approves many commands itself.',
  switchToManual: 'Switch to manual',
  hardline: 'Always blocked by Hermes. This can’t be changed from the phone or the config.',
  unavailable: 'Needs the Hermes rules patch',
  unavailableDetail: 'The box’s Hermes doesn’t support editable rules yet (patch S5). Nothing here can be changed until it’s applied.',
  changedElsewhere: 'Changed elsewhere: the rules were edited on the box since you opened this screen. Showing the current rules; make your change again.',
  locked: 'The box is saving another change to its config. Try again in a moment.',
};

// ------------------------------------------------------------------ parsing

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asRule = (v: unknown): Rule | null => (v === 'auto' || v === 'ask' || v === 'block' ? v : null);

/** The etag without surrounding quotes or a weak prefix, as the body carries it. */
export const bareEtag = (v: string): string => v.trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1');

export function parseRules(raw: unknown): RulesDoc | null {
  const o = obj(raw);
  const etag = str(o.etag);
  if (!etag || !Array.isArray(o.patterns)) return null;
  const patterns: PatternRow[] = [];
  const seen = new Set<string>();
  for (const p of arr(o.patterns)) {
    const r = obj(p);
    const key = str(r.key);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const hardline = r.hardline === true;
    // HARDLINE is always "block" on screen, whatever the row says.
    patterns.push({ key, description: str(r.description) ?? key, hardline, rule: hardline ? 'block' : (asRule(r.rule) ?? 'ask') });
  }
  const custom: CustomRow[] = [];
  for (const c of arr(o.custom)) {
    const r = obj(c);
    const glob = str(r.glob);
    if (glob && (r.rule === 'auto' || r.rule === 'block') && !custom.some((x) => x.glob === glob)) custom.push({ glob, rule: r.rule });
  }
  const suggestions: Suggestion[] = [];
  for (const s of arr(o.suggestions)) {
    const r = obj(s);
    const key = str(r.key);
    if (key) suggestions.push({ key, count: num(r.count) ?? 0, days: num(r.days) ?? 30, lastAt: num(r.last_at) });
  }
  return { mode: str(o.mode), cronMode: str(o.cron_mode), etag: bareEtag(etag), patterns, custom, suggestions };
}

// ------------------------------------------------------------------ edits

/** The editable part of a doc: what a PUT carries. */
export type Desired = { patterns: Record<string, Rule>; custom: CustomRow[]; mode: string | null };

export function desiredOf(doc: RulesDoc): Desired {
  const patterns: Record<string, Rule> = {};
  for (const p of doc.patterns) if (!p.hardline) patterns[p.key] = p.rule;
  return { patterns, custom: doc.custom.map((c) => ({ ...c })), mode: doc.mode };
}

export type Edit =
  | { type: 'pattern'; key: string; rule: Rule }
  | { type: 'custom_add'; glob: string; rule: CustomRule }
  | { type: 'custom_edit'; from: string; glob: string; rule: CustomRule }
  | { type: 'custom_delete'; glob: string }
  | { type: 'mode'; mode: string };

/** Why a glob can't be saved, or null. Mirrors the bridge's validation (no bare `*`). */
export function globError(raw: string, existing: CustomRow[], editing?: string): string | null {
  const g = raw.trim();
  if (!g) return 'Enter a command pattern.';
  if (/^\*+$/.test(g)) return 'A bare * would match every command. Make it more specific.';
  if (/[\r\n]/.test(g)) return 'One line only.';
  if (g.length > 500) return 'That pattern is too long.';
  if (existing.some((c) => c.glob === g && c.glob !== editing)) return 'There’s already a rule for that pattern.';
  return null;
}

/**
 * Apply one edit to a doc's desired state. Returns null when the edit is refused:
 * a HARDLINE or unknown key, an invalid glob, or no change at all.
 */
export function applyEdit(doc: RulesDoc, base: Desired, edit: Edit): Desired | null {
  const next: Desired = { patterns: { ...base.patterns }, custom: base.custom.map((c) => ({ ...c })), mode: base.mode };
  switch (edit.type) {
    case 'pattern': {
      const row = doc.patterns.find((p) => p.key === edit.key);
      if (!row || row.hardline) return null; // the HARDLINE lock
      if (next.patterns[edit.key] === edit.rule) return null;
      next.patterns[edit.key] = edit.rule;
      return next;
    }
    case 'custom_add': {
      if (globError(edit.glob, next.custom)) return null;
      next.custom.push({ glob: edit.glob.trim(), rule: edit.rule });
      return next;
    }
    case 'custom_edit': {
      const i = next.custom.findIndex((c) => c.glob === edit.from);
      if (i < 0 || globError(edit.glob, next.custom, edit.from)) return null;
      const g = edit.glob.trim();
      if (next.custom[i].glob === g && next.custom[i].rule === edit.rule) return null;
      next.custom[i] = { glob: g, rule: edit.rule };
      return next;
    }
    case 'custom_delete': {
      const before = next.custom.length;
      next.custom = next.custom.filter((c) => c.glob !== edit.glob);
      return next.custom.length === before ? null : next;
    }
    case 'mode':
      if (next.mode === edit.mode) return null;
      next.mode = edit.mode;
      return next;
  }
}

export type DiffLine =
  | { kind: 'pattern'; key: string; label: string; from: Rule; to: Rule }
  | { kind: 'custom_added'; glob: string; rule: CustomRule }
  | { kind: 'custom_removed'; glob: string; rule: CustomRule }
  | { kind: 'custom_changed'; glob: string; from: CustomRule; to: CustomRule }
  | { kind: 'mode'; from: string | null; to: string | null };

/** The exact difference between the box's rules and what a save would write. */
export function buildDiff(doc: RulesDoc, next: Desired): DiffLine[] {
  const out: DiffLine[] = [];
  const cur = desiredOf(doc);
  if (cur.mode !== next.mode) out.push({ kind: 'mode', from: cur.mode, to: next.mode });
  for (const p of doc.patterns) {
    if (p.hardline) continue;
    const to = next.patterns[p.key] ?? 'ask';
    if (to !== p.rule) out.push({ kind: 'pattern', key: p.key, label: p.description, from: p.rule, to });
  }
  const before = new Map(cur.custom.map((c) => [c.glob, c.rule]));
  const after = new Map(next.custom.map((c) => [c.glob, c.rule]));
  for (const [glob, rule] of before) {
    const to = after.get(glob);
    if (to === undefined) out.push({ kind: 'custom_removed', glob, rule });
    else if (to !== rule) out.push({ kind: 'custom_changed', glob, from: rule, to });
  }
  for (const [glob, rule] of after) if (!before.has(glob)) out.push({ kind: 'custom_added', glob, rule });
  return out;
}

const modeName = (m: string | null) => (m ? m.charAt(0).toUpperCase() + m.slice(1) : 'Not set');
const CUSTOM_LABEL: Record<CustomRule, string> = { auto: 'Auto', block: 'Block' };

/** One line of the confirm sheet. */
export function diffText(d: DiffLine): string {
  switch (d.kind) {
    case 'pattern':
      return `${d.label}: ${RULE_LABEL[d.from]} → ${RULE_LABEL[d.to]}`;
    case 'custom_added':
      return `Add “${d.glob}”: ${CUSTOM_LABEL[d.rule]}`;
    case 'custom_removed':
      return `Remove “${d.glob}” (was ${CUSTOM_LABEL[d.rule]}; it goes back to Ask)`;
    case 'custom_changed':
      return `“${d.glob}”: ${CUSTOM_LABEL[d.from]} → ${CUSTOM_LABEL[d.to]}`;
    case 'mode':
      return `Approval mode: ${modeName(d.from)} → ${modeName(d.to)}`;
  }
}

/** The PUT body: full desired state; `ask` patterns and HARDLINE keys are left out. */
export function putBody(doc: RulesDoc, next: Desired): { patterns: { key: string; rule: Rule }[]; custom: CustomRow[]; mode?: string } {
  const hard = new Set(doc.patterns.filter((p) => p.hardline).map((p) => p.key));
  const patterns = Object.entries(next.patterns)
    .filter(([key, rule]) => rule !== 'ask' && !hard.has(key))
    .map(([key, rule]) => ({ key, rule }));
  const body: { patterns: { key: string; rule: Rule }[]; custom: CustomRow[]; mode?: string } = {
    patterns,
    custom: next.custom.map((c) => ({ glob: c.glob, rule: c.rule })),
  };
  if (next.mode !== doc.mode && next.mode) body.mode = next.mode;
  return body;
}

/** Suggestions still worth showing: not dismissed here and not already Auto. */
export function visibleSuggestions(doc: RulesDoc, dismissed: ReadonlySet<string>): (Suggestion & { label: string })[] {
  const byKey = new Map(doc.patterns.map((p) => [p.key, p]));
  return doc.suggestions
    .filter((s) => !dismissed.has(s.key))
    .filter((s) => {
      const p = byKey.get(s.key);
      return !!p && !p.hardline && p.rule !== 'auto';
    })
    .map((s) => ({ ...s, label: byKey.get(s.key)!.description }));
}

export const suggestionText = (s: { label: string; count: number; days: number }) =>
  `You approved “${s.label}” ${s.count} time${s.count === 1 ? '' : 's'} in ${s.days} days. Set it to Auto?`;

// ------------------------------------------------------------------ state machine

export type RulesState =
  | { phase: 'loading'; notice: string | null }
  | { phase: 'unavailable' }
  | { phase: 'error'; message: string }
  | {
      phase: 'ready';
      doc: RulesDoc;
      /** A change waiting in the confirm sheet. */
      pending: { next: Desired; diff: DiffLine[] } | null;
      saving: boolean;
      /** Shown above the list (409, 423, a 400 message, a network failure). */
      notice: string | null;
    };

export type RulesAction =
  | { type: 'loaded'; doc: RulesDoc; notice?: string | null }
  | { type: 'unavailable' }
  | { type: 'load_failed'; message: string }
  | { type: 'reload'; notice: string | null }
  | { type: 'propose'; edit: Edit }
  | { type: 'cancel' }
  | { type: 'save_start' }
  | { type: 'saved'; doc: RulesDoc }
  | { type: 'save_failed'; message: string }
  | { type: 'dismiss_notice' };

export const initialRulesState: RulesState = { phase: 'loading', notice: null };

export function rulesReducer(state: RulesState, a: RulesAction): RulesState {
  switch (a.type) {
    case 'loaded':
      return { phase: 'ready', doc: a.doc, pending: null, saving: false, notice: a.notice ?? null };
    case 'unavailable':
      return { phase: 'unavailable' };
    case 'load_failed':
      return { phase: 'error', message: a.message };
    case 'reload':
      return { phase: 'loading', notice: a.notice };
  }
  if (state.phase !== 'ready') return state;
  switch (a.type) {
    case 'propose': {
      if (state.saving || state.pending) return state;
      const next = applyEdit(state.doc, desiredOf(state.doc), a.edit);
      if (!next) return state;
      const diff = buildDiff(state.doc, next);
      return diff.length ? { ...state, pending: { next, diff }, notice: null } : state;
    }
    case 'cancel':
      return state.saving ? state : { ...state, pending: null };
    case 'save_start':
      return state.pending ? { ...state, saving: true } : state;
    case 'saved':
      return { phase: 'ready', doc: a.doc, pending: null, saving: false, notice: null };
    case 'save_failed':
      return { ...state, pending: null, saving: false, notice: a.message };
    case 'dismiss_notice':
      return { ...state, notice: null };
  }
  return state;
}

// ------------------------------------------------------------------ wire

export class RulesApi {
  constructor(private readonly client: Pick<BridgeClient, 'request'>) {}

  async get(): Promise<RulesDoc> {
    const doc = parseRules(await this.client.request('/approval-rules'));
    if (!doc) throw new ApiError('Bridge returned unreadable rules', null, 'bad_response');
    return doc;
  }

  async put(doc: RulesDoc, next: Desired): Promise<RulesDoc> {
    const raw = await this.client.request('/approval-rules', {
      method: 'PUT',
      body: putBody(doc, next),
      headers: { 'If-Match': `"${doc.etag}"` },
    });
    const out = parseRules(raw);
    if (!out) throw new ApiError('Bridge returned unreadable rules', null, 'bad_response');
    return out;
  }
}

export type SaveOutcome =
  | { kind: 'saved'; doc: RulesDoc }
  /** 409: refetch and say "changed elsewhere". */
  | { kind: 'conflict' }
  | { kind: 'unavailable' }
  | { kind: 'failed'; message: string };

export function saveOutcome(e: unknown): SaveOutcome {
  if (e instanceof ApiError) {
    if (e.status === 409 || e.status === 412) return { kind: 'conflict' };
    if (e.status === 501) return { kind: 'unavailable' };
    if (e.status === 423) return { kind: 'failed', message: COPY.locked };
    if (e.code === 'network') return { kind: 'failed', message: 'Couldn’t reach the box. Nothing was changed.' };
    if (e.status === 400) return { kind: 'failed', message: `The box refused this change: ${e.message}` };
    return { kind: 'failed', message: `Couldn’t save: ${e.message}` };
  }
  return { kind: 'failed', message: 'Couldn’t save the rules.' };
}

export const isUnavailable = (e: unknown) => e instanceof ApiError && (e.status === 501 || e.status === 405 || (e.status === 404 && e.message === 'Not Found'));

/**
 * Run the save for the pending change and drive the reducer: saved → new doc;
 * 409 → refetch + "changed elsewhere"; 501 → the locked "needs the patch" state.
 */
export async function saveRules(
  api: RulesApi,
  state: RulesState,
  dispatch: (a: RulesAction) => void,
  onError: (e: unknown) => void = () => undefined,
): Promise<SaveOutcome | null> {
  if (state.phase !== 'ready' || !state.pending || state.saving) return null;
  dispatch({ type: 'save_start' });
  let out: SaveOutcome;
  try {
    out = { kind: 'saved', doc: await api.put(state.doc, state.pending.next) };
  } catch (e) {
    onError(e);
    out = saveOutcome(e);
  }
  switch (out.kind) {
    case 'saved':
      dispatch({ type: 'saved', doc: out.doc });
      break;
    case 'unavailable':
      dispatch({ type: 'unavailable' });
      break;
    case 'failed':
      dispatch({ type: 'save_failed', message: out.message });
      break;
    case 'conflict':
      dispatch({ type: 'reload', notice: COPY.changedElsewhere });
      await loadRules(api, dispatch, COPY.changedElsewhere, onError);
      break;
  }
  return out;
}

export async function loadRules(
  api: RulesApi,
  dispatch: (a: RulesAction) => void,
  notice: string | null = null,
  onError: (e: unknown) => void = () => undefined,
): Promise<void> {
  try {
    dispatch({ type: 'loaded', doc: await api.get(), notice });
  } catch (e) {
    if (!isUnavailable(e)) onError(e);
    if (isUnavailable(e)) dispatch({ type: 'unavailable' });
    else dispatch({ type: 'load_failed', message: e instanceof Error ? e.message : 'Couldn’t load the rules.' });
  }
}

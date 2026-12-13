/**
 * W3-A approval rules: wire parsing, the HARDLINE lock, the exact diff, the PUT
 * (If-Match + full desired state) and the 409 / 501 / 423 / 400 flows, against a fake bridge.
 */
import { ApiError } from '../api';
import {
  applyEdit,
  buildDiff,
  COPY,
  desiredOf,
  diffText,
  globError,
  initialRulesState,
  loadRules,
  parseRules,
  putBody,
  RulesApi,
  rulesReducer,
  saveRules,
  visibleSuggestions,
  type RulesAction,
  type RulesState,
} from '../approvalRules';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

const wire = (over: Record<string, unknown> = {}) => ({
  mode: 'smart',
  cron_mode: 'deny',
  etag: 'abc123',
  patterns: [
    { key: 'recursive delete', description: 'recursive delete', hardline: false, rule: 'ask' },
    { key: 'disk copy', description: 'disk copy', hardline: false, rule: 'auto' },
    { key: 'fork bomb', description: 'fork bomb', hardline: true, rule: 'ask' },
    { key: 'chmod 777', description: 'world-writable permissions', hardline: false, rule: 'block' },
  ],
  custom: [{ glob: 'git status*', rule: 'auto' }],
  suggestions: [
    { key: 'recursive delete', count: 7, days: 30, last_at: 1_700_000_000 },
    { key: 'disk copy', count: 3, days: 30, last_at: 1 },
    { key: 'fork bomb', count: 9, days: 30, last_at: 1 },
  ],
  ...over,
});
const doc = () => parseRules(wire())!;

/** A fake bridge with a mutable config: PUT checks If-Match like W3-B. */
function fakeBridge() {
  let state = wire();
  let etagN = 1;
  const calls: { path: string; method: string; body?: unknown; headers?: Record<string, string> }[] = [];
  const hooks: { putStatus: number | null; getStatus: number | null } = { putStatus: null, getStatus: null };
  const request = jest.fn(async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ path, method, body: init.body, headers: init.headers });
    if (path !== '/approval-rules') throw new ApiError('Not Found', 404, 'not_found');
    if (method === 'GET') {
      if (hooks.getStatus) throw new ApiError(`Bridge error ${hooks.getStatus}`, hooks.getStatus, 'http');
      return state;
    }
    if (hooks.putStatus === 400) throw new ApiError('bare * is not allowed', 400, 'http', { code: 'invalid_rule' });
    if (hooks.putStatus) throw new ApiError(`Bridge error ${hooks.putStatus}`, hooks.putStatus, 'http');
    const ifMatch = init.headers?.['If-Match'];
    if (!ifMatch) throw new ApiError('If-Match required', 428, 'http');
    if (ifMatch !== `"${state.etag}"`) throw new ApiError('changed', 409, 'http', { code: 'rules_changed' });
    const b = init.body as { patterns: { key: string; rule: string }[]; custom: unknown[]; mode?: string };
    const rules = new Map(b.patterns.map((p) => [p.key, p.rule]));
    state = {
      ...state,
      etag: `e${++etagN}`,
      mode: b.mode ?? state.mode,
      patterns: state.patterns.map((p) => ({ ...p, rule: p.hardline ? p.rule : (rules.get(p.key) ?? 'ask') })),
      custom: b.custom as typeof state.custom,
    };
    return state;
  });
  return {
    client: { request },
    calls,
    hooks,
    /** Someone edited config.yaml on the box. */
    editElsewhere: () => {
      state = { ...state, etag: 'box-edit', custom: [...state.custom, { glob: 'ls*', rule: 'auto' }] };
    },
  };
}

/** Drive the reducer like the screen does. */
function harness(start: RulesState = initialRulesState) {
  let state = start;
  const dispatch = (a: RulesAction) => {
    state = rulesReducer(state, a);
  };
  return { get: () => state, dispatch };
}

describe('wire', () => {
  it('parses the GET shape; HARDLINE is always block; strips etag quotes', () => {
    const d = parseRules(wire({ etag: '"q1"' }))!;
    expect(d.etag).toBe('q1');
    expect(d.mode).toBe('smart');
    expect(d.cronMode).toBe('deny');
    expect(d.patterns.find((p) => p.key === 'fork bomb')).toMatchObject({ hardline: true, rule: 'block' });
    expect(d.custom).toEqual([{ glob: 'git status*', rule: 'auto' }]);
    expect(d.suggestions[0]).toEqual({ key: 'recursive delete', count: 7, days: 30, lastAt: 1_700_000_000 });
  });

  it('drops custom rules other than auto/block and duplicate keys; null without an etag', () => {
    const d = parseRules(
      wire({
        custom: [{ glob: 'a*', rule: 'ask' }, { glob: 'b*', rule: 'block' }, { glob: 'b*', rule: 'auto' }],
        patterns: [{ key: 'x', rule: 'auto' }, { key: 'x', rule: 'block' }, { rule: 'auto' }],
      }),
    )!;
    expect(d.custom).toEqual([{ glob: 'b*', rule: 'block' }]);
    expect(d.patterns).toEqual([{ key: 'x', description: 'x', hardline: false, rule: 'auto' }]);
    expect(parseRules({ ...wire(), etag: undefined })).toBeNull();
    expect(parseRules('nope')).toBeNull();
  });
});

describe('edits and the diff', () => {
  it('builds the exact diff for one category change', () => {
    const d = doc();
    const next = applyEdit(d, desiredOf(d), { type: 'pattern', key: 'recursive delete', rule: 'block' })!;
    const diff = buildDiff(d, next);
    expect(diff).toEqual([{ kind: 'pattern', key: 'recursive delete', label: 'recursive delete', from: 'ask', to: 'block' }]);
    expect(diffText(diff[0])).toBe('recursive delete: Ask → Block');
  });

  it('HARDLINE lock: an edit to a HARDLINE key is refused and never reaches the PUT body', () => {
    const d = doc();
    expect(applyEdit(d, desiredOf(d), { type: 'pattern', key: 'fork bomb', rule: 'auto' })).toBeNull();
    expect(applyEdit(d, desiredOf(d), { type: 'pattern', key: 'unknown', rule: 'auto' })).toBeNull();
    // Even a forged desired state can't put one in the body.
    const forged = { ...desiredOf(d), patterns: { ...desiredOf(d).patterns, 'fork bomb': 'auto' as const } };
    expect(putBody(d, forged).patterns.map((p) => p.key)).not.toContain('fork bomb');
    let s = rulesReducer(initialRulesState, { type: 'loaded', doc: d });
    s = rulesReducer(s, { type: 'propose', edit: { type: 'pattern', key: 'fork bomb', rule: 'auto' } });
    expect(s.phase === 'ready' && s.pending).toBeNull();
  });

  it('no-op edits are refused (same rule)', () => {
    const d = doc();
    expect(applyEdit(d, desiredOf(d), { type: 'pattern', key: 'disk copy', rule: 'auto' })).toBeNull();
    expect(applyEdit(d, desiredOf(d), { type: 'mode', mode: 'smart' })).toBeNull();
  });

  it('custom add / edit / delete and mode each produce their diff lines', () => {
    const d = doc();
    const base = desiredOf(d);
    const added = applyEdit(d, base, { type: 'custom_add', glob: '  npm test*  ', rule: 'auto' })!;
    expect(buildDiff(d, added).map(diffText)).toEqual(['Add “npm test*”: Auto']);
    const edited = applyEdit(d, base, { type: 'custom_edit', from: 'git status*', glob: 'git status*', rule: 'block' })!;
    expect(buildDiff(d, edited).map(diffText)).toEqual(['“git status*”: Auto → Block']);
    const renamed = applyEdit(d, base, { type: 'custom_edit', from: 'git status*', glob: 'git st*', rule: 'auto' })!;
    expect(buildDiff(d, renamed).map(diffText)).toEqual(['Remove “git status*” (was Auto; it goes back to Ask)', 'Add “git st*”: Auto']);
    const deleted = applyEdit(d, base, { type: 'custom_delete', glob: 'git status*' })!;
    expect(buildDiff(d, deleted)).toEqual([{ kind: 'custom_removed', glob: 'git status*', rule: 'auto' }]);
    const manual = applyEdit(d, base, { type: 'mode', mode: 'manual' })!;
    expect(buildDiff(d, manual).map(diffText)).toEqual(['Approval mode: Smart → Manual']);
  });

  it('glob validation: empty, bare *, duplicate, multi-line', () => {
    const c = doc().custom;
    expect(globError('  ', c)).toMatch(/Enter/);
    expect(globError('*', c)).toMatch(/bare \*/);
    expect(globError('**', c)).toMatch(/bare \*/);
    expect(globError('git status*', c)).toMatch(/already/);
    expect(globError('git status*', c, 'git status*')).toBeNull();
    expect(globError('a\nb', c)).toMatch(/One line/);
    expect(applyEdit(doc(), desiredOf(doc()), { type: 'custom_add', glob: '*', rule: 'auto' })).toBeNull();
  });

  it('PUT body = full desired state: ask and HARDLINE left out, mode only when changed', () => {
    const d = doc();
    const next = applyEdit(d, desiredOf(d), { type: 'pattern', key: 'recursive delete', rule: 'block' })!;
    expect(putBody(d, next)).toEqual({
      patterns: [
        { key: 'recursive delete', rule: 'block' },
        { key: 'disk copy', rule: 'auto' },
        { key: 'chmod 777', rule: 'block' },
      ],
      custom: [{ glob: 'git status*', rule: 'auto' }],
    });
    const manual = applyEdit(d, desiredOf(d), { type: 'mode', mode: 'manual' })!;
    expect(putBody(d, manual).mode).toBe('manual');
  });

  it('suggestions: hides dismissed, HARDLINE and already-Auto keys', () => {
    const d = doc();
    expect(visibleSuggestions(d, new Set()).map((s) => s.key)).toEqual(['recursive delete']);
    expect(visibleSuggestions(d, new Set(['recursive delete']))).toEqual([]);
  });
});

describe('reducer', () => {
  it('one pending change at a time; cancel clears it; nothing changes while saving', () => {
    const d = doc();
    let s = rulesReducer(initialRulesState, { type: 'loaded', doc: d });
    s = rulesReducer(s, { type: 'propose', edit: { type: 'pattern', key: 'disk copy', rule: 'ask' } });
    expect(s.phase === 'ready' && s.pending?.diff).toHaveLength(1);
    const again = rulesReducer(s, { type: 'propose', edit: { type: 'pattern', key: 'chmod 777', rule: 'ask' } });
    expect(again).toBe(s);
    s = rulesReducer(s, { type: 'save_start' });
    expect(rulesReducer(s, { type: 'cancel' })).toBe(s);
    const cancelled = rulesReducer(rulesReducer(initialRulesState, { type: 'loaded', doc: d }), { type: 'cancel' });
    expect(cancelled.phase === 'ready' && cancelled.pending).toBeNull();
  });

  it('501 state accepts no edits', () => {
    const s = rulesReducer(initialRulesState, { type: 'unavailable' });
    expect(rulesReducer(s, { type: 'propose', edit: { type: 'mode', mode: 'manual' } })).toEqual({ phase: 'unavailable' });
  });
});

describe('save flow against a fake bridge', () => {
  const ready = async (b: ReturnType<typeof fakeBridge>) => {
    const h = harness();
    await loadRules(new RulesApi(b.client), h.dispatch);
    return h;
  };

  it('PUTs with If-Match of the GET etag and shows the new doc', async () => {
    const b = fakeBridge();
    const h = await ready(b);
    h.dispatch({ type: 'propose', edit: { type: 'pattern', key: 'recursive delete', rule: 'block' } });
    const out = await saveRules(new RulesApi(b.client), h.get(), h.dispatch);
    expect(out?.kind).toBe('saved');
    const put = b.calls.find((c) => c.method === 'PUT')!;
    expect(put.headers).toEqual({ 'If-Match': '"abc123"' });
    expect(put.body).not.toHaveProperty('etag');
    const s = h.get();
    expect(s.phase === 'ready' && s.doc.patterns.find((p) => p.key === 'recursive delete')?.rule).toBe('block');
    expect(s.phase === 'ready' && s.doc.etag).toBe('e2');
    expect(s.phase === 'ready' && s.pending).toBeNull();
  });

  it('409: refetches and says "changed elsewhere"; the stale change is not re-sent', async () => {
    const b = fakeBridge();
    const h = await ready(b);
    b.editElsewhere();
    h.dispatch({ type: 'propose', edit: { type: 'pattern', key: 'disk copy', rule: 'block' } });
    const out = await saveRules(new RulesApi(b.client), h.get(), h.dispatch);
    expect(out?.kind).toBe('conflict');
    const s = h.get();
    expect(s.phase).toBe('ready');
    if (s.phase !== 'ready') return;
    expect(s.notice).toBe(COPY.changedElsewhere);
    expect(s.pending).toBeNull();
    expect(s.doc.etag).toBe('box-edit');
    expect(s.doc.custom.map((c) => c.glob)).toContain('ls*');
    expect(s.doc.patterns.find((p) => p.key === 'disk copy')?.rule).toBe('auto');
    expect(b.calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
    expect(b.calls.map((c) => c.method)).toEqual(['GET', 'PUT', 'GET']);
  });

  it('501 on load: the unavailable state', async () => {
    const b = fakeBridge();
    b.hooks.getStatus = 501;
    const h = await ready(b);
    expect(h.get()).toEqual({ phase: 'unavailable' });
  });

  it('501 on save: switches to the unavailable state', async () => {
    const b = fakeBridge();
    const h = await ready(b);
    b.hooks.putStatus = 501;
    h.dispatch({ type: 'propose', edit: { type: 'mode', mode: 'manual' } });
    await saveRules(new RulesApi(b.client), h.get(), h.dispatch);
    expect(h.get()).toEqual({ phase: 'unavailable' });
  });

  it('423 lock held and 400 validation: keep the doc, say why, report the error', async () => {
    const b = fakeBridge();
    const h = await ready(b);
    const onError = jest.fn();
    b.hooks.putStatus = 423;
    h.dispatch({ type: 'propose', edit: { type: 'mode', mode: 'manual' } });
    await saveRules(new RulesApi(b.client), h.get(), h.dispatch, onError);
    let s = h.get();
    expect(s.phase === 'ready' && s.notice).toBe(COPY.locked);
    expect(s.phase === 'ready' && s.doc.mode).toBe('smart');
    b.hooks.putStatus = 400;
    h.dispatch({ type: 'propose', edit: { type: 'mode', mode: 'manual' } });
    await saveRules(new RulesApi(b.client), h.get(), h.dispatch, onError);
    s = h.get();
    expect(s.phase === 'ready' && s.notice).toMatch(/refused this change: bare \* is not allowed/);
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('network failure: nothing changed', async () => {
    const b = fakeBridge();
    const h = await ready(b);
    b.client.request.mockImplementationOnce(async () => {
      throw new ApiError('Network request failed', null, 'network');
    });
    h.dispatch({ type: 'propose', edit: { type: 'mode', mode: 'manual' } });
    await saveRules(new RulesApi(b.client), h.get(), h.dispatch);
    const s = h.get();
    expect(s.phase === 'ready' && s.notice).toMatch(/Nothing was changed/);
  });

  it('saveRules is a no-op without a pending change', async () => {
    const b = fakeBridge();
    const h = await ready(b);
    expect(await saveRules(new RulesApi(b.client), h.get(), h.dispatch)).toBeNull();
    expect(b.calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
  });
});

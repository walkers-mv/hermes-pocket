import { ApiError } from '../api';
import {
  alwaysAllow,
  APPROVAL_ACTION_COPY,
  approvalActions,
  COMMAND_LIMIT,
  isCommandComplete,
  AlwaysError,
  alwaysEligibility,
  approvalFromCard,
  fetchApprovals,
  parseApprovalList,
  parseTrigger,
  type ApprovalCardModel,
} from '../approvals';
import { parseCard } from '../cards';
import type { Health } from '../protocol';

const AID = 'a'.repeat(32);
const item = (over: Record<string, unknown> = {}) => ({
  approval_id: AID,
  session_id: 's1',
  run_id: 'run_1',
  session_title: 'Frigate keeps dropping',
  command: 'systemctl restart frigate',
  description: 'Restart a service',
  expires_at: 1700000100,
  trigger: { label: 'Ask · service restart', rule: 'ask', pattern_keys: ['systemctl'], smart: false },
  ...over,
});

const health = (admin: boolean | null): Health => ({
  bridge: true,
  upstream: true,
  apiVersion: 1,
  bridgeVersion: null,
  hermesVersion: null,
  upstreamLatencyMs: null,
  user: null,
  profile: null,
  admin,
  commands: null,
  rules: null,
});

const model = (over: Partial<ApprovalCardModel> = {}): ApprovalCardModel => ({
  sessionId: 's1',
  runId: 'run_1',
  approvalId: AID,
  sessionTitle: null,
  command: 'systemctl restart frigate',
  description: '',
  commandComplete: true,
  expiresAt: null,
  trigger: null,
  answered: null,
  ...over,
});

describe('parse', () => {
  it('B2 list → models with trigger; drops items without a bindable id, dedupes', () => {
    const out = parseApprovalList({
      object: 'list',
      bound: true,
      data: [item(), item(), item({ approval_id: 'short' }), item({ approval_id: 'b'.repeat(20), session_id: '../x' }), null],
    });
    expect(out).toEqual([
      {
        sessionId: 's1',
        runId: 'run_1',
        approvalId: AID,
        sessionTitle: 'Frigate keeps dropping',
        command: 'systemctl restart frigate',
        description: 'Restart a service',
        commandComplete: true,
        expiresAt: 1700000100,
        trigger: { label: 'Ask · service restart', rule: 'ask', patternKeys: ['systemctl'], smart: false },
        answered: null,
      },
    ]);
  });

  it('no trigger (bridge without B3) → null; unknown rule → null rule', () => {
    expect(parseApprovalList({ data: [item({ trigger: undefined })] })[0].trigger).toBeNull();
    expect(parseTrigger({ label: 'Smart mode escalated', rule: 'weird', smart: true })).toEqual({
      label: 'Smart mode escalated',
      rule: null,
      patternKeys: [],
      smart: true,
    });
    expect(parseTrigger({})).toBeNull();
  });

  it('a wrong shape throws', () => {
    expect(() => parseApprovalList({ nope: 1 })).toThrow(ApiError);
  });

  it('fetchApprovals: 404/405 → unsupported; other errors propagate', async () => {
    const c = (e: unknown) => ({ request: jest.fn().mockRejectedValue(e) });
    await expect(fetchApprovals(c(new ApiError('Not Found', 404, 'not_found')))).resolves.toBe('unsupported');
    await expect(fetchApprovals(c(new ApiError('x', 405, 'http')))).resolves.toBe('unsupported');
    await expect(fetchApprovals(c(new ApiError('boom', 500, 'http')))).rejects.toThrow('boom');
    const ok = { request: jest.fn().mockResolvedValue({ data: [item()] }) };
    expect(await fetchApprovals(ok)).toHaveLength(1);
    expect(ok.request).toHaveBeenCalledWith('/approvals', expect.anything());
  });
});

describe('approvalFromCard', () => {
  const card = (text: string, approval: Record<string, unknown> = {}) =>
    parseCard({
      id: 'c_ap_1',
      kind: 'approval',
      author: 'bridge',
      expires_at: 1700000200,
      fallback: { text },
      actions: [
        { id: 'once', label: 'Allow once', action: { type: 'approve', approval: 'run_1', approval_id: AID, choice: 'once' } },
        { id: 'deny', label: 'Deny', action: { type: 'approve', approval: 'run_1', approval_id: AID, choice: 'deny' } },
      ],
      ...approval,
    })!;

  it('reads description and command from the bridge fallback text', () => {
    const m = approvalFromCard(
      card('Approval needed: Restart a service — systemctl restart frigate. Answer it in an app that supports approvals; unanswered means denied.'),
      's1',
      'Chat',
    );
    expect(m).toMatchObject({
      sessionId: 's1',
      runId: 'run_1',
      approvalId: AID,
      sessionTitle: 'Chat',
      description: 'Restart a service',
      command: 'systemctl restart frigate',
      expiresAt: 1700000200,
      trigger: null,
    });
  });

  it('the placeholder description "a command" becomes empty when there is a command', () => {
    const m = approvalFromCard(card('Approval needed: a command — rm -rf /tmp/x. Answer it in an app that supports approvals; unanswered means denied.'), 's1', null);
    expect(m).toMatchObject({ description: '', command: 'rm -rf /tmp/x' });
  });

  it('null for a card that is not an answerable approval', () => {
    const plain = parseCard({ id: 'c1', kind: 'custom', author: 'agent', fallback: { text: 'hi' } })!;
    expect(approvalFromCard(plain, 's1', null)).toBeNull();
  });
});

describe('alwaysEligibility', () => {
  it.each([
    ['empty command', model({ command: '  ' }), health(true), 'no_command'],
    ['non-admin', model(), health(false), 'not_admin'],
    ['admin unknown', model(), health(null), 'not_admin'],
    ['health error', model(), 'error' as const, 'not_admin'],
    ['glob star', model({ command: 'rm *.log' }), health(true), 'unsafe_command'],
    ['question mark', model({ command: 'ls ?' }), health(true), 'unsafe_command'],
    ['brackets', model({ command: 'ls [ab]' }), health(true), 'unsafe_command'],
    ['newline', model({ command: 'echo a\nrm -rf /' }), health(true), 'unsafe_command'],
  ])('%s → %s', (_n, m, h, reason) => {
    expect(alwaysEligibility(m, h)).toEqual({ ok: false, reason });
  });

  it('rules unavailable (501/403 seen) → rules_unavailable', () => {
    expect(alwaysEligibility(model(), health(true), 'unavailable')).toEqual({ ok: false, reason: 'rules_unavailable' });
  });

  it('admin + safe command → ok with the exact command as glob', () => {
    expect(alwaysEligibility(model({ command: ' systemctl restart frigate ' }), health(true))).toEqual({ ok: true, glob: 'systemctl restart frigate' });
  });
});

describe('alwaysAllow', () => {
  const rules = (etag = 'e1', custom: { glob: string; rule: string }[] = []) => ({
    mode: 'manual',
    cron_mode: null,
    etag,
    patterns: [{ key: 'systemctl', description: 'service control', hardline: false, rule: 'ask' }],
    custom,
    suggestions: [],
  });

  function server(handlers: ((path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => unknown)[]) {
    const calls: { path: string; method: string; body?: unknown; headers?: Record<string, string> }[] = [];
    let i = 0;
    const request = jest.fn(async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
      calls.push({ path, method: init.method ?? 'GET', body: init.body, headers: init.headers });
      const h = handlers[i++];
      if (!h) throw new Error(`unexpected ${path}`);
      return h(path, init);
    });
    return { request, calls };
  }

  it('GET rules → PUT with the new custom Auto rule and If-Match → POST once', async () => {
    const s = server([() => rules('e1'), () => rules('e2', [{ glob: 'systemctl restart frigate', rule: 'auto' }]), () => null]);
    await alwaysAllow(s, model(), { etag: 'e1' });
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /approval-rules',
      'PUT /approval-rules',
      'POST /sessions/s1/runs/run_1/approval',
    ]);
    expect(s.calls[1].headers).toEqual({ 'If-Match': '"e1"' });
    expect(s.calls[1].body).toEqual({ patterns: [], custom: [{ glob: 'systemctl restart frigate', rule: 'auto' }] });
    expect(s.calls[2].body).toEqual({ choice: 'once', approval_id: AID });
  });

  it('never sends "always" (or anything but once) to the run route', async () => {
    const s = server([() => rules(), () => rules(), () => null]);
    await alwaysAllow(s, model());
    const runCalls = s.calls.filter((c) => c.path.includes('/runs/'));
    expect(runCalls.map((c) => (c.body as { choice: string }).choice)).toEqual(['once']);
  });

  it('rules moved since the sheet (etag differs) → rules_changed with the fresh doc, nothing written', async () => {
    const s = server([() => rules('e9')]);
    const err = await alwaysAllow(s, model(), { etag: 'e1' }).catch((e) => e);
    expect(err).toBeInstanceOf(AlwaysError);
    expect(err.reason).toBe('rules_changed');
    expect(err.doc.etag).toBe('e9');
    expect(s.calls).toHaveLength(1);
  });

  it('PUT 409 → re-fetch, rules_changed, no approval sent', async () => {
    const s = server([
      () => rules('e1'),
      () => {
        throw new ApiError('changed', 409, 'http');
      },
      () => rules('e3'),
    ]);
    const err = await alwaysAllow(s, model(), { etag: 'e1' }).catch((e) => e);
    expect(err.reason).toBe('rules_changed');
    expect(err.doc.etag).toBe('e3');
    expect(s.calls.some((c) => c.path.includes('/runs/'))).toBe(false);
  });

  it.each([501, 403])('GET %s → rules_unavailable, no approval sent', async (status) => {
    const s = server([
      () => {
        throw new ApiError('no', status, status === 403 ? 'unauthorized' : 'http');
      },
    ]);
    const err = await alwaysAllow(s, model()).catch((e) => e);
    expect(err.reason).toBe('rules_unavailable');
    expect(s.calls).toHaveLength(1);
  });

  it('PUT 501 → rules_unavailable', async () => {
    const s = server([
      () => rules(),
      () => {
        throw new ApiError('no', 501, 'http');
      },
    ]);
    expect((await alwaysAllow(s, model()).catch((e) => e)).reason).toBe('rules_unavailable');
  });

  it('an existing Auto rule skips the PUT; an existing Block rule refuses', async () => {
    const s = server([() => rules('e1', [{ glob: 'systemctl restart frigate', rule: 'auto' }]), () => null]);
    await alwaysAllow(s, model());
    expect(s.calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    const b = server([() => rules('e1', [{ glob: 'systemctl restart frigate', rule: 'block' }])]);
    expect((await alwaysAllow(b, model()).catch((e) => e)).reason).toBe('not_eligible');
  });

  it('an unsafe command is refused before any request', async () => {
    const s = server([]);
    expect((await alwaysAllow(s, model({ command: 'rm -rf *' })).catch((e) => e)).reason).toBe('not_eligible');
    expect(s.calls).toHaveLength(0);
  });

  it('409 approval_stale on the answer propagates as an ApiError (the rule stays)', async () => {
    const s = server([
      () => rules(),
      () => rules(),
      () => {
        throw new ApiError('stale', 409, 'http', { code: 'approval_stale' });
      },
    ]);
    const err = await alwaysAllow(s, model()).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.serverCode).toBe('approval_stale');
  });
});

// ------------------------------------------------------------------ F1/F2 completeness

describe('command completeness (F2)', () => {
  const long = (n: number) => 'x'.repeat(n);
  it.each([
    ['bridge says complete', true, 'ls -la', true],
    ['bridge says incomplete', false, 'ls -la', false],
    ['bridge says complete but empty', true, '', false],
    ['bridge says complete but whitespace', true, '   ', false],
    ['junk flag', 'yes', 'ls', false],
    ['older bridge, short', undefined, 'ls', true],
    ['older bridge, just below the limit', undefined, long(COMMAND_LIMIT - 1), true],
    ['older bridge, at the limit (may be cut)', undefined, long(COMMAND_LIMIT), false],
    ['older bridge, above the limit', undefined, long(COMMAND_LIMIT + 1), false],
    ['older bridge, empty', undefined, '', false],
    ['bridge says complete, long', true, long(COMMAND_LIMIT + 10), true],
  ])('%s', (_n, flag, cmd, want) => {
    expect(isCommandComplete(flag, cmd as string)).toBe(want);
  });

  it('B2 items read command_complete', () => {
    expect(parseApprovalList({ data: [item({ command_complete: false })] })[0].commandComplete).toBe(false);
    expect(parseApprovalList({ data: [item({ command_complete: true, command: '' })] })[0].commandComplete).toBe(false);
    expect(parseApprovalList({ data: [item({ command: '', description: 'Update the app' })] })[0].commandComplete).toBe(false);
  });

  const base = (approval: Record<string, unknown>, text = 'Approval needed: x') =>
    parseCard({
      id: 'c_ap_2',
      kind: 'approval',
      author: 'bridge',
      fallback: { text },
      approval,
      actions: [{ id: 'once', label: 'Allow once', action: { type: 'approve', approval: 'run_1', approval_id: AID, choice: 'once' } }],
    })!;

  it('a command rebuilt from fallback text is display-only, even when it looks complete', () => {
    const m = approvalFromCard(
      base({}, 'Approval needed: Update — then restart — systemctl restart frigate. Answer it in an app that supports approvals; unanswered means denied.'),
      's1',
      null,
    )!;
    expect(m.command).toBe('then restart — systemctl restart frigate');
    expect(m.commandComplete).toBe(false);
  });

  it('a structured card command follows the same rule (flag, else the fail-closed length check)', () => {
    const card = base({ command: 'ls', description: '' });
    // cards.ts keeps command/description; with no flag, a short command is complete.
    expect(approvalFromCard(card, 's1', null)!.commandComplete).toBe(true);
    const flagged = { ...card, approval: { ...card.approval!, commandComplete: false } } as typeof card;
    expect(approvalFromCard(flagged, 's1', null)!.commandComplete).toBe(false);
    const raw = { ...card, approval: { ...card.approval!, command_complete: false } } as typeof card;
    expect(approvalFromCard(raw, 's1', null)!.commandComplete).toBe(false);
  });
});

describe('approvalActions (F1: the one rule)', () => {
  const ok = { canAnswer: true, health: health(false) };
  it.each([
    ['valid command', model(), { once: true, deny: true }],
    ['description only', model({ command: '', description: 'Update the application', commandComplete: false }), { once: false, deny: true }],
    ['whitespace command', model({ command: '   ', commandComplete: true }), { once: false, deny: true }],
    ['missing command', model({ command: '', commandComplete: false }), { once: false, deny: true }],
    ['truncated command', model({ command: 'x'.repeat(COMMAND_LIMIT), commandComplete: false }), { once: false, deny: true }],
    ['fallback-derived', model({ commandComplete: false }), { once: false, deny: true }],
  ])('%s', (_n, m, want) => {
    const a = approvalActions(m, ok);
    expect({ once: a.once, deny: a.deny }).toEqual(want);
    expect(a.reason).toBe(want.once ? null : APPROVAL_ACTION_COPY.incomplete);
  });

  it('nothing while it can’t be answered; nothing at all when unbound', () => {
    expect(approvalActions(model(), { canAnswer: false, health: health(false) })).toMatchObject({ once: false, deny: false, always: false });
    const unbound = { ...health(true), approvals: { bound: false, reason: null } };
    expect(approvalActions(model(), { canAnswer: true, health: unbound })).toEqual({
      once: false,
      deny: false,
      always: false,
      reason: APPROVAL_ACTION_COPY.unbound,
    });
    expect(approvalActions(model({ approvalId: 'short' }), ok).deny).toBe(false);
  });

  it('Always needs admin and a complete, safe command', () => {
    expect(approvalActions(model(), { canAnswer: true, health: health(true) }).always).toBe(true);
    expect(approvalActions(model(), { canAnswer: true, health: health(false) }).always).toBe(false);
    expect(approvalActions(model({ commandComplete: false }), { canAnswer: true, health: health(true) }).always).toBe(false);
    expect(alwaysEligibility(model({ commandComplete: false }), health(true))).toEqual({ ok: false, reason: 'incomplete_command' });
  });

  it('alwaysAllow refuses an incomplete command before any request', async () => {
    const request = jest.fn();
    const err = await alwaysAllow({ request }, model({ commandComplete: false })).catch((e) => e);
    expect(err).toBeInstanceOf(AlwaysError);
    expect(err.reason).toBe('not_eligible');
    expect(request).not.toHaveBeenCalled();
  });
});

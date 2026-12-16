/** W2-A1 chat surface: meter, tool scope, approval card states, action availability, trace, read aloud, durations. */
import { ApiError } from '../api';
import { appCapsHeader, parseCard, type Card } from '../cards';
import { chatReducer, initialChat, type ChatItem, type ChatState } from '../chat';
import {
  answerFor,
  approvalButtons,
  chatApprovalView,
  cleanSkillName,
  lastAssistantId,
  messageActions,
  meterView,
  parseContext,
  parseToolsets,
  parseTrace,
  postApproval,
  speakableText,
  speechChunks,
  toolsetBadges,
} from '../chatSurface';
import { approvalOutcome } from '../inbox';
import { parseStreamEvent } from '../protocol';
import { formatDuration, toolDurationMs } from '../tools';

// ------------------------------------------------------------ approval cards

const AP1 = '0123456789abcdef0123456789abcdef';
const AP2 = 'fedcba9876543210fedcba9876543210';
const act = (choice: string, approvalId: string | null = AP1) => ({
  type: 'approve',
  approval: 'run_abc',
  ...(approvalId ? { approval_id: approvalId } : {}),
  choice,
});

/** What the bridge sends for an approval.request (cards/model.py approval_card → deliver). */
const approvalWire = (over: Record<string, unknown> = {}) => ({
  v: 1,
  id: 'c_ap_0123456789abcd',
  kind: 'approval',
  author: 'bridge',
  tone: 'warn',
  title: 'Approval needed',
  body: [{ type: 'text', text: 'Delete a folder', style: 'body' }],
  actions: [
    { id: 'once', label: 'Allow once', style: 'primary', action: act('once') },
    { id: 'session', label: 'Allow for this chat', style: 'secondary', action: act('session') },
    { id: 'always', label: 'Always', style: 'secondary', action: act('always') },
    { id: 'deny', label: 'Deny', style: 'danger', action: act('deny') },
  ],
  text: 'Approval needed: Delete a folder — rm -rf x. Answer it in an app that supports approvals; unanswered means denied.',
  render: { url: '/c/tok/', expires_at: 1, height: 180 },
  ...over,
});

describe('approval cards', () => {
  it('the app declares approve in X-Hermes-App', () => {
    expect(appCapsHeader('1.6.0')).toMatch(/actions=[^;]*\bapprove\b/);
  });

  it('a bridge approval card keeps only once and deny: never session or always', () => {
    const c = parseCard(approvalWire())!;
    expect(c.approval).toEqual({ runId: 'run_abc', approvalId: AP1, expiresAt: null, trigger: null });
    expect(c.buttons.map((b) => b.id)).toEqual(['once', 'deny']);
    expect(approvalButtons(c)).toEqual([
      { id: 'once', label: 'Approve once', choice: 'once' },
      { id: 'deny', label: 'Deny', choice: 'deny' },
    ]);
  });

  it('an agent-authored card can never carry approve', () => {
    const c = parseCard(approvalWire({ author: 'agent' }))!;
    expect(c.approval).toBeNull();
    expect(c.buttons).toEqual([]);
    const other = parseCard(approvalWire({ kind: 'custom' }))!;
    expect(other.approval).toBeNull();
    expect(other.buttons).toEqual([]);
  });

  it('reads an expiry when the bridge sends one', () => {
    expect(parseCard(approvalWire({ expires_at: 1000 }))!.approval!.expiresAt).toBe(1000);
    expect(parseCard(approvalWire({ approval: { expires_at: 2000 } }))!.approval!.expiresAt).toBe(2000);
  });

  it('refuses a malformed run id', () => {
    const bad = approvalWire({
      actions: [{ id: 'once', label: 'x', action: { type: 'approve', approval: '../../x', choice: 'once' } }],
    });
    expect(parseCard(bad)!.approval).toBeNull();
  });

  const card = parseCard(approvalWire())!;
  const base = { local: { phase: 'idle' } as const, answer: undefined, runLive: true, nowSec: 0 };

  it('pending while the run is live and nothing is answered', () => {
    expect(chatApprovalView(card, base)).toEqual({ status: 'pending', secondsLeft: null, error: null });
  });

  it('sending → resolved (approved once / denied) from this phone', () => {
    expect(chatApprovalView(card, { ...base, local: { phase: 'sending', choice: 'once' } }).status).toBe('sending');
    expect(chatApprovalView(card, { ...base, local: approvalOutcome('once', null) })).toEqual({ status: 'resolved', choice: 'once' });
    expect(chatApprovalView(card, { ...base, local: approvalOutcome('deny', null), runLive: false })).toEqual({
      status: 'resolved',
      choice: 'deny',
    });
  });

  it('resolved by an approval.responded from anywhere; a session/always answer elsewhere is "answered"', () => {
    expect(chatApprovalView(card, { ...base, answer: 'deny' })).toEqual({ status: 'resolved', choice: 'deny' });
    expect(chatApprovalView(card, { ...base, answer: 'session' })).toEqual({ status: 'resolved', choice: null });
  });

  it('expired when the run ends unanswered, or its deadline passes', () => {
    expect(chatApprovalView(card, { ...base, runLive: false })).toEqual({ status: 'expired' });
    const timed = parseCard(approvalWire({ expires_at: 100 }))!;
    expect(chatApprovalView(timed, { ...base, nowSec: 40 })).toMatchObject({ status: 'pending', secondsLeft: 60 });
    expect(chatApprovalView(timed, { ...base, nowSec: 100 })).toEqual({ status: 'expired' });
  });

  it('closed when the route says nothing is pending (409 approval_not_active)', () => {
    const gone = approvalOutcome('once', new ApiError('x', 409, 'http', { code: 'approval_not_active' }));
    expect(chatApprovalView(card, { ...base, local: gone })).toEqual({ status: 'closed' });
  });

  it('a network failure stays pending with an error, so it can be retried', () => {
    const v = chatApprovalView(card, { ...base, local: approvalOutcome('once', new ApiError('x', null, 'network')) });
    expect(v).toMatchObject({ status: 'pending', error: expect.stringMatching(/reach/) });
  });

  it('R1: an approve button without an approval_id is dropped (nothing can be answered blind)', () => {
    const unbound = parseCard(approvalWire({ actions: [{ id: 'once', label: 'Allow once', action: act('once', null) }] }))!;
    expect(unbound.approval).toBeNull();
    expect(unbound.buttons).toEqual([]);
    const bad = parseCard(approvalWire({ actions: [{ id: 'once', label: 'x', action: act('once', 'short') }] }))!;
    expect(bad.approval).toBeNull();
    // Buttons for two different approvals on one card: none of them is trusted.
    const mixed = parseCard(
      approvalWire({
        actions: [
          { id: 'once', label: 'Allow once', action: act('once', AP1) },
          { id: 'deny', label: 'Deny', action: act('deny', AP2) },
        ],
      }),
    )!;
    expect(mixed.approval).toBeNull();
    expect(approvalButtons(mixed)).toEqual([]);
  });

  it('R1: matches approval.responded to cards by approval_id, never by order', () => {
    const second = parseCard(
      approvalWire({ id: 'c_ap_second0000000', actions: [{ id: 'once', label: 'Allow once', action: act('once', AP2) }] }),
    )!;
    const all: Card[] = [card, second];
    // The NEWER approval was answered first: only its card is resolved.
    expect(answerFor(card, all, { run_abc: ['once'] }, { [AP2]: 'once' })).toBeUndefined();
    expect(answerFor(second, all, { run_abc: ['once'] }, { [AP2]: 'once' })).toBe('once');
    // An answer without an id (another client, oldest-first) marks no bound card.
    expect(answerFor(card, all, { run_abc: ['once'] }, {})).toBeUndefined();
  });

  it('posts only once or deny, with the tapped card’s approval_id', async () => {
    const request = jest.fn(async () => ({}));
    await postApproval({ request }, 's 1', 'run_abc', AP2, 'once');
    expect(request).toHaveBeenCalledWith('/sessions/s%201/runs/run_abc/approval', {
      method: 'POST',
      body: { choice: 'once', approval_id: AP2 },
    });
    await expect(postApproval({ request }, 's1', 'r', AP1, 'always' as never)).rejects.toThrow(/unsupported/);
    await expect(postApproval({ request }, 's1', 'r', AP1, 'session' as never)).rejects.toThrow(/unsupported/);
    await expect(postApproval({ request }, 's1', 'r', '', 'once')).rejects.toThrow(/approval id/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('the reducer records approval.responded per run and by approval_id', () => {
    const ev = parseStreamEvent('approval.responded', JSON.stringify({ run_id: 'run_abc', seq: 7, choice: 'once', approval_id: AP1 }))!;
    expect(ev).toEqual({ kind: 'approval.responded', runId: 'run_abc', seq: 7, choice: 'once', approvalId: AP1 });
    const s = chatReducer({ ...initialChat, busy: true, runId: 'run_abc' }, { type: 'event', event: ev });
    expect(s.approvalAnswers).toEqual({ run_abc: ['once'] });
    expect(s.approvalAnswersById).toEqual({ [AP1]: 'once' });
    expect(s.lastSeq).toBe(7);
  });
});

// ------------------------------------------------------------ durations

describe('tool timeline durations', () => {
  const started = (seq: number, ts: number) =>
    parseStreamEvent('tool.started', JSON.stringify({ run_id: 'r', seq, message_id: 'm', tool_name: 'terminal', preview: 'ls', ts }))!;
  const completed = (seq: number, ts: number, duration?: number) =>
    parseStreamEvent('tool.completed', JSON.stringify({ run_id: 'r', seq, message_id: 'm', tool_name: 'terminal', ts, duration }))!;
  const run = (...events: ReturnType<typeof parseStreamEvent>[]): ChatState =>
    events.reduce<ChatState>((s, e) => chatReducer(s, { type: 'event', event: e! }), {
      ...initialChat,
      busy: true,
      runId: 'r',
    });

  it('from tool.started → tool.completed timestamps', () => {
    const s = run(started(1, 100), completed(2, 103.25));
    const t = s.items[0].tools[0];
    expect(toolDurationMs(t)).toBe(3250);
    expect(formatDuration(toolDurationMs(t)!)).toBe('3.2s');
  });

  it('prefers Hermes’s own duration (seconds) when tool.completed carries one', () => {
    expect(completed(2, 110, 1.234)).toMatchObject({ duration: 1.234 });
    const s = run(started(1, 100), completed(2, 110, 1.234));
    expect(toolDurationMs(s.items[0].tools[0])).toBe(1234);
  });

  it('running tools have no duration yet', () => {
    expect(toolDurationMs(run(started(1, 100)).items[0].tools[0])).toBeNull();
  });
});

// ------------------------------------------------------------ meter

describe('context meter', () => {
  it('parses the bridge shape, null fields allowed', () => {
    expect(parseContext({ used_tokens: 5000, context_window: 100000, percent: 5, model: 'm' })).toEqual({
      usedTokens: 5000,
      contextWindow: 100000,
      percent: 5,
      model: 'm',
    });
    expect(parseContext({ used_tokens: null, context_window: null, percent: null, model: null })).toEqual({
      usedTokens: null,
      contextWindow: null,
      percent: null,
      model: null,
    });
  });

  it('hidden when null or unknown', () => {
    expect(meterView(null)).toBeNull();
    expect(meterView(parseContext({}))).toBeNull();
    expect(meterView(parseContext({ used_tokens: 10, context_window: null, percent: null }))).toBeNull();
    expect(meterView(parseContext({ used_tokens: 10, context_window: 0 }))).toBeNull();
  });

  it('uses the bridge percent, else used / window; rounds and clamps', () => {
    expect(meterView(parseContext({ percent: 41.6 }))!.label).toBe('42%');
    expect(meterView(parseContext({ used_tokens: 25_000, context_window: 100_000 }))!.percent).toBe(25);
    expect(meterView(parseContext({ percent: 130 }))!.percent).toBe(100);
    expect(meterView(parseContext({ percent: -3 }))!.percent).toBe(0);
  });

  it('levels: ok < 70 ≤ warn < 90 ≤ high', () => {
    expect(meterView(parseContext({ percent: 69 }))!.level).toBe('ok');
    expect(meterView(parseContext({ percent: 70 }))!.level).toBe('warn');
    expect(meterView(parseContext({ percent: 90 }))!.level).toBe('high');
  });

  it('a11y names the tokens when known', () => {
    expect(meterView(parseContext({ percent: 50, used_tokens: 64_000, context_window: 128_000 }))!.a11y).toBe(
      'Context 50% full (64k of 128k tokens)',
    );
  });
});

// ------------------------------------------------------------ tool scope

describe('tool scope badges', () => {
  const wire = {
    data: [
      { name: 'terminal', label: 'Terminal', description: 'Shell', enabled: true },
      { name: 'web', label: 'Web', enabled: true },
      { name: 'browser', label: 'Browser', enabled: false },
      { name: 'memory', label: '', enabled: true },
      { name: 'ha', label: 'Home', enabled: true },
      { label: 'no name', enabled: true },
    ],
  };

  it('parses {data: [...]} (W2-B, normalized from /v1/toolsets)', () => {
    const t = parseToolsets(wire);
    expect(t.map((x) => x.name)).toEqual(['terminal', 'web', 'browser', 'memory', 'ha']);
    expect(t[3].label).toBe('memory'); // empty label falls back to name
    expect(t[2].enabled).toBe(false);
  });

  it('badges: enabled only, first three, then +N', () => {
    expect(toolsetBadges(parseToolsets(wire))).toEqual({ shown: ['Terminal', 'Web', 'memory'], more: 1, enabled: 4 });
    expect(toolsetBadges([])).toEqual({ shown: [], more: 0, enabled: 0 });
  });
});

// ------------------------------------------------------------ message actions

describe('message actions per role', () => {
  const user = (over: Partial<ChatItem> = {}): ChatItem => ({ id: '3', role: 'user', content: 'hi', status: 'sent', tools: [], ...over });
  const reply = (over: Partial<ChatItem> = {}): ChatItem => ({ id: '4', role: 'assistant', content: 'yo', status: 'done', tools: [], ...over });
  const ctx = { busy: false, isLastAssistant: true, canBranch: true, canRetry: true };

  it('user message: copy, select, share, read aloud, edit, branch, remember, skill — no regenerate or trace', () => {
    expect(messageActions(user(), ctx)).toEqual(['copy', 'select', 'share', 'speak', 'edit', 'branch', 'remember', 'save_skill']);
  });

  it('last reply: regenerate + trace; no edit or branch', () => {
    expect(messageActions(reply(), ctx)).toEqual(['copy', 'select', 'share', 'speak', 'regenerate', 'remember', 'save_skill', 'trace']);
  });

  it('an older reply cannot be regenerated (retry replaces only the last exchange)', () => {
    expect(messageActions(reply(), { ...ctx, isLastAssistant: false })).not.toContain('regenerate');
    expect(messageActions(reply(), { ...ctx, canRetry: false })).not.toContain('regenerate');
  });

  it('while a reply runs: nothing that starts a turn', () => {
    const busy = { ...ctx, busy: true };
    expect(messageActions(user(), busy)).toEqual(['copy', 'select', 'share', 'speak', 'branch']);
    expect(messageActions(reply(), busy)).toEqual(['copy', 'select', 'share', 'speak', 'trace']);
  });

  it('a live (not yet in history) id: only local actions', () => {
    expect(messageActions(user({ id: 'local_x' }), ctx)).toEqual(['copy', 'select', 'share', 'speak']);
    expect(messageActions(reply({ id: 'msg_live' }), ctx)).toEqual(['copy', 'select', 'share', 'speak', 'regenerate']);
  });

  it('unsettled messages offer nothing; branch hidden when the bridge lacks it', () => {
    expect(messageActions(user({ status: 'sending' }), ctx)).toEqual([]);
    expect(messageActions(reply({ status: 'streaming' }), ctx)).toEqual([]);
    expect(messageActions(user(), { ...ctx, canBranch: false })).not.toContain('branch');
  });

  it('a tool-only reply with no text still has its trace', () => {
    expect(messageActions(reply({ content: '' }), ctx)).toEqual(['regenerate', 'trace']);
  });

  it('lastAssistantId', () => {
    expect(lastAssistantId([user(), reply(), user({ id: '5' })])).toBe('4');
    expect(lastAssistantId([user()])).toBeNull();
  });

  it('skill names', () => {
    expect(cleanSkillName('  ')).toBe('');
    expect(cleanSkillName(' deploy-notes ')).toBe('deploy-notes');
    expect(cleanSkillName('../etc')).toBeNull();
    expect(cleanSkillName('x'.repeat(65))).toBeNull();
  });
});

// ------------------------------------------------------------ trace

describe('trace', () => {
  const raw = {
    data: [
      { id: 1, role: 'user', content: 'old' },
      { id: 2, role: 'assistant', content: 'old reply' },
      { id: 3, role: 'user', content: 'list files' },
      {
        id: 4,
        role: 'assistant',
        content: '',
        reasoning: 'I should run ls.',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'terminal', arguments: '{"command":"ls"}' } }],
      },
      { id: 5, role: 'tool', content: 'a.txt\nb.txt', tool_name: 'terminal', tool_call_id: 'call_1' },
      { id: 6, role: 'assistant', content: 'Two files.', reasoning_content: 'Summarise.' },
      { id: 7, role: 'user', content: 'next' },
    ],
  };

  it('collects reasoning, calls (with args), results and the reply since the previous user message', () => {
    expect(parseTrace(raw, '6')).toEqual([
      { kind: 'reasoning', text: 'I should run ls.' },
      { kind: 'call', name: 'terminal', args: '{\n  "command": "ls"\n}', id: 'call_1' },
      { kind: 'result', name: 'terminal', text: 'a.txt\nb.txt', truncated: false, callId: 'call_1' },
      { kind: 'reasoning', text: 'Summarise.' },
      { kind: 'reply', text: 'Two files.' },
    ]);
  });

  it('unknown message → empty; long results are cut', () => {
    expect(parseTrace(raw, '99')).toEqual([]);
    const big = { data: [{ id: 1, role: 'user', content: 'q' }, { id: 2, role: 'tool', content: 'x'.repeat(5000) }, { id: 3, role: 'assistant', content: 'a' }] };
    const r = parseTrace(big, '3').find((e) => e.kind === 'result');
    expect(r).toMatchObject({ truncated: true });
  });
});

// ------------------------------------------------------------ read aloud

describe('read aloud', () => {
  it('speaks text, not markdown', () => {
    expect(speakableText('# Title\n**bold** and [a link](http://x) `code`\n```js\nx()\n```\n- item')).toBe(
      'Title\nbold and a link code\n (code block) \nitem',
    );
  });

  it('chunks under the platform cap at sentence or word boundaries', () => {
    const text = 'One two three. Four five six. Seven eight nine.';
    const chunks = speechChunks(text, 20);
    expect(chunks.every((c) => c.length <= 20)).toBe(true);
    expect(chunks.join(' ')).toBe(text);
    expect(speechChunks('short', 4000)).toEqual(['short']);
    expect(speechChunks('', 4000)).toEqual([]);
    expect(speechChunks('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
  });
});

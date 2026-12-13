import {
  parseHealth,
  parseMessageList,
  parsePairResponse,
  parseSessionList,
  parseStreamEvent,
} from '../protocol';

describe('protocol', () => {
  it('parses a Hermes session list passthrough', () => {
    const { sessions, hasMore } = parseSessionList({
      object: 'list',
      data: [
        { id: 's1', title: 'Hi', source: 'api_server', message_count: 3, started_at: 10, last_active: 20, preview: 'p' },
        { title: 'no id' },
      ],
      has_more: true,
    });
    expect(hasMore).toBe(true);
    expect(sessions).toEqual([
      { id: 's1', title: 'Hi', preview: 'p', source: 'api_server', messageCount: 3, startedAt: 10, lastActive: 20 },
    ]);
  });

  it('parses messages, flattening content parts and dropping unknown roles', () => {
    const msgs = parseMessageList({
      data: [
        { id: 1, role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] },
        { id: 2, role: 'assistant', content: 'x', timestamp: 5 },
        { id: 3, role: 'weird', content: 'nope' },
      ],
    });
    expect(msgs.map((m) => [m.id, m.role, m.content])).toEqual([
      ['1', 'user', 'ab'],
      ['2', 'assistant', 'x'],
    ]);
  });

  it('accepts several pair-response token field names', () => {
    expect(parsePairResponse({ token: 't' })).toEqual({ token: 't', user: null, deviceId: null });
    expect(parsePairResponse({ device_token: 't', user: { name: 'alice' } })).toEqual({ token: 't', user: 'alice', deviceId: null });
    // Live bridge shape: {token, device_id: int, user: str}
    expect(parsePairResponse({ token: 't', device_id: 7, user: 'alice' })).toEqual({ token: 't', user: 'alice', deviceId: '7' });
    expect(parsePairResponse({})).toBeNull();
  });

  it('reads upstream health in several shapes', () => {
    expect(parseHealth({ upstream: 'ok' }).upstream).toBe(true);
    expect(parseHealth({ upstream: { reachable: false } }).upstream).toBe(false);
    expect(parseHealth({ hermes: { status: 'down' } }).upstream).toBe(false);
    expect(parseHealth({}).upstream).toBeNull();
  });

  it('reads the live bridge /health detail for Settings', () => {
    const h = parseHealth({
      status: 'ok',
      bridge: { version: '0.1.0' },
      upstream: { reachable: true, status_code: 200, version: '0.19.0', latency_ms: 4.2 },
      user: 'alice',
      profile: 'default',
    });
    expect(h).toMatchObject({
      upstream: true,
      bridgeVersion: '0.1.0',
      hermesVersion: '0.19.0',
      upstreamLatencyMs: 4.2,
      user: 'alice',
      profile: 'default',
    });
  });

  describe('stream events (Hermes names, bridge passthrough)', () => {
    const base = { session_id: 's', run_id: 'r1', ts: 1 };
    it('maps assistant.delta', () => {
      expect(parseStreamEvent('assistant.delta', JSON.stringify({ ...base, seq: 3, message_id: 'm', delta: 'he' }))).toEqual({
        kind: 'delta',
        runId: 'r1',
        seq: 3,
        messageId: 'm',
        text: 'he',
      });
    });
    it('maps message.started using the nested message id', () => {
      expect(parseStreamEvent('message.started', JSON.stringify({ ...base, seq: 2, message: { id: 'm', role: 'assistant' } }))).toEqual({
        kind: 'message.started',
        runId: 'r1',
        seq: 2,
        messageId: 'm',
      });
    });
    it('maps tool lifecycle', () => {
      const ev = parseStreamEvent('tool.failed', JSON.stringify({ ...base, seq: 4, message_id: 'm', tool_name: 'terminal', preview: 'ls' }));
      expect(ev).toMatchObject({ kind: 'tool', status: 'failed', toolName: 'terminal', preview: 'ls' });
    });
    it('maps completion, error and done', () => {
      expect(parseStreamEvent('assistant.completed', JSON.stringify({ ...base, seq: 9, message_id: 'm', content: 'full' }))).toMatchObject({
        kind: 'message.done',
        content: 'full',
      });
      expect(parseStreamEvent('error', JSON.stringify({ ...base, seq: 10, message: 'boom' }))).toMatchObject({ kind: 'error', message: 'boom' });
      expect(parseStreamEvent('done', '{}')).toEqual({ kind: 'end' });
    });
    it('ignores unknown events and bad JSON safely', () => {
      expect(parseStreamEvent('something.new', '{}')).toBeNull();
      expect(parseStreamEvent('assistant.delta', 'not json')).toMatchObject({ kind: 'delta', text: '' });
    });
  });

  it('also accepts the PRD envelope', () => {
    const ev = parseStreamEvent('message', JSON.stringify({ type: 'message.delta', session: 's', message: 'm', seq: 17, data: { text: 'x' } }));
    expect(ev).toEqual({ kind: 'delta', runId: null, seq: 17, messageId: 'm', text: 'x' });
  });
});

describe('api version', () => {
  it('reads api_version from /health', () => {
    expect(parseHealth({ api_version: 1 }).apiVersion).toBe(1);
    expect(parseHealth({ api_version: '2.3' }).apiVersion).toBe(2);
    expect(parseHealth({}).apiVersion).toBeNull();
  });
});

describe('HARDEN R1: /health rules', () => {
  it('parses {enforced, state, reason, deny_rules}; missing or malformed → null', () => {
    expect(parseHealth({ rules: { enforced: false, state: 'not_enforced', reason: 'r', deny_rules: 2 } }).rules).toEqual({
      enforced: false, state: 'not_enforced', reason: 'r', denyRules: 2,
    });
    expect(parseHealth({ rules: { enforced: null, state: 'unknown', reason: 'x', deny_rules: null } }).rules?.enforced).toBeNull();
    expect(parseHealth({}).rules).toBeNull();
    expect(parseHealth({ rules: 'yes' }).rules).toBeNull();
    expect(parseHealth({ rules: { state: 'x' } }).rules).toBeNull();
    expect(parseHealth({ rules: { enforced: 'no' } }).rules?.enforced).toBeNull(); // not a definite false
  });
});

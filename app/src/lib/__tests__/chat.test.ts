import { chatReducer, initialChat, type ChatState, type ChatAction } from '../chat';
import { parseMessageList, parseStreamEvent } from '../protocol';

const ev = (name: string, data: object): ChatAction => {
  const event = parseStreamEvent(name, JSON.stringify(data));
  if (!event) throw new Error(`unparsed ${name}`);
  return { type: 'event', event };
};
const run = (actions: ChatAction[], start: ChatState = initialChat) => actions.reduce(chatReducer, start);

const r = { session_id: 's', run_id: 'r1' };
const streamed = [
  { type: 'send', localId: 'u1', text: 'hello', queued: false } as ChatAction,
  { type: 'sending', localId: 'u1' } as ChatAction,
  ev('run.started', { ...r, seq: 1 }),
  ev('message.started', { ...r, seq: 2, message: { id: 'm1' } }),
  ev('assistant.delta', { ...r, seq: 3, message_id: 'm1', delta: 'Hel' }),
  ev('assistant.delta', { ...r, seq: 4, message_id: 'm1', delta: 'lo!' }),
];

describe('chatReducer', () => {
  it('streams deltas into one assistant message', () => {
    const s = run(streamed);
    expect(s.busy).toBe(true);
    expect(s.items.map((i) => [i.role, i.content, i.status])).toEqual([
      ['user', 'hello', 'sent'],
      ['assistant', 'Hello!', 'streaming'],
    ]);
  });

  it('drops duplicate or replayed seq', () => {
    const s = run([...streamed, ev('assistant.delta', { ...r, seq: 4, message_id: 'm1', delta: 'lo!' })]);
    expect(s.items[1].content).toBe('Hello!');
  });

  it('ignores events from a different run', () => {
    const s = run([...streamed, ev('assistant.delta', { session_id: 's', run_id: 'other', seq: 99, delta: 'X' })]);
    expect(s.items[1].content).toBe('Hello!');
  });

  it('uses assistant.completed content as authoritative and ends on run.completed', () => {
    const s = run([
      ...streamed,
      ev('assistant.completed', { ...r, seq: 5, message_id: 'm1', content: 'Hello! (final)' }),
      ev('run.completed', { ...r, seq: 6 }),
    ]);
    expect(s.busy).toBe(false);
    expect(s.items[1]).toMatchObject({ content: 'Hello! (final)', status: 'done' });
  });

  it('tracks tool activity under the assistant message', () => {
    const s = run([
      ...streamed,
      ev('tool.started', { ...r, seq: 5, ts: 100.25, message_id: 'm1', tool_name: 'ha_call_service', preview: 'light.turn_off' }),
      ev('tool.completed', { ...r, seq: 6, ts: 101.75, message_id: 'm1', tool_name: 'ha_call_service' }),
      ev('tool.started', { ...r, seq: 7, ts: 102, message_id: 'm1', tool_name: 'terminal', preview: 'ls' }),
    ]);
    expect(s.items[1].tools).toEqual([
      { name: 'ha_call_service', status: 'completed', preview: 'light.turn_off', startedAt: 100.25, endedAt: 101.75 },
      { name: 'terminal', status: 'running', preview: 'ls', startedAt: 102, endedAt: null },
    ]);
  });

  it('a retryable stream drop keeps running tools running (paused), and a resume closes them', () => {
    let s = run([
      ...streamed,
      ev('tool.started', { ...r, seq: 5, ts: 50, message_id: 'm1', tool_name: 'terminal', preview: 'make' }),
      { type: 'streamFailed', error: 'Connection lost.', retryable: true },
    ]);
    expect(s.items[1].tools[0]).toMatchObject({ status: 'running', endedAt: null });
    s = chatReducer(s, { type: 'reconnecting', attempt: 1 });
    s = chatReducer(s, ev('tool.completed', { ...r, seq: 6, ts: 80, message_id: 'm1', tool_name: 'terminal' }));
    expect(s.items[1].tools[0]).toMatchObject({ status: 'completed', startedAt: 50, endedAt: 80 });
  });

  it('settled history keeps the live tool list (previews, durations) on the matching reply', () => {
    const live = run([
      ...streamed,
      ev('tool.started', { ...r, seq: 5, ts: 10, message_id: 'm1', tool_name: 'terminal', preview: 'ls' }),
      ev('tool.completed', { ...r, seq: 6, ts: 12, message_id: 'm1', tool_name: 'terminal' }),
      ev('run.completed', { ...r, seq: 7 }),
    ]);
    const s = chatReducer(live, {
      type: 'history',
      messages: parseMessageList([
        { id: 1, role: 'user', content: 'hello' },
        { id: 2, role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'terminal', arguments: '{"cmd":"ls"}' } }] },
        { id: 3, role: 'tool', content: 'file-a', tool_name: 'terminal' },
        { id: 4, role: 'assistant', content: 'Hello!' },
      ]),
    });
    expect(s.items.map((i) => i.id)).toEqual(['1', '4']);
    expect(s.items[1].tools).toEqual([{ name: 'terminal', status: 'completed', preview: 'ls', startedAt: 10, endedAt: 12 }]);
  });

  it('older replies get tool names from history (tool_calls, never arguments), falling back to tool rows', () => {
    const s = chatReducer(initialChat, {
      type: 'history',
      messages: parseMessageList([
        { id: 1, role: 'user', content: 'a' },
        {
          id: 2,
          role: 'assistant',
          content: '',
          tool_calls: [
            { function: { name: 'terminal', arguments: '{"secret":"x"}' } },
            { function: { name: 'read_file', arguments: '{}' } },
          ],
        },
        { id: 3, role: 'tool', content: 'out', tool_name: 'terminal' },
        { id: 4, role: 'assistant', content: 'done' },
        { id: 5, role: 'user', content: 'b' },
        { id: 6, role: 'tool', content: 'out', tool_name: 'web_search' },
        { id: 7, role: 'assistant', content: 'found it' },
        { id: 8, role: 'user', content: 'c' },
        { id: 9, role: 'assistant', content: 'no tools' },
      ]),
    });
    const byId = Object.fromEntries(s.items.map((i) => [i.id, i.tools]));
    expect(byId['4'].map((t) => t.name)).toEqual(['terminal', 'read_file']);
    expect(byId['7'].map((t) => t.name)).toEqual(['web_search']);
    expect(byId['9']).toEqual([]);
    expect(JSON.stringify(s)).not.toContain('secret');
    expect(byId['4'][0]).toEqual({ name: 'terminal', status: 'completed', preview: '', startedAt: null, endedAt: null });
  });

  it('a fatal stream failure still marks running tools failed', () => {
    const s = run([
      ...streamed,
      ev('tool.started', { ...r, seq: 5, message_id: 'm1', tool_name: 'terminal' }),
      { type: 'streamFailed', error: 'boom' },
    ]);
    expect(s.items[1].tools[0].status).toBe('failed');
  });

  it('stop marks the stream stopped and running tools failed', () => {
    const s = run([
      ...streamed,
      ev('tool.started', { ...r, seq: 5, message_id: 'm1', tool_name: 'terminal' }),
      { type: 'stopped' },
    ]);
    expect(s.busy).toBe(false);
    expect(s.items[1].status).toBe('stopped');
    expect(s.items[1].tools[0].status).toBe('failed');
  });

  it('error event ends the run with the error on the assistant message', () => {
    const s = run([...streamed, ev('error', { ...r, seq: 5, message: 'model down' })]);
    expect(s.busy).toBe(false);
    expect(s.items[1]).toMatchObject({ status: 'error', error: 'model down' });
  });

  it('creates an assistant message if deltas arrive without message.started', () => {
    const s = run([streamed[0], streamed[1], ev('assistant.delta', { ...r, seq: 1, delta: 'x' })]);
    expect(s.items[1]).toMatchObject({ role: 'assistant', content: 'x', status: 'streaming' });
  });

  it('history replaces settled items but keeps queued sends', () => {
    const queued = run([{ type: 'send', localId: 'q1', text: 'later', queued: true }]);
    const s = chatReducer(queued, {
      type: 'history',
      messages: [
        { id: '1', role: 'user', content: 'old', toolName: null, timestamp: 1 },
        { id: '2', role: 'assistant', content: '', toolName: null, timestamp: 2 },
        { id: '3', role: 'tool', content: 'raw', toolName: 'terminal', timestamp: 3 },
        { id: '4', role: 'assistant', content: 'answer', toolName: null, timestamp: 4 },
      ],
    });
    expect(s.items.map((i) => [i.id, i.status])).toEqual([
      ['1', 'sent'],
      ['4', 'done'],
      ['q1', 'queued'],
    ]);
  });

  it('requeue puts an unacknowledged send back to queued and clears busy', () => {
    const s = run([streamed[0], streamed[1], { type: 'requeue', localId: 'u1' }]);
    expect(s.busy).toBe(false);
    expect(s.items).toEqual([expect.objectContaining({ id: 'u1', status: 'queued' })]);
  });

  it('done without run.completed still ends a busy run', () => {
    const s = run([...streamed, { type: 'event', event: { kind: 'end' } }]);
    expect(s.busy).toBe(false);
    expect(s.items[1].status).toBe('done');
  });
});

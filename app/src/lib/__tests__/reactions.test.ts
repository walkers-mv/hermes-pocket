/**
 * RX: wire shapes (frozen with the bridge lane), capability gating, and the
 * pure helpers behind chips, the Reply action and the ↩ line.
 */
import { BridgeClient } from '../api';
import type { ChatItem } from '../chat';
import { messageActions } from '../chatSurface';
import { parseHealth, parseReactions, parseReactResult, parseReplies } from '../protocol';
import { answersFromReplies, chipsFor, quoteFor, reactionsOn, replyLines, replyOn, snippetOf, toggled } from '../reactions';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

type FetchFn = NonNullable<ConstructorParameters<typeof BridgeClient>[2]>;
type Call = { url: string; init: { method?: string; body?: string } };
function fakeFetch(reply: unknown) {
  const calls: Call[] = [];
  const fn = jest.fn(async (url: string, init: Call['init']) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return { fn: fn as unknown as FetchFn, calls };
}

const item = (over: Partial<ChatItem>): ChatItem => ({ id: '1234', role: 'assistant', content: 'hi', status: 'done', tools: [], ...over });

describe('BridgeClient reactions/replies', () => {
  it('react() posts {message_id, reaction} and parses the state', async () => {
    const f = fakeFetch({ message_id: 1234, reaction: 'up', state: 'set' });
    const c = new BridgeClient('https://b', 'tok', f.fn);
    expect(await c.react('s 1', 1234, 'up')).toEqual({ messageId: 1234, reaction: 'up', state: 'set' });
    expect(f.calls[0].url).toBe('https://b/sessions/s%201/reactions');
    expect(f.calls[0].init.method).toBe('POST');
    expect(JSON.parse(f.calls[0].init.body!)).toEqual({ message_id: 1234, reaction: 'up' });
  });

  it('react() refuses a malformed answer instead of guessing', async () => {
    const c = new BridgeClient('https://b', 'tok', fakeFetch({ ok: true }).fn);
    await expect(c.react('s1', 1, 'down')).rejects.toThrow(/Unexpected reaction response/);
  });

  it('reactions() and replies() GET and parse', async () => {
    const r = fakeFetch({ reactions: { '1234': 'up', '99': 'too_long', '5': 'party', x: 'up' } });
    expect(await new BridgeClient('https://b', 't', r.fn).reactions('s1')).toEqual({ 1234: 'up', 99: 'too_long' });
    expect(r.calls[0].url).toBe('https://b/sessions/s1/reactions');
    const p = fakeFetch({ items: [{ message_id: 1300, reply_to_id: 1234 }, { message_id: null, reply_to_id: 3 }] });
    expect(await new BridgeClient('https://b', 't', p.fn).replies('s1')).toEqual({ 1300: 1234 });
    expect(p.calls[0].url).toBe('https://b/sessions/s1/replies');
  });

  it('sendMessage carries reply_to only when given', async () => {
    const f = {
      calls: [] as Call[],
    };
    const fn = jest.fn(async (url: string, init: Call['init']) => {
      f.calls.push({ url, init });
      return new Response('event: done\ndata: {}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as unknown as FetchFn;
    const c = new BridgeClient('https://b', 't', fn);
    await c.sendMessage('s1', 'Yes', () => {}, new AbortController().signal, { replyTo: { messageId: 1234, snippet: 'Shall I?' } });
    await c.sendMessage('s1', 'plain', () => {}, new AbortController().signal);
    expect(JSON.parse(f.calls[0].init.body!)).toEqual({ message: 'Yes', reply_to: { message_id: 1234, snippet: 'Shall I?' } });
    expect(JSON.parse(f.calls[1].init.body!)).toEqual({ message: 'plain' });
  });
});

describe('parsers', () => {
  it('parseReactResult rejects bools, zero and unknown kinds', () => {
    expect(parseReactResult({ message_id: true, reaction: 'up', state: 'set' })).toBeNull();
    expect(parseReactResult({ message_id: 0, reaction: 'up', state: 'set' })).toBeNull();
    expect(parseReactResult({ message_id: 3, reaction: 'meh', state: 'set' })).toBeNull();
    expect(parseReactResult({ message_id: 3, reaction: 'no', state: 'cleared' })).toEqual({ messageId: 3, reaction: 'no', state: 'cleared' });
  });
  it('garbage in → empty maps', () => {
    expect(parseReactions(null)).toEqual({});
    expect(parseReplies({ items: 'x' })).toEqual({});
  });
});

describe('capability, not version', () => {
  it('absent caps hide both features', () => {
    const h = parseHealth({ status: 'ok', commands: { retry: { available: true } } });
    expect(reactionsOn(h)).toBe(false);
    expect(replyOn(h)).toBe(false);
    expect(reactionsOn(null)).toBe(false);
    expect(reactionsOn('error')).toBe(false);
  });
  it('commands.reactions: true (spec) or {available: true} (S2 shape) turns them on', () => {
    const a = parseHealth({ commands: { reactions: true, reply: true } });
    expect([reactionsOn(a), replyOn(a)]).toEqual([true, true]);
    const b = parseHealth({ commands: { reactions: { available: true }, reply: { available: false, reason: 'x' } } });
    expect([reactionsOn(b), replyOn(b)]).toEqual([true, false]);
  });
  it('a newer app version string does not matter', () => {
    expect(reactionsOn(parseHealth({ version: '99.0.0', api_version: 1 }))).toBe(false);
  });
});

describe('helpers', () => {
  it('snippetOf collapses whitespace, strips control chars, caps at 240 with …', () => {
    expect(snippetOf('a\n\n b\tc\u0007d')).toBe('a b c d');
    const long = snippetOf('x'.repeat(500));
    expect(long).toHaveLength(240);
    expect(long.endsWith('…')).toBe(true);
  });

  it('chips only under a settled assistant reply with a Hermes id', () => {
    expect(chipsFor(item({}))).toBe(true);
    expect(chipsFor(item({ status: 'streaming' }))).toBe(false);
    expect(chipsFor(item({ id: 'local_abc' }))).toBe(false);
    expect(chipsFor(item({ role: 'user', status: 'sent' }))).toBe(false);
  });

  it('quoteFor binds to the Hermes id; local ids cannot be quoted', () => {
    expect(quoteFor(item({ content: 'Shall I\n deploy?' }))).toEqual({ messageId: 1234, role: 'assistant', snippet: 'Shall I deploy?' });
    expect(quoteFor(item({ id: 'local_x' }))).toBeNull();
  });

  it('toggled: same kind clears, a different one replaces', () => {
    expect(toggled({ 1: 'up' }, 1, 'up')).toEqual({});
    expect(toggled({ 1: 'up' }, 1, 'down')).toEqual({ 1: 'down' });
  });

  it('answer chips are rebuilt from the replies map after reload', () => {
    const items = [
      item({ id: '10' }),
      item({ id: '11', role: 'user', status: 'sent', content: 'Too long — be more concise' }),
      item({ id: '12', role: 'user', status: 'sent', content: 'Yes, and also…' }),
    ];
    expect(answersFromReplies(items, { 11: 10, 12: 10 })).toEqual({ 10: 'too_long' });
  });

  it('replyLines: mapped user bubbles get the quoted text, unmapped get nothing', () => {
    const items = [item({ id: '10', content: 'Deploy now?' }), item({ id: '11', role: 'user', status: 'sent', content: 'Yes' }), item({ id: '12', role: 'user', status: 'sent', content: 'hm' })];
    expect(replyLines(items, { 11: 10 })).toEqual({ '11': 'Deploy now?' });
    expect(replyLines(items, { 11: 7 })).toEqual({ '11': 'an earlier message' });
    expect(replyLines(items, {})).toEqual({});
  });

  it('Reply is the first sheet item for both roles, only with the cap', () => {
    const ctx = { busy: false, isLastAssistant: true, canBranch: true, canRetry: true };
    expect(messageActions(item({}), { ...ctx, canReply: true })[0]).toBe('reply');
    expect(messageActions(item({ role: 'user', status: 'sent' }), { ...ctx, canReply: true })[0]).toBe('reply');
    expect(messageActions(item({}), ctx)).not.toContain('reply');
    expect(messageActions(item({ id: 'local_1' }), { ...ctx, canReply: true })).not.toContain('reply');
  });
});

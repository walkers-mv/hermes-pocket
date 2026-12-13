import { SSEParser } from '../sse';

describe('SSEParser', () => {
  it('parses named events with JSON data', () => {
    const p = new SSEParser();
    const evs = p.push('event: assistant.delta\ndata: {"delta":"hi","seq":1}\n\n');
    expect(evs).toEqual([{ event: 'assistant.delta', data: '{"delta":"hi","seq":1}', id: undefined }]);
  });

  it('handles events split across arbitrary chunk boundaries', () => {
    const wire = 'event: a\ndata: one\n\nevent: b\ndata: two\n\n';
    for (let cut = 1; cut < wire.length; cut++) {
      const p = new SSEParser();
      const evs = [...p.push(wire.slice(0, cut)), ...p.push(wire.slice(cut))];
      expect(evs.map((e) => [e.event, e.data])).toEqual([
        ['a', 'one'],
        ['b', 'two'],
      ]);
    }
  });

  it('handles CRLF split between chunks', () => {
    const p = new SSEParser();
    const evs = [...p.push('event: x\r'), ...p.push('\ndata: y\r\n\r\n')];
    expect(evs).toEqual([{ event: 'x', data: 'y', id: undefined }]);
  });

  it('joins multi-line data and defaults the event name', () => {
    const p = new SSEParser();
    expect(p.push('data: a\ndata: b\n\n')).toEqual([{ event: 'message', data: 'a\nb', id: undefined }]);
  });

  it('ignores comments/keepalives and empty dispatches', () => {
    const p = new SSEParser();
    expect(p.push(': keepalive\n\n\n')).toEqual([]);
  });

  it('tracks last event id', () => {
    const p = new SSEParser();
    const [ev] = p.push('id: 42\ndata: z\n\n');
    expect(ev.id).toBe('42');
    expect(p.lastEventId).toBe('42');
  });

  it('strips a leading BOM and keeps values without a space after the colon', () => {
    const p = new SSEParser();
    expect(p.push('﻿event:e\ndata:d\n\n')).toEqual([{ event: 'e', data: 'd', id: undefined }]);
  });

  it('discards an unterminated event at end of stream', () => {
    const p = new SSEParser();
    expect(p.push('data: partial')).toEqual([]);
    expect(p.end()).toEqual([]);
  });
});

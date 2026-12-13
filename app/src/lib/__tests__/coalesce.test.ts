import { chatReducer, initialChat, type ChatState } from '../chat';
import { createDeltaCoalescer, type Scheduler } from '../coalesce';
import type { ChatEvent } from '../protocol';

const R = { runId: 'r1', messageId: 'm1' };
const delta = (seq: number, text: string, messageId = 'm1'): ChatEvent => ({ kind: 'delta', runId: 'r1', messageId, seq, text });

function collect(opts: { scheduler?: Scheduler } = {}) {
  const out: ChatEvent[] = [];
  const co = createDeltaCoalescer((e) => out.push(e), opts);
  return { out, co };
}

/** A scheduler whose timer never fires on its own. */
const frozen = (): Scheduler & { fire: () => void } => {
  let fn: (() => void) | null = null;
  return {
    set: (f) => {
      fn = f;
      return 1;
    },
    clear: () => {
      fn = null;
    },
    fire: () => {
      const f = fn;
      fn = null;
      f?.();
    },
  };
};

describe('createDeltaCoalescer', () => {
  it('a tool event mid-stream flushes buffered text first, in order', () => {
    const s = frozen();
    const { out, co } = collect({ scheduler: s });
    co.push(delta(3, 'Hel'));
    co.push(delta(4, 'lo'));
    co.push({ kind: 'tool', ...R, seq: 5, status: 'started', toolName: 'terminal', preview: 'ls', ts: null });
    co.push(delta(6, ' wor'));
    co.push(delta(7, 'ld'));
    co.push({ kind: 'message.done', ...R, seq: 8, content: null });
    // No timer ever fired: every flush above was synchronous.
    expect(out.map((e) => (e.kind === 'delta' ? `delta:${e.text}@${e.seq}` : e.kind))).toEqual([
      'delta:Hello@4',
      'tool',
      'delta: world@7',
      'message.done',
    ]);

    // And through the real reducer the text lands before the tool, then after it.
    let st: ChatState = chatReducer(initialChat, { type: 'event', event: { kind: 'run.started', runId: 'r1', seq: 1 } });
    st = chatReducer(st, { type: 'event', event: { kind: 'message.started', ...R, seq: 2 } });
    const snapshots: string[] = [];
    for (const e of out) {
      st = chatReducer(st, { type: 'event', event: e });
      const a = st.items.find((i) => i.role === 'assistant')!;
      snapshots.push(`${a.content}|tools=${a.tools.length}`);
    }
    expect(snapshots).toEqual(['Hello|tools=0', 'Hello|tools=1', 'Hello world|tools=1', 'Hello world|tools=1']);
  });

  it('every non-delta kind flushes synchronously', () => {
    const kinds: ChatEvent[] = [
      { kind: 'tool', ...R, seq: 11, status: 'completed', toolName: 't', preview: '', ts: null },
      { kind: 'message.done', ...R, seq: 21, content: 'x' },
      { kind: 'run.done', runId: 'r1', seq: 31 },
      { kind: 'error', runId: 'r1', seq: 41, message: 'boom' },
      { kind: 'end' },
    ];
    kinds.forEach((ev, i) => {
      const { out, co } = collect({ scheduler: frozen() });
      co.push(delta(10 * i + 1, 'a'));
      co.push(delta(10 * i + 2, 'b'));
      co.push(ev);
      expect(out.map((e) => e.kind)).toEqual(['delta', ev.kind]);
      expect((out[0] as Extract<ChatEvent, { kind: 'delta' }>).text).toBe('ab');
    });
  });

  it('timer flush emits one merged delta per interval', () => {
    const s = frozen();
    const { out, co } = collect({ scheduler: s });
    for (let i = 0; i < 100; i++) co.push(delta(i + 1, 'x'));
    expect(out).toHaveLength(0);
    s.fire();
    expect(out).toHaveLength(1);
    expect((out[0] as Extract<ChatEvent, { kind: 'delta' }>).text).toBe('x'.repeat(100));
    expect(out[0].kind !== 'end' && out[0].seq).toBe(100);
  });

  it('drops replayed deltas instead of merging duplicate text', () => {
    const { out, co } = collect({ scheduler: frozen() });
    co.push(delta(1, 'A'));
    co.push(delta(2, 'B'));
    co.push(delta(2, 'B')); // replay
    co.push(delta(1, 'A')); // older replay
    co.close();
    expect(out).toHaveLength(1);
    expect((out[0] as Extract<ChatEvent, { kind: 'delta' }>).text).toBe('AB');
  });

  it('a delta for a different message flushes the pending one', () => {
    const { out, co } = collect({ scheduler: frozen() });
    co.push(delta(1, 'one', 'm1'));
    co.push(delta(2, 'two', 'm2'));
    co.close();
    expect(out.map((e) => (e.kind === 'delta' ? `${e.messageId}:${e.text}` : e.kind))).toEqual(['m1:one', 'm2:two']);
  });

  it('close() flushes and then ignores late events', () => {
    const { out, co } = collect({ scheduler: frozen() });
    co.push(delta(1, 'tail'));
    co.close();
    co.push(delta(2, 'late'));
    co.flush();
    expect(out).toHaveLength(1);
    expect((out[0] as Extract<ChatEvent, { kind: 'delta' }>).text).toBe('tail');
  });

  it('uses real timers by default (≈50 ms)', () => {
    jest.useFakeTimers();
    try {
      const { out, co } = collect();
      co.push(delta(1, 'a'));
      co.push(delta(2, 'b'));
      jest.advanceTimersByTime(49);
      expect(out).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(out).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

/**
 * Regression test for the 1.2.0 mid-stream crash: markdown was re-parsed on
 * every delta. Drives the real pipeline (coalescer → chatReducer → MessageBubble)
 * with 2000 deltas and counts markdown parses with a spy on useMarkdown.
 */
import { render, screen } from '@testing-library/react-native';
import { chatReducer, initialChat, type ChatAction, type ChatState } from '@/lib/chat';
import { createDeltaCoalescer, type Scheduler } from '@/lib/coalesce';
import type { ChatEvent } from '@/lib/protocol';
import { MessageBubble } from '../MessageBubble';

const mockUseMarkdown = jest.fn((_value: string, _opts?: unknown) => [] as unknown[]);
jest.mock('react-native-marked', () => ({
  __esModule: true,
  Renderer: class {
    getKey() {
      return 'k';
    }
  },
  useMarkdown: (value: string, opts?: unknown) => mockUseMarkdown(value, opts),
}));
// Cards are not under test and pull in the WebView native module.
jest.mock('../CardView', () => ({ CardView: () => null }));

/** Manual scheduler: timers fire only when the test says so (a ~50 ms tick). */
function manualScheduler() {
  let next: (() => void) | null = null;
  const s: Scheduler = {
    set: (fn) => {
      next = fn;
      return 1;
    },
    clear: () => {
      next = null;
    },
  };
  return {
    scheduler: s,
    tick: () => {
      const fn = next;
      next = null;
      fn?.();
    },
  };
}

const RUN = { runId: 'r1', messageId: 'm1' };
const CHUNK = 'Lorem ipsum dolor sit amet, consectetur adipiscing '; // ~50 chars
const N = 2000;

describe('streaming render pressure', () => {
  beforeEach(() => mockUseMarkdown.mockClear());

  it('parses markdown once for a 2000-delta answer, not per delta', async () => {
    let state: ChatState = initialChat;
    let dispatches = 0;
    const apply = (a: ChatAction) => {
      state = chatReducer(state, a);
      dispatches++;
    };
    const assistant = () => state.items.find((i) => i.role === 'assistant')!;

    apply({ type: 'send', localId: 'u1', text: 'write a lot', queued: false });
    apply({ type: 'sending', localId: 'u1' });

    const { scheduler, tick } = manualScheduler();
    const co = createDeltaCoalescer((event) => apply({ type: 'event', event }), { scheduler });
    const push = (e: ChatEvent) => co.push(e);

    push({ kind: 'run.started', runId: 'r1', seq: 1 });
    push({ kind: 'message.started', ...RUN, seq: 2 });
    const view = await render(<MessageBubble item={assistant()} />);
    const rerender = () => view.rerender(<MessageBubble item={assistant()} />);

    // 2000 deltas; a timer tick (≈50 ms) every 40 deltas, re-rendering like the
    // real list does after each dispatch.
    const before = dispatches;
    for (let i = 0; i < N; i++) {
      push({ kind: 'delta', ...RUN, seq: 3 + i, text: CHUNK });
      if (i % 40 === 39) {
        tick();
        await rerender();
      }
    }
    tick();
    await rerender();
    const deltaDispatches = dispatches - before;

    expect(assistant().content).toBe(CHUNK.repeat(N));
    expect(assistant().status).toBe('streaming');
    // While streaming: zero markdown parses; plain text is on screen.
    expect(mockUseMarkdown).not.toHaveBeenCalled();
    expect(screen.getByText(CHUNK.repeat(N))).toBeTruthy();
    // Coalescing: ~N/40 dispatches instead of N.
    expect(deltaDispatches).toBeLessThanOrEqual(Math.ceil(N / 40) + 1);

    // Completion: markdown renders exactly once.
    push({ kind: 'message.done', ...RUN, seq: 3 + N, content: null });
    await rerender();
    push({ kind: 'run.done', runId: 'r1', seq: 4 + N });
    await rerender();
    co.close();

    expect(assistant().status).toBe('done');
    expect(mockUseMarkdown).toHaveBeenCalledTimes(1);
    expect(mockUseMarkdown.mock.calls[0][0]).toBe(CHUNK.repeat(N));

    // Report the numbers for the record.
    console.log(
      `[streaming-render] deltas=${N} reducerDispatchesForDeltas=${deltaDispatches} markdownParses=${mockUseMarkdown.mock.calls.length}`,
    );
  });
});

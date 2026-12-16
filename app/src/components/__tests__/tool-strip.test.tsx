/**
 * T1 tool strip: the collapsed line, expanded rows with durations, "show all",
 * and the re-render budget (the 1 s ticker must not re-render the strip).
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { ChatItem, ToolActivity } from '@/lib/chat';
import { ToolStrip } from '../ToolActivity';

// RD-A2: the bubble shows the run summary now (run-summary.test.tsx); the T1 strip
// is still a component of its own, tested here directly.
const MessageBubble = ({ item }: { item: ChatItem }) => <ToolStrip tools={item.tools} status={item.status} reconnecting={item.reconnecting} />;

jest.mock('react-native-marked', () => ({
  __esModule: true,
  Renderer: class {
    getKey() {
      return 'k';
    }
  },
  useMarkdown: () => [],
}));
// Every component in the bubble calls useTheme except the ticker, so its call
// count is a render counter for "everything but <Elapsed>".
const mockThemeCalls = jest.fn();
jest.mock('../theme', () => {
  const actual = jest.requireActual('../theme');
  return {
    ...actual,
    useTheme: () => {
      mockThemeCalls();
      return actual.useTheme();
    },
  };
});

const T0 = 1_800_000_000; // epoch seconds
const tool = (name: string, status: ToolActivity['status'], startedAt: number, endedAt: number | null, preview = ''): ToolActivity => ({
  name,
  status,
  preview,
  startedAt,
  endedAt,
});

const item = (tools: ToolActivity[], extra: Partial<ChatItem> = {}): ChatItem => ({
  id: 'm1',
  role: 'assistant',
  content: 'Working on it',
  status: 'streaming',
  tools,
  ...extra,
});

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(T0 * 1000);
  mockThemeCalls.mockClear();
});
afterEach(() => jest.useRealTimers());

describe('ToolStrip', () => {
  it('collapsed: current tool + ticking elapsed + summary; the tick re-renders only the timer', async () => {
    await render(
      <MessageBubble
        item={item([
          tool('terminal', 'completed', T0 - 30, T0 - 28),
          tool('read_file', 'completed', T0 - 27, T0 - 26.5),
          tool('terminal', 'completed', T0 - 26, T0 - 20),
          tool('terminal', 'running', T0, null, 'npm test'),
        ])}
      />,
    );
    expect(screen.getByText(/running shell · 0s · 4 tools · ran shell 3×, read file/)).toBeTruthy();
    const rendersBefore = mockThemeCalls.mock.calls.length;

    await act(async () => jest.advanceTimersByTime(12_000));

    expect(screen.getByText(/running shell · 12s · 4 tools/)).toBeTruthy();
    expect(mockThemeCalls.mock.calls.length).toBe(rendersBefore);
  });

  it('expanded: one row per call with name, preview and start→end duration', async () => {
    await render(
      <MessageBubble
        item={item(
          [tool('terminal', 'completed', T0 - 10, T0 - 6.75, 'ls -la'), tool('web_search', 'failed', T0 - 5, T0 - 4.6, 'weather')],
          { status: 'done' },
        )}
      />,
    );
    expect(screen.getByText('2 tools · ran shell, searched web · 1 failed')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { expanded: false }));
    expect(screen.getByText('3.2s')).toBeTruthy();
    expect(screen.getByText('0.4s')).toBeTruthy();
    expect(screen.getByText(/ls -la/)).toBeTruthy();
    expect(screen.getByText('✕')).toBeTruthy();
  });

  it('long lists show the newest 8 and a "show all" control', async () => {
    const many = Array.from({ length: 12 }, (_, i) => tool(`tool_${i}`, 'completed', T0 - 100 + i, T0 - 99.5 + i));
    await render(<MessageBubble item={item(many, { status: 'done' })} />);
    await fireEvent.press(screen.getByRole('button', { expanded: false }));
    expect(screen.queryByText('tool_0')).toBeNull();
    expect(screen.getByText('tool_11')).toBeTruthy();
    await fireEvent.press(screen.getByText('Show all 12 (4 earlier)'));
    expect(screen.getByText('tool_0')).toBeTruthy();
  });

  it('paused while reconnecting: no ticking', async () => {
    await render(<MessageBubble item={item([tool('terminal', 'running', T0, null)], { reconnecting: 1 })} />);
    expect(screen.getByText(/^Paused · 1 tool · ran shell/)).toBeTruthy();
    const before = mockThemeCalls.mock.calls.length;
    await act(async () => jest.advanceTimersByTime(5_000));
    expect(mockThemeCalls.mock.calls.length).toBe(before);
  });
});

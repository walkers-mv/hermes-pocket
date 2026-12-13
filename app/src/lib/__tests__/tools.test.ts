import type { ToolActivity } from '../chat';
import {
  currentTool,
  elapsedMs,
  formatDuration,
  formatElapsed,
  summarizeTools,
  toolDurationMs,
  toolPast,
  toolPresent,
  toolStripState,
  visibleToolRows,
} from '../tools';

const t = (name: string, status: ToolActivity['status'] = 'completed', extra: Partial<ToolActivity> = {}): ToolActivity => ({
  name,
  status,
  preview: '',
  startedAt: null,
  endedAt: null,
  ...extra,
});

describe('summarizeTools', () => {
  it('formats the brief’s example: "4 tools · ran shell 3×, read file"', () => {
    expect(summarizeTools([t('terminal'), t('read_file'), t('terminal'), t('terminal')])).toBe('4 tools · ran shell 3×, read file');
  });

  it('singular, empty, and unknown tool names', () => {
    expect(summarizeTools([t('web_search')])).toBe('1 tool · searched web');
    expect(summarizeTools([])).toBe('');
    expect(summarizeTools([t('mcp_github_create_issue')])).toBe('1 tool · github create issue');
  });

  it('caps the named groups and counts failures', () => {
    const tools = [t('terminal'), t('read_file'), t('patch'), t('web_search'), t('web_extract', 'failed')];
    expect(summarizeTools(tools)).toBe('5 tools · ran shell, read file, edited file, +2 more · 1 failed');
  });

  it('groups families: every browser_* is "used browser", ha_* reads are "checked home"', () => {
    expect(summarizeTools([t('browser_navigate'), t('browser_click'), t('ha_get_state'), t('ha_call_service')])).toBe(
      '4 tools · used browser 2×, checked home, controlled home',
    );
  });

  it('present tense for the live line', () => {
    expect(toolPresent('terminal')).toBe('running shell');
    expect(toolPast('terminal')).toBe('ran shell');
    expect(toolPresent('some_custom_tool')).toBe('some custom tool');
  });
});

describe('duration maths', () => {
  it('derives duration from tool.started → tool.completed server timestamps', () => {
    expect(toolDurationMs({ startedAt: 1700000000.25, endedAt: 1700000003.5 })).toBe(3250);
  });

  it('is null while running or when a timestamp is missing', () => {
    expect(toolDurationMs({ startedAt: 10, endedAt: null })).toBeNull();
    expect(toolDurationMs({ startedAt: null, endedAt: 12 })).toBeNull();
  });

  it('never goes negative (out-of-order clocks)', () => {
    expect(toolDurationMs({ startedAt: 20, endedAt: 19.5 })).toBe(0);
    expect(elapsedMs(1000, 999_000)).toBe(0); // phone clock behind the box
    expect(elapsedMs(1000, 1_012_400)).toBe(12_400);
  });

  it('formats finished durations', () => {
    expect(formatDuration(40)).toBe('<0.1s');
    expect(formatDuration(400)).toBe('0.4s');
    expect(formatDuration(3_250)).toBe('3.2s');
    expect(formatDuration(9_999)).toBe('9.9s');
    expect(formatDuration(42_700)).toBe('42s');
    expect(formatDuration(65_000)).toBe('1m 05s');
    expect(formatDuration(3_720_000)).toBe('1h 02m');
  });

  it('formats the ticking timer in whole seconds', () => {
    expect(formatElapsed(0)).toBe('0s');
    expect(formatElapsed(999)).toBe('0s');
    expect(formatElapsed(12_900)).toBe('12s');
    expect(formatElapsed(59_999)).toBe('59s');
    expect(formatElapsed(60_000)).toBe('1m 00s');
    expect(formatElapsed(-5)).toBe('0s');
  });
});

describe('strip state and rows', () => {
  it('running only while the stream is live; paused when reconnecting or dropped; idle when nothing runs', () => {
    const running = [t('terminal', 'running')];
    expect(toolStripState({ tools: running, status: 'streaming', reconnecting: undefined })).toBe('running');
    expect(toolStripState({ tools: running, status: 'streaming', reconnecting: 2 })).toBe('paused');
    expect(toolStripState({ tools: running, status: 'error', reconnecting: undefined })).toBe('paused');
    expect(toolStripState({ tools: [t('terminal')], status: 'streaming', reconnecting: undefined })).toBe('idle');
  });

  it('current tool is the newest one still running', () => {
    const tools = [t('terminal', 'running', { preview: 'a' }), t('read_file'), t('terminal', 'running', { preview: 'b' })];
    expect(currentTool(tools)?.preview).toBe('b');
    expect(currentTool([t('read_file')])).toBeNull();
  });

  it('collapses beyond 8 rows to the newest 8, and never hides a single row', () => {
    const many = Array.from({ length: 20 }, (_, i) => t(`tool_${i}`));
    const { rows, hidden } = visibleToolRows(many, false);
    expect(hidden).toBe(12);
    expect(rows.map((r) => r.index)).toEqual([12, 13, 14, 15, 16, 17, 18, 19]);
    expect(visibleToolRows(many, true)).toMatchObject({ hidden: 0 });
    expect(visibleToolRows(many, true).rows).toHaveLength(20);
    expect(visibleToolRows(many.slice(0, 9), false)).toMatchObject({ hidden: 0 });
    expect(visibleToolRows(many.slice(0, 10), false).hidden).toBe(2);
  });
});

/**
 * T1 — live tool activity: pure formatting for the tool strip under a reply.
 * Everything here works on `ToolActivity` as the reducer builds it from the
 * bridge's tool.* events (name, short preview, server timestamps). No args are
 * shown beyond the preview Hermes already sends.
 */
import type { ChatItem, ToolActivity } from './chat';

/** Past / present phrasing for Hermes's built-in tools. Unknown tools fall back to their name. */
const VERBS: Record<string, [past: string, present: string]> = {
  terminal: ['ran shell', 'running shell'],
  process: ['managed process', 'managing process'],
  execute_code: ['ran code', 'running code'],
  read_file: ['read file', 'reading file'],
  write_file: ['wrote file', 'writing file'],
  patch: ['edited file', 'editing file'],
  search_files: ['searched files', 'searching files'],
  web_search: ['searched web', 'searching web'],
  web_extract: ['read web page', 'reading web page'],
  vision_analyze: ['looked at image', 'looking at image'],
  image_generate: ['made image', 'making image'],
  delegate_task: ['delegated task', 'delegating task'],
  session_search: ['searched chats', 'searching chats'],
  memory: ['used memory', 'using memory'],
  todo: ['updated todo', 'updating todo'],
  send_message: ['sent message', 'sending message'],
  cronjob: ['managed jobs', 'managing jobs'],
  ha_call_service: ['controlled home', 'controlling home'],
  text_to_speech: ['spoke', 'speaking'],
  clarify: ['asked you', 'asking you'],
};

function verbs(name: string): [string, string] {
  const known = VERBS[name];
  if (known) return known;
  if (name.startsWith('browser_')) return ['used browser', 'using browser'];
  if (name.startsWith('ha_')) return ['checked home', 'checking home'];
  if (name.startsWith('skill')) return ['used skills', 'using skills'];
  const plain = name.replace(/^mcp_/, '').replace(/[_-]+/g, ' ').trim() || 'tool';
  return [plain, plain];
}

/** "ran shell" */
export const toolPast = (name: string) => verbs(name)[0];
/** "running shell" */
export const toolPresent = (name: string) => verbs(name)[1];

/**
 * "4 tools · ran shell 3×, read file". Groups by phrase in first-use order,
 * at most `maxGroups` named, the rest as "+N more"; failures appended.
 */
export function summarizeTools(tools: ToolActivity[], maxGroups = 3): string {
  if (tools.length === 0) return '';
  const counts = new Map<string, number>();
  for (const t of tools) {
    const k = toolPast(t.name);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const groups = [...counts.entries()].map(([label, n]) => (n > 1 ? `${label} ${n}×` : label));
  const shown = groups.slice(0, maxGroups);
  if (groups.length > maxGroups) shown.push(`+${groups.length - maxGroups} more`);
  const failed = tools.filter((t) => t.status === 'failed').length;
  const head = `${tools.length} tool${tools.length === 1 ? '' : 's'}`;
  return [head, shown.join(', '), failed ? `${failed} failed` : ''].filter(Boolean).join(' · ');
}

/** Hermes's measured duration when it sent one, else start → end in ms from the server's event timestamps; null when either is missing. */
export function toolDurationMs(t: Pick<ToolActivity, 'startedAt' | 'endedAt' | 'durationMs'>): number | null {
  if (typeof t.durationMs === 'number') return t.durationMs;
  if (t.startedAt === null || t.endedAt === null) return null;
  return Math.max(0, Math.round((t.endedAt - t.startedAt) * 1000));
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** A finished call: "<0.1s", "0.4s", "3.2s", "42s", "1m 05s", "1h 02m". */
export function formatDuration(ms: number): string {
  if (ms < 100) return '<0.1s';
  if (ms < 10_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
  return formatElapsed(ms);
}

/** A ticking timer, whole seconds: "0s", "12s", "1m 05s", "1h 02m". */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${pad2(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${pad2(Math.floor((s % 3600) / 60))}m`;
}

/** ms since `sinceEpochSeconds`, never negative (phone clock slightly behind the box). */
export function elapsedMs(sinceEpochSeconds: number, nowMs: number): number {
  return Math.max(0, nowMs - sinceEpochSeconds * 1000);
}

export type ToolStripState = 'running' | 'paused' | 'idle';

/**
 * running: a tool is in flight and the stream is live.
 * paused: a tool is in flight but the stream is reconnecting or dropped (the
 *         run keeps going on the box; a resume closes the tool for real).
 * idle: nothing running.
 */
export function toolStripState(item: Pick<ChatItem, 'tools' | 'status' | 'reconnecting'>): ToolStripState {
  if (!item.tools.some((t) => t.status === 'running')) return 'idle';
  if (item.reconnecting !== undefined || item.status !== 'streaming') return 'paused';
  return 'running';
}

/** The most recently started tool that hasn't finished. */
export function currentTool(tools: ToolActivity[]): ToolActivity | null {
  for (let i = tools.length - 1; i >= 0; i--) if (tools[i].status === 'running') return tools[i];
  return null;
}

/**
 * Which rows the expanded list shows: all of them when `showAll` or when the
 * list is short; otherwise the newest `limit`. Never hides just one row
 * ("show 1 earlier" costs as much space as the row).
 */
export function visibleToolRows(
  tools: ToolActivity[],
  showAll: boolean,
  limit = 8,
): { rows: { tool: ToolActivity; index: number }[]; hidden: number } {
  const all = tools.map((tool, index) => ({ tool, index }));
  if (showAll || tools.length <= limit + 1) return { rows: all, hidden: 0 };
  return { rows: all.slice(tools.length - limit), hidden: tools.length - limit };
}

// ------------------------------------------------------------ RD-A2 run summary

/** One dot per tool call: finished, failed, the live one (accent), or in flight while the stream is paused. */
export type RunDot = 'done' | 'failed' | 'live' | 'held';

export type RunSummaryView = {
  state: ToolStripState;
  count: number;
  failed: number;
  /** Server time (epoch s) the first tool started; null when history has no timings. */
  startedAt: number | null;
  /** First start → last end, when every bound is known; null otherwise (or while running). */
  durationMs: number | null;
  dots: RunDot[];
  /** Calls beyond the dots shown. */
  more: number;
};

/**
 * Whole-run tool time: the first tool's start to the last tool's end (Hermes's own
 * duration when it sent one). Null while anything runs or when a bound is missing
 * (history rows carry names only).
 */
export function runDurationMs(tools: ToolActivity[]): number | null {
  if (tools.length === 0 || tools.some((t) => t.status === 'running')) return null;
  let start: number | null = null;
  let end: number | null = null;
  for (const t of tools) {
    if (t.startedAt === null) return null;
    const ms = toolDurationMs(t);
    const stop = ms !== null ? t.startedAt + ms / 1000 : t.endedAt;
    if (stop === null) return null;
    start = start === null ? t.startedAt : Math.min(start, t.startedAt);
    end = end === null ? stop : Math.max(end, stop);
  }
  return start === null || end === null ? null : Math.max(0, Math.round((end - start) * 1000));
}

export function runSummaryView(item: Pick<ChatItem, 'tools' | 'status' | 'reconnecting'>, maxDots = 12): RunSummaryView {
  const { tools } = item;
  const state = toolStripState(item);
  const shown = tools.slice(Math.max(0, tools.length - maxDots));
  const dots = shown.map((t): RunDot =>
    t.status === 'failed' ? 'failed' : t.status === 'running' ? (state === 'running' ? 'live' : 'held') : 'done',
  );
  const starts = tools.map((t) => t.startedAt).filter((s): s is number => s !== null);
  return {
    state,
    count: tools.length,
    failed: tools.filter((t) => t.status === 'failed').length,
    startedAt: starts.length ? Math.min(...starts) : null,
    durationMs: runDurationMs(tools),
    dots,
    more: tools.length - shown.length,
  };
}

const toolCount = (n: number) => `${n} tool${n === 1 ? '' : 's'}`;

/**
 * The summary line. `elapsed` is the ticking text while running (the component
 * owns the clock). `durationMs` overrides the computed one (B6 run record).
 *   running: "Working 12s · 3 tools"   paused: "Paused · 3 tools"
 *   done:    "Worked 42s · 4 tools"    no timings: "Used 4 tools"   (+ " · 1 failed")
 */
export function runSummaryText(view: RunSummaryView, opts: { elapsed?: string; durationMs?: number | null } = {}): string {
  const failed = view.failed ? ` · ${view.failed} failed` : '';
  if (view.state === 'running') return `Working${opts.elapsed ? ` ${opts.elapsed}` : ''} · ${toolCount(view.count)}${failed}`;
  if (view.state === 'paused') return `Paused · ${toolCount(view.count)}${failed}`;
  const d = opts.durationMs ?? view.durationMs;
  return d !== null && d !== undefined ? `Worked ${formatDuration(d)} · ${toolCount(view.count)}${failed}` : `Used ${toolCount(view.count)}${failed}`;
}

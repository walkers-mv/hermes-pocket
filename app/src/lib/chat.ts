/**
 * Pure reducer: history + live stream events → what the chat screen renders.
 */
import { mergeCards, type Card } from './cards';
import type { ChatEvent, Message } from './protocol';

/**
 * 'uncertain' (SEND P1-A): the bridge can't tell whether Hermes took this message
 * (409 turn_uncertain). Never re-sent automatically; the user checks, then Resends.
 */
export type ItemStatus = 'queued' | 'sending' | 'sent' | 'streaming' | 'done' | 'stopped' | 'error' | 'uncertain';

export type ToolActivity = {
  name: string;
  status: 'running' | 'completed' | 'failed';
  preview: string;
  /** Server time (epoch seconds) of tool.started, or of the first event seen for it. */
  startedAt: number | null;
  /** Server time (epoch seconds) of tool.completed / tool.failed. Null while running or when it was closed locally. */
  endedAt: number | null;
  /** Hermes's own measurement (tool.completed `duration`), when it sent one; preferred over endedAt − startedAt. */
  durationMs?: number | null;
};

export type ChatItem = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: ItemStatus;
  tools: ToolActivity[];
  cards?: Card[];
  error?: string;
  /** The stream dropped and couldn't be resumed; partial text is kept and tapping retries the resume. */
  retryable?: boolean;
  /** Set while the app is reconnecting to this reply's stream (attempt number). */
  reconnecting?: number;
  /** SEND (P1-B): Stop was tapped; waiting for the bridge to confirm it. */
  stopping?: boolean;
};

export type ChatState = {
  items: ChatItem[];
  /** True from send until the run ends, errors, or is stopped. */
  busy: boolean;
  runId: string | null;
  /** Highest seq applied for the current run; older/duplicate events are dropped. */
  lastSeq: number;
  /**
   * approval.responded choices per run, in order (Hermes answers the oldest
   * pending approval first). Lets the chat's approval cards show "answered".
   */
  approvalAnswers?: Record<string, (string | null)[]>;
  /** R1: approval.responded choices by Hermes approval_id (bound answers). */
  approvalAnswersById?: Record<string, string | null>;
  /** SEND (P1-B): Stop tapped, not yet confirmed (bridge.cancelled or the run's own end). */
  stopping?: boolean;
  /**
   * STEER: messages sent into the running turn, shown as chips after the live reply.
   * Kept apart from `items` on purpose: upstream a steer rides a tool result, never a
   * message, so it has no row in history. Every 'history' action drops them all.
   */
  steers?: SteerChip[];
};

export type SteerChip = { id: string; text: string };

export type ChatAction =
  | { type: 'history'; messages: Message[] }
  | { type: 'send'; localId: string; text: string; queued: boolean }
  /**
   * /retry: the bridge rewinds the last exchange and re-sends its user text.
   * Drop the last user message and everything after it, and show that text
   * again as a new, sending message.
   */
  | { type: 'retrying'; localId: string; text: string; fromId?: string }
  /** Drop a local item that never reached Hermes (a refused /retry); history is refetched after. */
  | { type: 'discard'; localId: string }
  | { type: 'sending'; localId: string }
  | { type: 'sendFailed'; localId: string; error: string }
  /** Send failed before Hermes acknowledged it; it's back in the outbox. */
  | { type: 'requeue'; localId: string }
  | { type: 'event'; event: ChatEvent }
  /** Stop tapped: show "Stopping…" until the bridge confirms. Never an instant 'stopped'. */
  | { type: 'stopping' }
  /** The bridge confirmed the Stop (or there was nothing running to stop). */
  | { type: 'stopped' }
  /** The bridge never confirmed the Stop in time: say so, don't claim it stopped. */
  | { type: 'stopUnconfirmed'; error: string }
  /** 409 turn_uncertain: Hermes may have this message. Not re-sent automatically. */
  | { type: 'uncertain'; localId: string }
  | { type: 'streamFailed'; error: string; retryable?: boolean }
  /** Lost the stream and reconnecting (attempt n), or null when back/given up. */
  | { type: 'reconnecting'; attempt: number | null }
  /** STEER: the bridge accepted `text` into the running turn. Local only; cleared by 'history'. */
  | { type: 'steered'; id: string; text: string };

export const initialChat: ChatState = { items: [], busy: false, runId: null, lastSeq: -1 };

const LIVE: ItemStatus[] = ['queued', 'sending', 'streaming', 'error', 'stopped', 'uncertain'];

/** A tool call known only from history: name, no preview, no timings. */
const pastTool = (name: string): ToolActivity => ({ name, status: 'completed', preview: '', startedAt: null, endedAt: null });

function historyItems(messages: Message[]): ChatItem[] {
  const out: ChatItem[] = [];
  // Tools called since the last user turn, from assistant tool_calls (preferred)
  // or, if a history has none, from the tool-result rows' tool_name.
  let calls: string[] = [];
  let rows: string[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      calls = [];
      rows = [];
      out.push({ id: m.id, role: 'user', content: m.content, status: 'sent', tools: [] });
    } else if (m.role === 'tool') {
      if (m.toolName) rows.push(m.toolName);
    } else if (m.role === 'assistant') {
      calls.push(...(m.toolCalls ?? []));
      // Tool-call-only assistant turns have no visible text; fold them away
      // (unless the bridge turned the whole reply into cards).
      const cards = m.cards ?? [];
      if (!m.content.trim() && cards.length === 0) continue;
      const tools = (calls.length ? calls : rows).map(pastTool);
      calls = [];
      rows = [];
      out.push({ id: m.id, role: 'assistant', content: m.content, status: 'done', tools, cards });
    }
  }
  return out;
}

/**
 * A history refresh replaces the live reply with the settled one, which only
 * knows tool names. Carry the live tool list (previews, durations) over to the
 * settled reply that answers the same user text, so the strip doesn't lose detail
 * the moment a run ends.
 */
function carryLiveTools(prev: ChatItem[], hist: ChatItem[]): ChatItem[] {
  const histIds = new Set(hist.map((it) => it.id));
  let out = hist;
  for (let i = 0; i < prev.length; i++) {
    const live = prev[i];
    if (live.role !== 'assistant' || live.tools.length === 0 || histIds.has(live.id)) continue;
    let u = i - 1;
    while (u >= 0 && prev[u].role !== 'user') u--;
    if (u < 0) continue;
    const text = prev[u].content;
    let hu = -1;
    for (let j = hist.length - 1; j >= 0; j--) {
      if (hist[j].role === 'user' && hist[j].content === text) {
        hu = j;
        break;
      }
    }
    if (hu === -1) continue;
    let target = -1;
    for (let j = hu + 1; j < hist.length && hist[j].role !== 'user'; j++) if (hist[j].role === 'assistant') target = j;
    if (target === -1) continue;
    if (out === hist) out = hist.slice();
    out[target] = { ...out[target], tools: live.tools };
  }
  return out;
}

function updateLastAssistant(items: ChatItem[], fn: (it: ChatItem) => ChatItem, messageId: string | null): ChatItem[] {
  let idx = -1;
  if (messageId) idx = items.findIndex((it) => it.id === messageId);
  if (idx === -1) {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].role === 'assistant' && items[i].status === 'streaming') {
        idx = i;
        break;
      }
    }
  }
  if (idx === -1) {
    const created: ChatItem = { id: messageId ?? `live_${items.length}`, role: 'assistant', content: '', status: 'streaming', tools: [] };
    return [...items, fn(created)];
  }
  const next = items.slice();
  next[idx] = fn(items[idx]);
  return next;
}

/**
 * `keepTools`: the stream dropped but the run goes on on the box (runs outlive
 * connections), so running tools stay running and render as paused; a resume
 * then closes them with their real completion events.
 */
function finishStreaming(items: ChatItem[], status: ItemStatus, error?: string, keepTools = false): ChatItem[] {
  return items.map((it) =>
    it.status === 'streaming' || it.status === 'sending'
      ? {
          ...it,
          status: it.role === 'user' ? (status === 'error' ? 'error' : 'sent') : status,
          error: it.role === 'assistant' ? error : it.error,
          tools: keepTools
            ? it.tools
            : it.tools.map((t) => (t.status === 'running' ? { ...t, status: status === 'done' ? 'completed' : 'failed' } : t)),
        }
      : it,
  );
}

function clearStopping(items: ChatItem[]): ChatItem[] {
  return items.some((it) => it.stopping) ? items.map((it) => (it.stopping ? { ...it, stopping: undefined } : it)) : items;
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'steered':
      return { ...state, steers: [...(state.steers ?? []), { id: action.id, text: action.text }] };
    case 'history': {
      if (state.steers?.length) return chatReducer({ ...state, steers: undefined }, action);
      // Server history is the source of truth for settled messages. Keep only
      // local items that the server can't know about yet (queued/in-flight/failed).
      const live = state.items.filter((it) => LIVE.includes(it.status));
      // While busy the live reply stays alongside history, so only carry once settled.
      const hist = state.busy ? historyItems(action.messages) : carryLiveTools(state.items, historyItems(action.messages));
      if (state.busy) return { ...state, items: [...hist, ...live] };
      return { ...state, items: [...hist, ...live.filter((it) => it.status === 'queued' || it.role === 'user')] };
    }
    case 'send':
      return {
        ...state,
        items: [
          ...state.items,
          { id: action.localId, role: 'user', content: action.text, status: action.queued ? 'queued' : 'sending', tools: [] },
        ],
      };
    case 'retrying': {
      // Edit & resend names the user message to cut from; /retry cuts from the last one.
      let u = action.fromId ? state.items.findIndex((it) => it.id === action.fromId) : -1;
      for (let i = state.items.length - 1; u === -1 && i >= 0; i--) {
        if (state.items[i].role === 'user') {
          u = i;
          break;
        }
      }
      const kept = u === -1 ? state.items : state.items.slice(0, u);
      return {
        ...state,
        items: [...kept, { id: action.localId, role: 'user', content: action.text, status: 'sending', tools: [] }],
      };
    }
    case 'discard':
      return { ...state, busy: false, items: state.items.filter((it) => it.id !== action.localId) };
    case 'sending':
      return {
        ...state,
        busy: true,
        runId: null,
        lastSeq: -1,
        items: state.items.map((it) => (it.id === action.localId ? { ...it, status: 'sending', error: undefined } : it)),
      };
    case 'sendFailed':
      return {
        ...state,
        busy: false,
        items: state.items.map((it) => (it.id === action.localId ? { ...it, status: 'error', error: action.error } : it)),
      };
    case 'requeue':
      return {
        ...state,
        busy: false,
        items: state.items
          .filter((it) => !(it.role === 'assistant' && it.status === 'streaming' && !it.content && it.tools.length === 0))
          .map((it) => (it.id === action.localId ? { ...it, status: 'queued', error: undefined } : it)),
      };
    case 'stopping':
      if (!state.busy) return state;
      return {
        ...state,
        stopping: true,
        items: state.items.map((it) => (it.status === 'streaming' || it.status === 'sending' ? { ...it, stopping: true } : it)),
      };
    case 'stopped':
      return { ...state, busy: false, stopping: false, items: clearStopping(finishStreaming(state.items, 'stopped')) };
    case 'stopUnconfirmed':
      return {
        ...state,
        busy: false,
        stopping: false,
        items: clearStopping(finishStreaming(state.items, 'error', action.error, true)),
      };
    case 'uncertain':
      return {
        ...state,
        busy: false,
        stopping: false,
        items: clearStopping(
          state.items
            .filter((it) => !(it.role === 'assistant' && it.status === 'streaming' && !it.content && it.tools.length === 0))
            .map((it) => (it.id === action.localId ? { ...it, status: 'uncertain', error: undefined } : it)),
        ),
      };
    case 'streamFailed': {
      const failing = new Set(state.items.filter((it) => it.role === 'assistant' && it.status === 'streaming').map((it) => it.id));
      const items = finishStreaming(state.items, 'error', action.error, action.retryable === true).map((it) =>
        failing.has(it.id) ? { ...it, retryable: action.retryable === true, reconnecting: undefined } : it,
      );
      return { ...state, busy: false, stopping: false, items: clearStopping(items) };
    }
    case 'reconnecting': {
      if (action.attempt === null) {
        return { ...state, items: state.items.map((it) => (it.reconnecting !== undefined ? { ...it, reconnecting: undefined } : it)) };
      }
      const attempt = action.attempt;
      // A manual retry revives the failed reply; otherwise mark the streaming one.
      let idx = -1;
      for (let i = state.items.length - 1; i >= 0; i--) {
        const it = state.items[i];
        if (it.role === 'assistant' && (it.status === 'streaming' || (it.status === 'error' && it.retryable))) {
          idx = i;
          break;
        }
      }
      if (idx === -1) return { ...state, busy: true };
      const items = state.items.slice();
      items[idx] = { ...items[idx], status: 'streaming', error: undefined, retryable: false, reconnecting: attempt };
      return { ...state, busy: true, items };
    }
    case 'event':
      return applyEvent(state, action.event);
  }
}

function applyEvent(state: ChatState, ev: ChatEvent): ChatState {
  if (ev.kind !== 'end') {
    if (ev.runId && state.runId && ev.runId !== state.runId && ev.kind !== 'run.started') return state; // stale run
    if (ev.seq !== null && ev.seq <= state.lastSeq && (!ev.runId || ev.runId === state.runId)) return state; // duplicate/replay
  }
  const seqState = ev.kind !== 'end' && ev.seq !== null ? { lastSeq: ev.seq } : {};
  switch (ev.kind) {
    case 'run.started':
      return {
        ...state,
        ...seqState,
        busy: true,
        runId: ev.runId,
        items: state.items.map((it) => (it.status === 'sending' ? { ...it, status: 'sent' } : it)),
      };
    case 'message.started':
      if (state.items.some((it) => it.id === ev.messageId)) return { ...state, ...seqState };
      return {
        ...state,
        ...seqState,
        items: [...state.items, { id: ev.messageId, role: 'assistant', content: '', status: 'streaming', tools: [] }],
      };
    case 'delta':
      if (!ev.text) return { ...state, ...seqState };
      return {
        ...state,
        ...seqState,
        items: updateLastAssistant(state.items, (it) => ({ ...it, content: it.content + ev.text }), ev.messageId),
      };
    case 'tool':
      return {
        ...state,
        ...seqState,
        items: updateLastAssistant(
          state.items,
          (it) => {
            const tools = it.tools.slice();
            // Match the most recent running tool with this name.
            let i = -1;
            for (let j = tools.length - 1; j >= 0; j--) {
              if (tools[j].name === ev.toolName && tools[j].status === 'running') {
                i = j;
                break;
              }
            }
            if (ev.status === 'started' || (ev.status === 'progress' && i === -1)) {
              if (ev.status === 'progress' && ev.toolName === '_thinking') return it;
              tools.push({ name: ev.toolName, status: 'running', preview: ev.preview, startedAt: ev.ts, endedAt: null });
            } else if (i !== -1) {
              const ended = ev.status === 'completed' || ev.status === 'failed';
              tools[i] = {
                ...tools[i],
                status: ev.status === 'progress' ? 'running' : ev.status,
                preview: ev.preview || tools[i].preview,
                startedAt: tools[i].startedAt ?? ev.ts,
                endedAt: ended ? ev.ts : tools[i].endedAt,
                ...(ended && typeof ev.duration === 'number' ? { durationMs: Math.max(0, Math.round(ev.duration * 1000)) } : {}),
              };
            }
            return { ...it, tools };
          },
          ev.messageId,
        ),
      };
    case 'message.done':
      return {
        ...state,
        ...seqState,
        items: updateLastAssistant(
          state.items,
          (it) => ({ ...it, content: ev.content ?? it.content, status: 'done' }),
          ev.messageId,
        ),
      };
    case 'card':
      return {
        ...state,
        items: updateLastAssistant(state.items, (it) => ({ ...it, cards: mergeCards(it.cards ?? [], [ev.card]) }), ev.messageId),
      };
    case 'approval.responded': {
      if (!ev.runId) return { ...state, ...seqState };
      const answers = state.approvalAnswers ?? {};
      const byId = ev.approvalId ? { ...(state.approvalAnswersById ?? {}), [ev.approvalId]: ev.choice } : state.approvalAnswersById;
      return {
        ...state,
        ...seqState,
        approvalAnswers: { ...answers, [ev.runId]: [...(answers[ev.runId] ?? []), ev.choice] },
        ...(byId ? { approvalAnswersById: byId } : {}),
      };
    }
    case 'run.done':
      return { ...state, ...seqState, busy: false, stopping: false, items: clearStopping(finishStreaming(state.items, 'done')) };
    case 'error':
      return { ...state, ...seqState, busy: false, stopping: false, items: clearStopping(finishStreaming(state.items, 'error', ev.message)) };
    case 'cancelled': {
      // The bridge confirmed the Stop. A message still 'sending' never started on the box.
      const items = state.items.map((it) =>
        it.role === 'user' && it.status === 'sending' ? { ...it, status: 'stopped' as const } : it,
      );
      return { ...state, busy: false, stopping: false, items: clearStopping(finishStreaming(items, 'stopped')) };
    }
    case 'end':
      return state.busy
        ? { ...state, busy: false, stopping: false, items: clearStopping(finishStreaming(state.items, 'done')) }
        : state;
  }
}

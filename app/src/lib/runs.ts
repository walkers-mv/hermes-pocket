/**
 * RD-B6 (optional bridge route): per-session run summaries, so a reloaded chat can
 * still say "Worked 42s" for turns whose tool timings history doesn't carry.
 *
 *   GET /sessions/{id}/runs?limit=20 → [{run_id, started_at, ended_at, status, tool_count, duration_s}]
 *   (a bare list or {data: [...]}). 404/405/501 → 'unsupported': the summary shows "Used N tools".
 *
 * Metadata only: no text, no tool arguments.
 */
import { ApiError, type BridgeClient } from './api';
import type { ChatItem } from './chat';

export type RunRecord = {
  runId: string;
  startedAt: number | null;
  endedAt: number | null;
  status: string | null;
  toolCount: number | null;
  durationS: number | null;
};

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

export function parseRuns(raw: unknown): RunRecord[] {
  const list = Array.isArray(raw) ? raw : Array.isArray(obj(raw).data) ? (obj(raw).data as unknown[]) : [];
  const out: RunRecord[] = [];
  for (const r of list) {
    const o = obj(r);
    if (typeof o.run_id !== 'string' || !o.run_id) continue;
    const tc = num(o.tool_count);
    out.push({
      runId: o.run_id,
      startedAt: num(o.started_at),
      endedAt: num(o.ended_at),
      status: typeof o.status === 'string' ? o.status : null,
      toolCount: tc === null ? null : Math.floor(tc),
      durationS: num(o.duration_s),
    });
  }
  // Oldest first, whatever order the bridge used.
  return out.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

const unsupported = (e: unknown) =>
  e instanceof ApiError && (e.status === 405 || e.status === 501 || (e.status === 404 && (e.serverCode === null || e.message === 'Not Found')));

export async function fetchRuns(client: Pick<BridgeClient, 'request'>, sessionId: string, limit = 20): Promise<RunRecord[] | 'unsupported'> {
  try {
    return parseRuns(await client.request(`/sessions/${encodeURIComponent(sessionId)}/runs?limit=${limit}`, { timeoutMs: 8_000 }));
  } catch (e) {
    if (unsupported(e)) return 'unsupported';
    throw e;
  }
}

/**
 * Durations for settled replies whose own tool timings are unknown. Runs and
 * replies-with-tools are paired newest-first; a pair counts only when the run's
 * tool_count equals the reply's tool count, and pairing stops at the first
 * mismatch (no guessing past a gap). Keyed by item id.
 */
export function runDurations(items: readonly ChatItem[], runs: readonly RunRecord[]): Record<string, number> {
  const out: Record<string, number> = {};
  const replies = items.filter((it) => it.role === 'assistant' && it.tools.length > 0 && it.status === 'done');
  const withTools = runs.filter((r) => (r.toolCount ?? 0) > 0);
  for (let i = replies.length - 1, j = withTools.length - 1; i >= 0 && j >= 0; i--, j--) {
    const it = replies[i];
    const r = withTools[j];
    if (r.toolCount !== it.tools.length) break;
    const s = r.durationS ?? (r.startedAt !== null && r.endedAt !== null ? r.endedAt - r.startedAt : null);
    if (s !== null && s >= 0) out[it.id] = Math.round(s * 1000);
  }
  return out;
}

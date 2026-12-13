/**
 * A1: send pending crash reports to the bridge (POST /diagnostics/crash), on
 * start and on foreground. Policy:
 *   - delete on 2xx (201 stored, 200 duplicate of a retried upload);
 *   - delete on a permanent refusal (400 invalid, 413 too large): it can never succeed;
 *   - keep on anything else (offline, 5xx, 401, an old bridge's 404) and stop for now;
 *   - keep at most KEEP (newest), drop any older than MAX_AGE_S, drop unreadable files.
 * Never logs or reports a report's content.
 */
import type { HermesCrashNative } from '../../../modules/hermes-crash';
import { ApiError, type BridgeClient } from '../api';

export const KEEP = 20;
export const MAX_AGE_S = 14 * 86400;

type Native = Pick<HermesCrashNative, 'list' | 'remove'>;
type Req = Pick<BridgeClient, 'request'>;

export type UploadResult = { sent: number; dropped: number; kept: number };

export type CrashBody = {
  id?: string;
  kind: 'native' | 'js';
  app_version: string;
  version_code?: number;
  thread?: string;
  exception: string;
  message: string;
  stack: string;
  occurred_at: number;
};

/** The wire body from a report file, or null if it's not a report. */
export function toBody(json: string): CrashBody | null {
  let o: Record<string, unknown>;
  try {
    const v = JSON.parse(json);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    o = v as Record<string, unknown>;
  } catch {
    return null;
  }
  const s = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : null);
  const kind = o.kind === 'native' || o.kind === 'js' ? o.kind : null;
  const at = typeof o.occurred_at === 'number' && Number.isFinite(o.occurred_at) ? o.occurred_at : null;
  const exception = s('exception');
  if (!kind || at === null || !exception) return null;
  const body: CrashBody = {
    kind,
    app_version: s('app_version') || 'unknown',
    exception,
    message: s('message') ?? '',
    stack: s('stack') ?? '',
    occurred_at: at,
  };
  const id = s('id');
  if (id) body.id = id;
  if (typeof o.version_code === 'number' && Number.isInteger(o.version_code)) body.version_code = o.version_code;
  const thread = s('thread');
  if (thread) body.thread = thread;
  return body;
}

const permanent = (e: unknown) => e instanceof ApiError && (e.status === 400 || e.status === 413);

let inFlight: Promise<UploadResult> | null = null;

/** Single-flight: a second call while one runs gets the same promise. */
export function uploadPending(client: Req, native: Native | null, nowS: number = Date.now() / 1000): Promise<UploadResult> {
  if (!native) return Promise.resolve({ sent: 0, dropped: 0, kept: 0 });
  if (!inFlight) {
    inFlight = run(client, native, nowS).finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

async function run(client: Req, native: Native, nowS: number): Promise<UploadResult> {
  const out: UploadResult = { sent: 0, dropped: 0, kept: 0 };
  const files = await native.list(); // oldest first
  const drop = async (name: string) => {
    await native.remove(name).catch(() => false);
    out.dropped++;
  };
  const candidates: { name: string; body: CrashBody }[] = [];
  for (const f of files) {
    const body = toBody(f.json);
    if (!body || nowS - body.occurred_at > MAX_AGE_S) await drop(f.name);
    else candidates.push({ name: f.name, body });
  }
  candidates.sort((a, b) => a.body.occurred_at - b.body.occurred_at);
  while (candidates.length > KEEP) await drop(candidates.shift()!.name);
  for (let i = 0; i < candidates.length; i++) {
    const { name, body } = candidates[i];
    try {
      await client.request('/diagnostics/crash', { method: 'POST', body, timeoutMs: 15_000 });
      await native.remove(name).catch(() => false);
      out.sent++;
    } catch (e) {
      if (permanent(e)) {
        await drop(name);
        continue;
      }
      out.kept = candidates.length - i; // offline / 5xx / 401 / old bridge: retry next time
      break;
    }
  }
  return out;
}

/** Test hook. */
export function _resetForTests() {
  inFlight = null;
}

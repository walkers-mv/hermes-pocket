/**
 * W3b-A Agent tab: what the box is running, read-only (D11, D12).
 *
 * Bridge contract (W3b-B; bridge side: bridge/README.md):
 *   GET    /agent/status  → {bridge, gateway, patches, model, jobs, devices, errors?}
 *                           any part that failed is null and named in `errors`
 *   GET    /agent/memory  → {memory, user, persona}: each {text, mtime (epoch s)} | null,
 *                           plus errors: {name: message} when a part failed
 *   GET    /agent/skills  → {data: [{name, description, category}]} (same as /skills)
 *   DELETE /devices/{id}  → 204; 409 cannot_revoke_self; 404 unknown / another user's
 *
 * Parsers are lenient: a missing or malformed part becomes null, never a throw,
 * so one bad field can't blank the whole screen. Nothing here logs content.
 */
import type { BridgeClient } from './api';
import { ApiError } from './api';
import { parseRulesStatus, parseSkillList, type RulesStatus, type Skill } from './protocol';

type Req = Pick<BridgeClient, 'request'>;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const isObj = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

/** epoch s, epoch ms or ISO → epoch s. */
export function epochSec(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.floor(v / 1000) : v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : Math.floor(t / 1000);
  }
  return null;
}

export type BridgeInfo = {
  version: string | null;
  commit: string | null;
  startedAt: number | null;
  /** The checkout's HEAD moved since the bridge started: a restart is pending. */
  undeployed: boolean;
  chatPath: string | null;
};
export type PlatformState = { state: string | null; error: string | null };
export type GatewayInfo = {
  state: string | null;
  version: string | null;
  activeAgents: number | null;
  busy: boolean | null;
  telegram: PlatformState | null;
};
export type Patch = { name: string; applied: boolean; detail: string | null };
export type ModelInfo = { default: string | null; fallbacks: string[]; routes: string[] };
export type JobsInfo = { total: number; paused: number };
export type Device = { id: string; name: string; lastSeen: number | null; thisDevice: boolean };
export type PartError = { part: string; message: string };

export type AgentStatus = {
  bridge: BridgeInfo | null;
  gateway: GatewayInfo | null;
  patches: Patch[] | null;
  model: ModelInfo | null;
  jobs: JobsInfo | null;
  devices: Device[] | null;
  errors: PartError[];
  /** HARDEN R1: Block-rules enforcement; null on a bridge that doesn't report it. */
  rules: RulesStatus | null;
  /** A1: this user's app crashes; null on a bridge that doesn't report them. */
  crashes: CrashSummary | null;
};

export type CrashLast = { appVersion: string | null; exception: string; occurredAt: number | null };
export type CrashSummary = { count7d: number; count24h: number; last: CrashLast | null };
export type CrashItem = {
  id: string;
  kind: string;
  appVersion: string | null;
  versionCode: number | null;
  exception: string;
  topFrame: string | null;
  occurredAt: number | null;
};

/** `errors` as {part: message} or [{part|name|field, message}] or [string]. */
export function parseErrors(raw: unknown): PartError[] {
  if (Array.isArray(raw)) {
    return raw
      .map((e): PartError | null => {
        if (typeof e === 'string') return { part: '', message: e };
        const o = obj(e);
        const message = str(o.message) ?? str(o.error);
        return message ? { part: str(o.part) ?? str(o.name) ?? str(o.field) ?? '', message } : null;
      })
      .filter((e): e is PartError => e !== null);
  }
  return Object.entries(obj(raw))
    .map(([part, m]) => ({ part, message: str(m) ?? str(obj(m).message) ?? 'failed' }));
}

function parseBridge(raw: unknown): BridgeInfo | null {
  if (!isObj(raw)) return null;
  const o = obj(raw);
  return {
    version: str(o.version),
    commit: str(o.commit),
    startedAt: epochSec(o.started_at),
    undeployed: o.undeployed === true,
    chatPath: str(o.chat_path),
  };
}

function parsePlatform(raw: unknown): PlatformState | null {
  if (typeof raw === 'string') return { state: raw, error: null };
  if (!isObj(raw)) return null;
  const o = obj(raw);
  return { state: str(o.state), error: str(o.error) ?? str(o.error_message) };
}

function parseGateway(raw: unknown): GatewayInfo | null {
  if (!isObj(raw)) return null;
  const o = obj(raw);
  return {
    state: str(o.state),
    version: str(o.version),
    activeAgents: num(o.active_agents),
    busy: bool(o.busy),
    telegram: parsePlatform(obj(o.platforms).telegram),
  };
}

function parsePatches(raw: unknown): Patch[] | null {
  if (!Array.isArray(raw)) return null;
  const out: Patch[] = [];
  for (const p of raw) {
    const o = obj(p);
    const name = str(o.name);
    if (name) out.push({ name, applied: o.applied === true, detail: str(o.detail) });
  }
  return out;
}

const strList = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => str(x) ?? str(obj(x).model) ?? str(obj(x).name)).filter((x): x is string => !!x) : []);

/** routes: {name: model} | [{name, model}] | [string] → "name → model" lines. */
function routeLines(v: unknown): string[] {
  if (Array.isArray(v)) {
    return v
      .map((r) => {
        if (typeof r === 'string') return r;
        const o = obj(r);
        const name = str(o.name) ?? str(o.route);
        const model = str(o.model);
        return name && model ? `${name} → ${model}` : (name ?? model);
      })
      .filter((x): x is string => !!x);
  }
  return Object.entries(obj(v)).map(([k, m]) => {
    const model = str(m) ?? str(obj(m).model);
    return model ? `${k} → ${model}` : k;
  });
}

function parseModel(raw: unknown): ModelInfo | null {
  if (!isObj(raw)) return null;
  const o = obj(raw);
  return { default: str(o.default) ?? str(obj(o.default).model), fallbacks: strList(o.fallbacks), routes: routeLines(o.routes) };
}

function parseJobs(raw: unknown): JobsInfo | null {
  if (!isObj(raw)) return null;
  const o = obj(raw);
  const total = num(o.total);
  return total === null ? null : { total, paused: num(o.paused) ?? 0 };
}

function parseDevices(raw: unknown): Device[] | null {
  if (!Array.isArray(raw)) return null;
  const out: Device[] = [];
  for (const d of raw) {
    const o = obj(d);
    const id = typeof o.id === 'number' ? String(o.id) : str(o.id);
    if (id) out.push({ id, name: str(o.name) ?? 'Unnamed device', lastSeen: epochSec(o.last_seen), thisDevice: o.this_device === true });
  }
  return out;
}

export function parseAgentStatus(raw: unknown): AgentStatus {
  const o = obj(raw);
  return {
    bridge: parseBridge(o.bridge),
    gateway: parseGateway(o.gateway),
    patches: parsePatches(o.patches),
    model: parseModel(o.model),
    jobs: parseJobs(o.jobs),
    devices: parseDevices(o.devices),
    errors: parseErrors(o.errors),
    rules: parseRulesStatus(o.rules),
    crashes: parseCrashSummary(o.crashes),
  };
}

// ------------------------------------------------------------ A1 crashes

export function parseCrashSummary(raw: unknown): CrashSummary | null {
  if (!isObj(raw)) return null;
  const o = obj(raw);
  const count7d = num(o.count_7d);
  if (count7d === null) return null;
  const l = obj(o.last);
  const exception = str(l.exception);
  return {
    count7d,
    count24h: num(o.count_24h) ?? 0,
    last: exception ? { exception, appVersion: str(l.app_version), occurredAt: epochSec(l.occurred_at) } : null,
  };
}

export function parseCrashList(raw: unknown): CrashItem[] {
  const data = obj(raw).data;
  if (!Array.isArray(data)) return [];
  const out: CrashItem[] = [];
  for (const d of data) {
    const o = obj(d);
    const id = typeof o.id === 'number' ? String(o.id) : str(o.id);
    const exception = str(o.exception);
    if (!id || !exception) continue;
    out.push({
      id,
      kind: str(o.kind) ?? 'native',
      appVersion: str(o.app_version),
      versionCode: num(o.version_code),
      exception,
      topFrame: str(o.top_frame),
      occurredAt: epochSec(o.occurred_at),
    });
  }
  return out;
}

/** `java.util.regex.PatternSyntaxException` → `PatternSyntaxException`. */
export const shortException = (e: string) => e.split('.').filter(Boolean).pop() ?? e;

/** The Agent tab's "Crashes (7 days)" row; red while a crash is under a day old. */
export function crashRow(c: CrashSummary | null): { label: string; value: string; tone: 'ok' | 'bad' | 'dim' } | null {
  if (!c) return null;
  return { label: 'Crashes (7 days)', value: String(c.count7d), tone: c.count24h > 0 ? 'bad' : c.count7d > 0 ? 'dim' : 'ok' };
}

export async function fetchCrashes(client: Req): Promise<CrashItem[]> {
  return parseCrashList(await client.request('/diagnostics/crashes?limit=50'));
}

/** HARDEN R1: the Agent tab's "Approval rules" row. */
export function rulesRow(r: RulesStatus | null): { value: string; tone: 'ok' | 'bad' | 'dim' } | null {
  if (!r) return null;
  if (r.enforced === false) return { value: 'Block rules NOT enforced', tone: 'bad' };
  if (r.enforced === null) return { value: 'Unknown', tone: 'dim' };
  return { value: r.state === 'no_rules' ? 'No Block rules set' : 'Block rules enforced', tone: 'ok' };
}

/** Patch banner: red when any patch is off, so the user re-applies after a `hermes update`. */
export type PatchSummary =
  | { tone: 'ok'; text: string }
  | { tone: 'bad'; text: string; missing: string[] }
  | { tone: 'unknown'; text: string };

export function patchSummary(patches: Patch[] | null): PatchSummary {
  if (patches === null) return { tone: 'unknown', text: 'Couldn’t check the Hermes patches.' };
  if (patches.length === 0) return { tone: 'unknown', text: 'No patches reported.' };
  const missing = patches.filter((p) => !p.applied).map((p) => p.name);
  if (missing.length === 0) return { tone: 'ok', text: `All ${patches.length} patches applied.` };
  return {
    tone: 'bad',
    missing,
    text: `${missing.length} of ${patches.length} patch${patches.length === 1 ? '' : 'es'} not applied. Re-apply after a hermes update.`,
  };
}

/** D11: Telegram is status only, no switch. */
export function telegramText(g: GatewayInfo | null): { text: string; tone: 'ok' | 'bad' | 'dim' } {
  if (!g) return { text: 'Unknown', tone: 'dim' };
  const t = g.telegram;
  if (!t || !t.state) return { text: 'Not configured', tone: 'dim' };
  const ok = /^(connected|running|ok|ready|active)$/i.test(t.state);
  return { text: t.error ? `${t.state}: ${t.error}` : t.state, tone: ok && !t.error ? 'ok' : 'bad' };
}

/** Human names for failed parts. */
const PART_LABEL: Record<string, string> = {
  bridge: 'bridge',
  gateway: 'gateway',
  patches: 'patches',
  model: 'model',
  jobs: 'jobs',
  devices: 'devices',
};
export const partLabel = (p: string) => PART_LABEL[p] ?? p;

export async function fetchAgentStatus(client: Req): Promise<AgentStatus> {
  return parseAgentStatus(await client.request('/agent/status'));
}

// --------------------------------------------------------------- memory (D12)

export type DocKey = 'memory' | 'user' | 'persona';
export const DOC_TITLES: Record<DocKey, string> = { memory: 'Memory', user: 'About you', persona: 'Persona' };
export const DOC_FILES: Record<DocKey, string> = { memory: 'MEMORY.md', user: 'USER.md', persona: 'SOUL.md' };
export const isDocKey = (v: unknown): v is DocKey => v === 'memory' || v === 'user' || v === 'persona';

export type MemoryDoc = { text: string; mtime: number | null };
export type AgentMemory = Record<DocKey, MemoryDoc | null> & { errors: PartError[] };

function parseDoc(raw: unknown): MemoryDoc | null {
  if (typeof raw === 'string') return { text: raw, mtime: null };
  if (!isObj(raw)) return null;
  const o = obj(raw);
  return typeof o.text === 'string' ? { text: o.text, mtime: epochSec(o.mtime) } : null;
}

export function parseAgentMemory(raw: unknown): AgentMemory {
  const o = obj(raw);
  return { memory: parseDoc(o.memory), user: parseDoc(o.user), persona: parseDoc(o.persona), errors: parseErrors(o.errors) };
}

export async function fetchAgentMemory(client: Req): Promise<AgentMemory> {
  return parseAgentMemory(await client.request('/agent/memory'));
}

export async function fetchAgentSkills(client: Req): Promise<Skill[]> {
  return parseSkillList(await client.request('/agent/skills'));
}

/** Skills as one markdown page, grouped by category. */
export function skillsMarkdown(skills: Skill[]): string {
  if (skills.length === 0) return '_No skills installed._';
  const groups = new Map<string, Skill[]>();
  for (const s of skills) {
    const k = s.category ?? 'Other';
    groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  const keys = [...groups.keys()].sort((a, b) => (a === 'Other' ? 1 : b === 'Other' ? -1 : a.localeCompare(b)));
  return keys
    .map((k) => {
      const lines = groups
        .get(k)!
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((s) => `- **${s.name}**${s.description ? ` — ${s.description}` : ''}`);
      return `### ${k}\n\n${lines.join('\n')}`;
    })
    .join('\n\n');
}

// ------------------------------------------------------------------ devices

/** Never offered for this phone: revoking yourself is "Unpair" in Settings. */
export const canRevoke = (d: Device) => !d.thisDevice;

export async function revokeDevice(client: Req, id: string): Promise<void> {
  await client.request(`/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function revokeErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 409) return 'That’s this phone. To disconnect it, use Unpair in Settings.';
    if (e.status === 404) return 'That device is already gone. Pull down to refresh.';
    if (e.status === 405) return 'Your bridge can’t revoke devices yet. Use hermes-mobile devices revoke on the box.';
  }
  return e instanceof Error ? e.message : 'Try again when connected.';
}

/** An older bridge without the W3b route. */
export const routeMissing = (e: unknown) => e instanceof ApiError && (e.status === 405 || e.status === 501 || (e.status === 404 && e.message === 'Not Found'));

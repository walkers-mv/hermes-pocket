/**
 * Push over UnifiedPush (D5): the JS half. The native module
 * (modules/hermes-push) registers with the distributor (ntfy), sends the
 * endpoint to the bridge, and on a push fetches GET /notifications/{event_id}
 * and posts the notification itself, so no JS runs on the push path. This file
 * holds the rules both halves share (payload, deep links; fixtures in
 * modules/hermes-push/fixtures/payloads.json), the Settings state machine, and
 * the no-op fallback when there's no native module or no distributor.
 *
 * Never logs the endpoint, the token or any notification content.
 */
import { PermissionsAndroid, Platform } from 'react-native';
import { HermesPush, type HermesPushNative, type NativePushState } from '../../modules/hermes-push';

/** Must match bridge notify.KINDS and Payload.kt. */
export const PUSH_KINDS = ['approval', 'alert', 'brief', 'run_finished', 'job_failed'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];
export type PushPing = { event_id: string; kind: PushKind };

const MAX_PING_BYTES = 1024;
const EVENT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const DATA_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function utf8Length(s: string): number {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
}

/**
 * A push body is exactly {"event_id", "kind"}: two plain strings, nothing else.
 * Any extra field (title, body, data, …) means someone put content in a push,
 * and it's dropped.
 */
export function parsePushPing(raw: string): PushPing | null {
  if (!raw || utf8Length(raw) > MAX_PING_BYTES || raw.includes('\\')) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).sort();
  if (keys.length !== 2 || keys[0] !== 'event_id' || keys[1] !== 'kind') return null;
  const { event_id, kind } = o;
  if (typeof event_id !== 'string' || !EVENT_ID_RE.test(event_id)) return null;
  if (typeof kind !== 'string' || !(PUSH_KINDS as readonly string[]).includes(kind)) return null;
  return { event_id, kind: kind as PushKind };
}

/** Where a notification tap goes: the chat it's about, else the Kanban task (dispatcher gate alerts), else its Inbox item. */
export function linkFor(eventId: string, sessionId: string | null | undefined, taskId?: string | null): string {
  if (sessionId && DATA_VALUE_RE.test(sessionId)) return `hermes://session/${encodeURIComponent(sessionId)}`;
  if (taskId && DATA_VALUE_RE.test(taskId)) return `hermes://kanban/${encodeURIComponent(taskId)}`;
  return `hermes://inbox/${eventId}`;
}

/**
 * expo-router +native-intent hook, last rule (APP-03): an allowlist. Anything
 * that reaches here from outside the app (another app, a web page, an
 * agent-written link) only ever lands on one of these, with no query params:
 *   hermes://session/<id>  → /session/<id>
 *   hermes://inbox/<event> → /inbox/<event>
 *   hermes://kanban/<task> → /kanban/<task>
 * (wiki and shortcut links are matched first by routeForWikiPath and
 * routeForEntryPath). A malformed id, an unknown path or any other shape goes
 * to the chat list.
 */
/** Static screens under /kanban that a task id must not alias. */
const KANBAN_SCREENS = new Set(['index', 'timeline', 'dispatcher']);

export function routeForSystemPath(path: string): string {
  const m = /^(?:hermes:\/\/|\/)?(inbox|session|kanban)\/([^/?#]+)\/?(?:[?#].*)?$/.exec(path);
  if (!m) return '/';
  let id: string;
  try {
    id = decodeURIComponent(m[2]);
  } catch {
    return '/';
  }
  if (m[1] === 'inbox') return EVENT_ID_RE.test(id) ? `/inbox/${id}` : '/';
  if (!DATA_VALUE_RE.test(id) || (m[1] === 'kanban' && KANBAN_SCREENS.has(id))) return '/';
  return `/${m[1]}/${encodeURIComponent(id)}`;
}

export type NotificationItem = {
  eventId: string;
  kind: PushKind;
  title: string;
  body: string;
  sessionId: string | null;
  /** Dispatcher gate alerts: the Kanban task the tap opens. */
  taskId: string | null;
  createdAt: number | null;
};

/** GET /notifications/{event_id} → item, or null if it isn't the one asked for or is malformed. */
export function parseNotificationItem(raw: unknown, eventId: string): NotificationItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (o.event_id !== eventId || typeof o.title !== 'string' || !o.title.trim()) return null;
  if (typeof o.kind !== 'string' || !(PUSH_KINDS as readonly string[]).includes(o.kind)) return null;
  const data = o.data && typeof o.data === 'object' ? (o.data as Record<string, unknown>) : {};
  const sid = typeof data.session_id === 'string' && DATA_VALUE_RE.test(data.session_id) ? data.session_id : null;
  const tid = typeof data.task_id === 'string' && DATA_VALUE_RE.test(data.task_id) ? data.task_id : null;
  return {
    eventId,
    kind: o.kind as PushKind,
    title: o.title,
    body: typeof o.body === 'string' ? o.body : '',
    sessionId: sid,
    taskId: tid,
    createdAt: typeof o.created_at === 'number' ? o.created_at : null,
  };
}

// ---------------------------------------------------------------- state machine

export type PushState =
  | { kind: 'unsupported' }
  | { kind: 'not_paired' }
  | { kind: 'no_distributor' }
  | { kind: 'off' }
  | { kind: 'registering' }
  | { kind: 'registered'; origin: string | null; notificationsEnabled: boolean }
  | { kind: 'error'; message: string; retry: boolean };

export type PushInputs = {
  /** The native module exists (Android build with hermes-push). */
  supported: boolean;
  paired: boolean;
  distributors: readonly string[];
  native: NativePushState | null;
  /** A register() call is in flight and no endpoint has come back yet. */
  registering: boolean;
};

const FAILED_COPY: Record<string, string> = {
  ACTION_REQUIRED: 'ntfy needs attention: open it and check that UnifiedPush is enabled and you’re signed in.',
  NETWORK: 'ntfy couldn’t reach its server. Check Tailscale, then retry.',
  VAPID_REQUIRED: 'The push server wants a VAPID key, which Hermes doesn’t use. Check ntfy’s server setting.',
  INTERNAL_ERROR: 'ntfy reported an internal error. Retry.',
};

export function derivePushState(i: PushInputs): PushState {
  if (!i.supported) return { kind: 'unsupported' };
  if (!i.paired) return { kind: 'not_paired' };
  if (i.distributors.length === 0) return { kind: 'no_distributor' };
  const status = i.native?.status ?? null;
  const [word, detail] = status ? status.split(':', 2) : [null, undefined];
  if (word === 'registered') {
    return { kind: 'registered', origin: i.native?.endpointOrigin ?? null, notificationsEnabled: i.native?.notificationsEnabled ?? false };
  }
  if (i.registering) return { kind: 'registering' };
  switch (word) {
    case null:
      return { kind: 'off' };
    case 'unregistered':
      return { kind: 'off' };
    case 'no_credentials':
      return { kind: 'not_paired' };
    case 'bridge_unreachable':
      return { kind: 'error', message: 'Couldn’t reach the bridge to register. Check Tailscale, then retry.', retry: true };
    case 'bridge_rejected':
      return {
        kind: 'error',
        message:
          detail === '400'
            ? 'The bridge refused this push server. In ntfy, set the default server to the box’s ntfy address (not ntfy.sh), then retry.'
            : `The bridge refused the registration (HTTP ${detail ?? '?'}).`,
        retry: true,
      };
    case 'registration_failed':
      return { kind: 'error', message: FAILED_COPY[detail ?? ''] ?? 'Registration failed. Retry.', retry: true };
    default:
      return { kind: 'error', message: 'Unknown push status. Retry.', retry: true };
  }
}

export const PUSH_COPY: Record<PushState['kind'], string> = {
  unsupported: 'Not available in this build',
  not_paired: 'Not paired',
  no_distributor: 'No distributor: install ntfy',
  off: 'Off',
  registering: 'Registering…',
  registered: 'Registered',
  error: 'Problem',
};

// ---------------------------------------------------------------- controller

export type PushCreds = { baseUrl: string; token: string; deviceName: string };

type Listener = () => void;

/**
 * Owns the native module's lifecycle. Every app start with a pairing calls
 * register() again (the UnifiedPush spec recommends it; ntfy hands back the
 * same endpoint), unless the user turned push off.
 */
export class PushController {
  private inputs: PushInputs;
  private snapshot: PushState;
  private listeners = new Set<Listener>();

  constructor(
    private readonly native: HermesPushNative | null,
    private readonly requestPermission: () => Promise<boolean> = async () => true,
  ) {
    this.inputs = { supported: native !== null, paired: false, distributors: [], native: null, registering: false };
    this.snapshot = derivePushState(this.inputs);
    native?.addListener('onPushStatus', (s) => this.update({ native: s, registering: false }));
  }

  get state(): PushState {
    return this.snapshot;
  }

  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  getSnapshot = (): PushState => this.snapshot;

  private update(patch: Partial<PushInputs>) {
    this.inputs = { ...this.inputs, ...patch };
    const next = derivePushState(this.inputs);
    if (JSON.stringify(next) !== JSON.stringify(this.snapshot)) {
      this.snapshot = next;
      for (const l of this.listeners) l();
    }
  }

  private refresh() {
    if (!this.native) return;
    this.update({ distributors: this.native.getDistributors(), native: this.native.getState() });
  }

  /** Call whenever the pairing changes (start-up, pair, new bridge URL), with null when unpaired. */
  async sync(creds: PushCreds | null): Promise<void> {
    if (!this.native) return;
    if (!creds) {
      await this.native.unpair();
      this.update({ paired: false, registering: false, distributors: this.native.getDistributors(), native: this.native.getState() });
      return;
    }
    await this.native.setCredentials(creds.baseUrl, creds.token, creds.deviceName);
    this.update({ paired: true, distributors: this.native.getDistributors(), native: this.native.getState() });
    const status = this.inputs.native?.status ?? null;
    // First pairing registers too; only an explicit "turn off" (unregistered) sticks.
    if (this.inputs.distributors.length > 0 && status !== 'unregistered') await this.register();
  }

  /** Turn push on (or retry). Resolves with the state after the request goes out. */
  async register(): Promise<PushState> {
    if (!this.native || !this.inputs.paired) return this.snapshot;
    this.refresh();
    if (this.inputs.distributors.length === 0) return this.snapshot;
    await this.requestPermission();
    this.update({ registering: true });
    try {
      const r = await this.native.register();
      if (r === 'no_distributor') this.update({ registering: false, distributors: [] });
    } catch {
      this.update({ registering: false });
    }
    this.refresh();
    return this.snapshot;
  }

  /** Turn push off but stay paired. */
  async unregister(): Promise<void> {
    if (!this.native) return;
    await this.native.unregister();
    this.update({ registering: false });
    this.refresh();
  }

  /** Unpair: endpoint dropped at ntfy and the bridge, native token copy deleted. */
  async unpair(): Promise<void> {
    await this.sync(null);
  }

  /** Re-read native state (e.g. when the app comes back to the foreground). */
  recheck(): void {
    this.refresh();
  }
}

async function androidPermission(): Promise<boolean> {
  if (Platform.OS !== 'android' || Number(Platform.Version) < 33) return true;
  const r = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  return r === PermissionsAndroid.RESULTS.GRANTED;
}

/** The app's one controller. With no native module every call is a no-op and the state is 'unsupported'. */
export const push = new PushController(HermesPush, androidPermission);

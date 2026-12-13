/**
 * Wave 2 (K16/K17, D22): turn the bridge's todo index into the phone's armed set.
 * Pure: no network, no native calls, no logging (task text is content).
 *
 *   GET /wiki/tasks?open=1&undated=1&to=<today+30> → {items: [{key, page_id, page_title, text,
 *       done, date, time, alarm, every, indent, root, scope, line}], count, warnings}
 *
 * One call feeds both the alarms (dated, from yesterday on) and the agenda (which also
 * wants older overdue items and the undated ones), so the persisted copy is that one list.
 *
 * Kinds (plan "Todos, reminders and alarms"):
 *   date + time + !  → 'alarm'    at the wall-clock time
 *   date + time      → 'reminder' at the wall-clock time
 *   date only        → one 'digest' per day at DIGEST_HOUR listing that day's date-only todos
 * Times are floating wall clock: resolved to epoch here, on the phone, in its current zone
 * (`deviceZone`; every function takes a Zone so tests can pin one). A DST gap time (02:30
 * on spring-forward day) fires at the shifted instant (03:30); an ambiguous one (01:30 on
 * fall-back day) fires at its first occurrence.
 * `every:` is not acted on yet (K19): an item is armed for its written date only.
 * Items up to MISSED_WINDOW_MS late stay in the set: the module skips arming a past item,
 * but posts its one quiet "missed" notification only for a key still in arm()'s input.
 * Older ones are dropped. The module owns time-zone changes (it keeps each item's wall
 * clock) and re-arms at app start, so the reconcile never re-arms for those.
 * At most MAX_ARMED: upcoming items first (soonest first), then the most recent late ones.
 */
import type { ArmItem } from './alarms';

export const MAX_ARMED = 200;
/** The module's "missed" window (< 24 h late). */
export const MISSED_WINDOW_MS = 24 * 3_600_000;
export const DIGEST_HOUR = 8;
/** How far ahead the fetch reaches (the module re-arms from its own copy in between). */
export const HORIZON_DAYS = 30;

export type TaskItem = {
  key: string;
  pageId: string;
  pageTitle: string;
  root: string | null;
  text: string;
  done: boolean;
  date: string | null;
  time: string | null;
  alarm: boolean;
  every: string | null;
};

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const KEY_RE = /^tk_[0-9a-f]{16}$/;

/** Lenient: an item without a key, a page or text is dropped; a bad date/time is treated as absent. */
export function parseTaskItems(raw: unknown): TaskItem[] {
  const list = obj(raw).items;
  if (!Array.isArray(list)) return [];
  const out: TaskItem[] = [];
  for (const r of list) {
    const o = obj(r);
    const key = str(o.key);
    const pageId = str(o.page_id);
    const text = typeof o.text === 'string' ? o.text : null;
    if (!key || !KEY_RE.test(key) || !pageId || text === null) continue;
    const date = str(o.date) && DATE_RE.test(o.date as string) ? (o.date as string) : null;
    const time = date && str(o.time) && TIME_RE.test(o.time as string) ? (o.time as string) : null;
    out.push({
      key,
      pageId,
      pageTitle: str(o.page_title) ?? '',
      root: str(o.root),
      text,
      done: o.done === true,
      date,
      time,
      alarm: o.alarm === true && time !== null,
      every: str(o.every),
    });
  }
  return out;
}

// ------------------------------------------------------------- local time

/** Wall-clock fields of an instant in some zone (month 1-12). */
export type WallParts = { y: number; mo: number; d: number; h: number; mi: number };
/** A time zone, reduced to the one question the conversion needs. */
export type Zone = { parts(ms: number): WallParts };

/** The phone's zone, as Date's local getters see it (the default everywhere). */
export const deviceZone: Zone = {
  parts(ms) {
    const x = new Date(ms);
    return { y: x.getFullYear(), mo: x.getMonth() + 1, d: x.getDate(), h: x.getHours(), mi: x.getMinutes() };
  },
};

/** A named IANA zone via Intl (tests: Jest can't switch the process zone per test). */
export function ianaZone(timeZone: string): Zone {
  const f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  return {
    parts(ms) {
      const p: Record<string, number> = {};
      for (const x of f.formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value);
      return { y: p.year, mo: p.month, d: p.day, h: p.hour % 24, mi: p.minute };
    },
  };
}

const pad = (n: number) => String(n).padStart(2, '0');
const MIN = 60_000;
const DAY = 86_400_000;

/** YYYY-MM-DD of an instant, in the zone. */
export function localDate(ms: number, zone: Zone = deviceZone): string {
  const p = zone.parts(ms);
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
}

/** YYYY-MM-DD `n` calendar days after `date` (n may be negative). Pure calendar math. */
export function addDays(date: string, n: number): string {
  const m = DATE_RE.exec(date);
  if (!m) return date;
  const x = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + n));
  return `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`;
}

/** The zone's UTC offset (ms, east positive) at an instant. */
function offsetAt(ms: number, zone: Zone): number {
  const t = Math.floor(ms / MIN) * MIN;
  const p = zone.parts(t);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi) - t;
}

/**
 * Floating wall clock → epoch ms in the zone (default: the phone's). Engine-independent:
 * only `zone.parts` is trusted. The offsets a day either side are the only candidates
 * (DST changes are months apart); the earliest that shows the wanted wall time wins, so
 * an ambiguous fall-back time fires at its first occurrence. If neither does, the time is
 * in a spring-forward gap and fires at the shifted instant (the offset from before the
 * gap, as ECMAScript's Date does: 02:30 → 03:30).
 */
export function wallClockToEpoch(date: string, time: string | null, fallbackHour = 0, zone: Zone = deviceZone): number | null {
  const dm = DATE_RE.exec(date);
  if (!dm) return null;
  let h = fallbackHour;
  let mi = 0;
  if (time !== null) {
    const tm = TIME_RE.exec(time);
    if (!tm) return null;
    h = +tm[1];
    mi = +tm[2];
  }
  const y = +dm[1];
  const mo = +dm[2];
  const d = +dm[3];
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  if (!Number.isFinite(naive)) return null;
  const before = offsetAt(naive - DAY, zone);
  const after = offsetAt(naive + DAY, zone);
  const candidates = [...new Set([before, after])].map((off) => naive - off).sort((a, b) => a - b);
  for (const t of candidates) {
    const p = zone.parts(t);
    if (p.y === y && p.mo === mo && p.d === d && p.h === h && p.mi === mi) return t;
  }
  return naive - before;
}

// ------------------------------------------------------------- arm set

const MAX_DIGEST_LINES = 8;

function digestFor(date: string, items: TaskItem[], at: number): ArmItem {
  const lines = items.slice(0, MAX_DIGEST_LINES).map((t) => `• ${t.text}`);
  if (items.length > MAX_DIGEST_LINES) lines.push(`+ ${items.length - MAX_DIGEST_LINES} more`);
  const pages = new Set(items.map((t) => t.pageId));
  const item: ArmItem = {
    key: `dg_${date}`,
    title: items.length === 1 ? `Due today: ${items[0].text}` : `${items.length} todos due today`,
    body: lines.join('\n'),
    at,
    kind: 'digest',
  };
  if (pages.size === 1) item.pageId = items[0].pageId;
  return item;
}

/**
 * The full set to hand to `arm()` (it replaces the armed set). `now` = epoch ms.
 * Done items, items more than 24 h late and items beyond the horizon are left out.
 */
export function toArmItems(
  items: TaskItem[],
  now: number,
  opts: { cap?: number; digestHour?: number; horizonDays?: number; zone?: Zone } = {},
): ArmItem[] {
  const zone = opts.zone ?? deviceZone;
  const cap = opts.cap ?? MAX_ARMED;
  const digestHour = opts.digestHour ?? DIGEST_HOUR;
  const last = addDays(localDate(now, zone), opts.horizonDays ?? HORIZON_DAYS);
  const out: ArmItem[] = [];
  const dateOnly = new Map<string, TaskItem[]>();
  for (const t of items) {
    if (t.done || !t.date || t.date > last) continue;
    if (t.time === null) {
      const list = dateOnly.get(t.date) ?? [];
      list.push(t);
      dateOnly.set(t.date, list);
      continue;
    }
    const at = wallClockToEpoch(t.date, t.time, 0, zone);
    if (at === null || at < now - MISSED_WINDOW_MS) continue;
    out.push({ key: t.key, title: t.text, body: t.pageTitle, at, kind: t.alarm ? 'alarm' : 'reminder', pageId: t.pageId });
  }
  for (const [date, list] of dateOnly) {
    const at = wallClockToEpoch(date, null, digestHour, zone);
    if (at === null || at < now - MISSED_WINDOW_MS) continue;
    out.push(digestFor(date, list, at));
  }
  const byAt = (a: ArmItem, b: ArmItem) => a.at - b.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const upcoming = out.filter((i) => i.at > now).sort(byAt);
  const late = out.filter((i) => i.at <= now).sort((a, b) => -byAt(a, b));
  return [...upcoming, ...late].slice(0, Math.max(0, cap)).sort(byAt);
}

/** A reminder or alarm is in the set (drives the D21 explainer + banner; digests don't need exact). */
export const hasTimed = (set: ArmItem[]) => set.some((i) => i.kind !== 'digest');

/** The fetch path for one reconcile (agenda and alarms share it). */
export function tasksPath(now: number, zone: Zone = deviceZone): string {
  return `/wiki/tasks?open=1&undated=1&to=${addDays(localDate(now, zone), HORIZON_DAYS)}`;
}

// ------------------------------------------------------------- agenda (K18)

export type AgendaGroup = 'overdue' | 'today' | 'week' | 'undated';
export type AgendaSection = { group: AgendaGroup; title: string; items: TaskItem[] };

const GROUP_TITLES: Record<AgendaGroup, string> = { overdue: 'Overdue', today: 'Today', week: 'Next 7 days', undated: 'Undated' };

/** Which group an open item falls in at `now`, or null (done, or later than 7 days). */
export function agendaGroup(t: TaskItem, now: number, zone: Zone = deviceZone): AgendaGroup | null {
  if (t.done) return null;
  if (!t.date) return 'undated';
  const today = localDate(now, zone);
  if (t.date < today) return 'overdue';
  if (t.date === today) {
    const at = t.time ? wallClockToEpoch(t.date, t.time, 0, zone) : null;
    return at !== null && at < now ? 'overdue' : 'today';
  }
  return t.date <= addDays(today, 7) ? 'week' : null;
}

const sortKey = (t: TaskItem) => `${t.date ?? '9999-99-99'} ${t.time ?? '99:99'}`;

/** Non-empty sections in display order; dated items by date then time, undated in the box's order. */
export function groupAgenda(items: TaskItem[], now: number, zone: Zone = deviceZone): AgendaSection[] {
  const by: Record<AgendaGroup, TaskItem[]> = { overdue: [], today: [], week: [], undated: [] };
  for (const t of items) {
    const g = agendaGroup(t, now, zone);
    if (g) by[g].push(t);
  }
  return (Object.keys(GROUP_TITLES) as AgendaGroup[])
    .map((group) => ({
      group,
      title: GROUP_TITLES[group],
      items: group === 'undated' ? by[group] : [...by[group]].sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0)),
    }))
    .filter((s) => s.items.length > 0);
}

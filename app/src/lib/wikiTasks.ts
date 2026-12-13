/**
 * W1-A9 (K15): todo lines on wiki pages. Pure; never logs (task text is content).
 *
 * Grammar (plan "Todos, reminders and alarms" + Revision 2 item 6; the bridge's
 * wiki.parse_tasks encodes the same case table):
 *   task    ^\s*[-*+] \[( |x|X)\] <text>
 *   marker  at the end only, after whitespace:
 *           @YYYY-MM-DD[ HH:MM][!][ every:(day|weekday|week|month|year|<n>d|<weekday list>)]
 *           weekday list: comma-separated mon..sun names or ranges (tue,fri / mon..fri)
 *   date only → due; + time → reminder; + time + ! → alarm; ! without a time → ignored + warning;
 *   an impossible date/time or a bad every: → not a marker (plain text) + warning.
 *   Fenced code blocks and inline code spans are never tasks or markers.
 *   key = tk_ + sha256(page_id \n text \n n)[:16], text = without box/marker, whitespace collapsed,
 *   n = 0-based index among identical texts on the page.
 * No scheduling and no notifications in Wave 1.
 */
import { maskCode } from './wikiTree';

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export const WEEKDAYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

export type WikiTask = {
  key: string;
  /** 0-based line index in the body (for the view-mode toggle). */
  line: number;
  text: string;
  done: boolean;
  date: string | null;
  time: string | null;
  alarm: boolean;
  /** The raw every: value, e.g. "week" or "tue,fri". Acted on in K19, not Wave 1. */
  every: string | null;
  /** every: as weekdays (mon-first, deduped) when it is a weekday list. */
  weekdays: Weekday[] | null;
  indent: number;
};

export const TASK_RE = /^(\s*)[-*+] \[( |x|X)\] /;
const MARKER_RE = /(^|\s)@(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))?(!)?(?: every:(\S+))?\s*$/;
/** Something that looks like it was meant as a marker (for warnings). */
const LOOSE_RE = /(^|\s)@\d{4}-\d{2}-\d{2}\b(?:\S*|\s\d{2}:\d{2}\S*)(?:\severy:\S*)?\s*$/;

function validDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const dim = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  return d <= dim;
}

/** null = not a valid every: value; [] = valid, not a weekday list. */
export function parseEvery(v: string): Weekday[] | null | [] {
  if (/^(day|weekday|week|month|year)$/.test(v)) return [];
  if (/^[1-9]\d{0,3}d$/.test(v)) return [];
  const set = new Set<Weekday>();
  for (const part of v.split(',')) {
    const r = /^(mon|tue|wed|thu|fri|sat|sun)(?:\.\.(mon|tue|wed|thu|fri|sat|sun))?$/.exec(part);
    if (!r) return null;
    const a = WEEKDAYS.indexOf(r[1] as Weekday);
    const b = r[2] ? WEEKDAYS.indexOf(r[2] as Weekday) : a;
    if (b < a) return null;
    for (let i = a; i <= b; i++) set.add(WEEKDAYS[i]);
  }
  return WEEKDAYS.filter((d) => set.has(d));
}

export type Marker = {
  /** Offset in the line where the marker (the @) starts, and where the date+time ends. */
  at: number;
  datetimeEnd: number;
  date: string;
  time: string | null;
  alarm: boolean;
  bangWithoutTime: boolean;
  every: string | null;
  weekdays: Weekday[] | null;
};

/**
 * The end-of-line marker of `line` (already code-masked in `masked`), or
 * 'invalid' when the tail looks like a marker but isn't one, or null.
 */
export function findMarker(line: string, masked = line): Marker | 'invalid' | null {
  const m = MARKER_RE.exec(masked);
  if (!m) return LOOSE_RE.test(masked) ? 'invalid' : null;
  const [, lead, y, mo, d, hh, mm, bang, every] = m;
  const at = m.index + lead.length;
  if (!validDate(+y, +mo, +d)) return 'invalid';
  if (hh !== undefined && (+hh > 23 || +mm > 59)) return 'invalid';
  let weekdays: Weekday[] | null = null;
  if (every !== undefined) {
    const e = parseEvery(every);
    if (e === null) return 'invalid';
    weekdays = e.length ? (e as Weekday[]) : null;
  }
  const time = hh !== undefined ? `${hh}:${mm}` : null;
  return {
    at,
    datetimeEnd: at + 11 + (time ? 6 : 0),
    date: `${y}-${mo}-${d}`,
    time,
    alarm: !!bang && time !== null,
    bangWithoutTime: !!bang && time === null,
    every: every ?? null,
    weekdays,
  };
}

/** Line indices that sit inside a fenced code block (an unclosed fence runs to the end). */
export function fencedLines(lines: string[]): Set<number> {
  const out = new Set<number>();
  let open: { ch: string; len: number } | null = null;
  lines.forEach((l, i) => {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(l);
    if (open) {
      out.add(i);
      if (f && f[1][0] === open.ch && f[1].length >= open.len && /^ {0,3}[`~]+\s*$/.test(l)) open = null;
    } else if (f) {
      out.add(i);
      open = { ch: f[1][0], len: f[1].length };
    }
  });
  return out;
}

export function taskKey(pageId: string, text: string, n: number): string {
  return `tk_${sha256Hex(`${pageId}\n${text}\n${n}`).slice(0, 16)}`;
}

export function parseTasks(pageId: string, body: string): { items: WikiTask[]; warnings: number } {
  const lines = body.split(/\r?\n/);
  const fenced = fencedLines(lines);
  const seen = new Map<string, number>();
  const items: WikiTask[] = [];
  let warnings = 0;
  lines.forEach((line, i) => {
    if (fenced.has(i)) return;
    const t = TASK_RE.exec(line);
    if (!t) return;
    const masked = maskCode(line);
    if (!TASK_RE.test(masked)) return;
    const head = t[0].length;
    const marker = findMarker(line.slice(head), masked.slice(head));
    let rest = line.slice(head);
    let m: Marker | null = null;
    if (marker === 'invalid') warnings++;
    else if (marker) {
      m = marker;
      if (marker.bangWithoutTime) warnings++;
      rest = rest.slice(0, marker.at);
    }
    const text = rest.replace(/\s+/g, ' ').trim();
    const n = seen.get(text) ?? 0;
    seen.set(text, n + 1);
    items.push({
      key: taskKey(pageId, text, n),
      line: i,
      text,
      done: t[2] !== ' ',
      date: m?.date ?? null,
      time: m?.time ?? null,
      alarm: m?.alarm ?? false,
      every: m?.every ?? null,
      weekdays: m?.weekdays ?? null,
      indent: t[1].length,
    });
  });
  return { items, warnings };
}

/** Flip the checkbox on body line `line` (0-based); null if that line isn't a task. Keeps CRLF. */
export function toggleTaskLine(body: string, line: number): string | null {
  const parts = body.split('\n');
  const raw = parts[line];
  if (raw === undefined || fencedLines(body.split(/\r?\n/)).has(line)) return null;
  const t = TASK_RE.exec(raw);
  if (!t || !TASK_RE.test(maskCode(raw))) return null;
  const box = t[0].length - 3;
  parts[line] = raw.slice(0, box) + (t[2] === ' ' ? 'x' : ' ') + raw.slice(box + 1);
  return parts.join('\n');
}

// ----------------------------------------------------------------- sha256
// Pure JS (no new dependency): FIPS 180-4 over the UTF-8 bytes.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    let c = ch.codePointAt(0)!;
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd; // lone surrogate
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

export function sha256Hex(s: string): string {
  const bytes = utf8(s);
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const hi = Math.floor(bitLen / 0x100000000);
  for (const v of [hi, bitLen >>> 0]) bytes.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = (bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3];
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += hh;
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, '0')).join('');
}

/**
 * W1-A3: the editor toolbar's formatting, as a pure function over a markdown
 * TextInput's text + selection. No I/O, no logging.
 * 'remind' (W1-A9) turns the caret's line into a todo with an `@<today> 09:00`
 * marker selected for typing; on a line that has a marker it just selects it.
 */
import { findMarker, TASK_RE } from './wikiTasks';
import { maskCode } from './wikiTree';

export type Sel = { start: number; end: number };
export type FormatKind = 'bold' | 'italic' | 'code' | 'link' | 'h1' | 'h2' | 'h3' | 'bullet' | 'numbered' | 'checklist' | 'remind';
export type Formatted = { text: string; selection: Sel };

const INLINE: Partial<Record<FormatKind, { mark: string; placeholder: string }>> = {
  bold: { mark: '**', placeholder: 'bold' },
  italic: { mark: '_', placeholder: 'italic' },
  code: { mark: '`', placeholder: 'code' },
};

/** indent, then an optional block marker (heading, checklist, bullet, numbered). */
export const LINE_RE = /^(\s*)(#{1,6} |[-*+] \[[ xX]\] |[-*+] |\d+[.)] )?/;

type LineKind = 'h1' | 'h2' | 'h3' | 'bullet' | 'numbered' | 'checklist';

function markerKind(marker: string | undefined): LineKind | 'heading' | null {
  if (!marker) return null;
  if (marker.startsWith('#')) return (['h1', 'h2', 'h3'] as const)[marker.length - 2] ?? 'heading';
  if (/\[[ xX]\] $/.test(marker)) return 'checklist';
  if (/^\d/.test(marker)) return 'numbered';
  return 'bullet';
}

function newMarker(kind: LineKind, i: number): string {
  switch (kind) {
    case 'h1':
      return '# ';
    case 'h2':
      return '## ';
    case 'h3':
      return '### ';
    case 'bullet':
      return '- ';
    case 'numbered':
      return `${i + 1}. `;
    case 'checklist':
      return '- [ ] ';
  }
}

const clamp = (s: Sel, len: number): Sel => {
  const a = Math.max(0, Math.min(s.start, s.end, len));
  const b = Math.max(0, Math.min(Math.max(s.start, s.end), len));
  return { start: a, end: b };
};

export function apply(text: string, selection: Sel, kind: FormatKind, now: Date = new Date()): Formatted {
  const sel = clamp(selection, text.length);
  if (kind === 'remind') return remind(text, sel, now);
  const inline = INLINE[kind];
  if (kind === 'code' && text.slice(sel.start, sel.end).includes('\n')) return fence(text, sel);
  if (inline) return wrap(text, sel, inline.mark, inline.placeholder);
  if (kind === 'link') return link(text, sel);
  return lines(text, sel, kind as LineKind);
}

function wrap(text: string, sel: Sel, mark: string, placeholder: string): Formatted {
  const n = mark.length;
  if (sel.start === sel.end) {
    const ins = `${mark}${placeholder}${mark}`;
    return {
      text: text.slice(0, sel.start) + ins + text.slice(sel.end),
      selection: { start: sel.start + n, end: sel.start + n + placeholder.length },
    };
  }
  const before = text.slice(sel.start - n, sel.start);
  const after = text.slice(sel.end, sel.end + n);
  if (sel.start >= n && before === mark && after === mark) {
    return {
      text: text.slice(0, sel.start - n) + text.slice(sel.start, sel.end) + text.slice(sel.end + n),
      selection: { start: sel.start - n, end: sel.end - n },
    };
  }
  return {
    text: text.slice(0, sel.start) + mark + text.slice(sel.start, sel.end) + mark + text.slice(sel.end),
    selection: { start: sel.start + n, end: sel.end + n },
  };
}

function fence(text: string, sel: Sel): Formatted {
  const inner = text.slice(sel.start, sel.end);
  return {
    text: `${text.slice(0, sel.start)}\`\`\`\n${inner}\n\`\`\`${text.slice(sel.end)}`,
    selection: { start: sel.start + 4, end: sel.end + 4 },
  };
}

function link(text: string, sel: Sel): Formatted {
  const url = 'https://';
  if (sel.start === sel.end) {
    const ins = `[text](${url})`;
    return { text: text.slice(0, sel.start) + ins + text.slice(sel.end), selection: { start: sel.start + 1, end: sel.start + 5 } };
  }
  const label = text.slice(sel.start, sel.end);
  const urlStart = sel.start + label.length + 3;
  return {
    text: `${text.slice(0, sel.start)}[${label}](${url})${text.slice(sel.end)}`,
    selection: { start: urlStart, end: urlStart + url.length },
  };
}

/** Start offsets of the lines touched by [a, b]. */
export function lineSpan(text: string, sel: Sel): { from: number; to: number } {
  const from = text.lastIndexOf('\n', sel.start - 1) + 1;
  const nl = text.indexOf('\n', sel.end);
  return { from, to: nl === -1 ? text.length : nl };
}

function lines(text: string, sel: Sel, kind: LineKind): Formatted {
  const { from, to } = lineSpan(text, sel);
  const src = text.slice(from, to).split('\n');
  const parsed = src.map((l) => {
    const m = LINE_RE.exec(l)!;
    return { indent: m[1], marker: m[2] ?? '', rest: l.slice(m[0].length) };
  });
  const allOn = parsed.every((p) => markerKind(p.marker) === kind);
  let start = sel.start;
  let end = sel.end;
  let offset = from;
  const out = parsed.map((p, i) => {
    const marker = allOn ? '' : newMarker(kind, i);
    const lineStart = offset;
    const oldMarkerEnd = lineStart + p.indent.length + p.marker.length;
    const delta = marker.length - p.marker.length;
    // Shift a selection edge that sits after this line's marker; one inside the old marker snaps to the end of the new one.
    const shift = (pos: number, cur: number) => {
      if (pos < lineStart + p.indent.length) return cur;
      if (pos >= oldMarkerEnd) return cur + delta;
      return cur + (oldMarkerEnd - pos) + delta;
    };
    // A range that starts at the very start of a line grows to cover the new marker.
    const keepStart = sel.start !== sel.end && sel.start <= lineStart + p.indent.length;
    start = sel.start >= lineStart && !keepStart ? shift(sel.start, start) : start;
    end = sel.end >= lineStart ? shift(sel.end, end) : end;
    offset += p.indent.length + p.marker.length + p.rest.length + 1;
    return p.indent + marker + p.rest;
  });
  return { text: text.slice(0, from) + out.join('\n') + text.slice(to), selection: { start, end } };
}

const pad = (n: number) => String(n).padStart(2, '0');
/** Local calendar date: markers are floating wall-clock, never UTC. */
export const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function remind(text: string, sel: Sel, now: Date): Formatted {
  const { from, to } = lineSpan(text, { start: sel.start, end: sel.start });
  const line = text.slice(from, to);
  const cr = line.endsWith('\r') ? '\r' : '';
  const body = cr ? line.slice(0, -1) : line;
  const task = TASK_RE.exec(body);
  if (task && TASK_RE.test(maskCode(body))) {
    const head = task[0].length;
    const m = findMarker(body.slice(head), maskCode(body).slice(head));
    if (m && m !== 'invalid') {
      return { text, selection: { start: from + head + m.at + 1, end: from + head + m.datetimeEnd } };
    }
  }
  let prefix: string;
  let rest: string;
  if (task) {
    prefix = task[0];
    rest = body.slice(prefix.length);
  } else {
    const m = LINE_RE.exec(body)!;
    const marker = m[2] ?? '';
    const bullet = /^[-*+] $/.test(marker) ? marker[0] : '-';
    prefix = `${m[1]}${bullet} [ ] `;
    rest = body.slice(m[0].length);
  }
  rest = rest.trimEnd();
  const when = `${localDate(now)} 09:00`;
  const lead = prefix + rest + (rest ? ' @' : '@');
  const next = lead + when + cr;
  return {
    text: text.slice(0, from) + next + text.slice(to),
    selection: { start: from + lead.length, end: from + lead.length + when.length },
  };
}

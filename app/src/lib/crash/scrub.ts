/**
 * A1 crash text scrubber. Same rules and order as Scrub.kt (native) and the
 * bridge's crash.py; all three run app/modules/hermes-crash/fixtures/scrub.json.
 * No literal braces (Android's ICU rejects a bare `}`; see the 1.4.0 push crash).
 */
const RULES: [RegExp, string][] = [
  [/\b(bearer)\s+[^\s"',;]+/gi, '$1 [redacted]'],
  [
    /\b(access_token|refresh_token|api_key|apikey|token|secret|password|passwd|signature|sig|authorization)(\s*[=:]\s*)(?!bearer\b)[^\s&"',;]+/gi,
    '$1$2[redacted]',
  ],
  [/\/(a|c|u)\/[^/\s?#"')]+/g, '/$1/[redacted]'],
  [/(:\/\/[^\s?#"']*)([?#])[^\s"']*/g, '$1$2[redacted]'],
  [/\b(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b/g, '[redacted]'],
];

export function scrub(text: string): string {
  let out = text;
  for (const [rx, rep] of RULES) out = out.replace(rx, rep);
  return out;
}

export const MESSAGE_MAX = 500;
export const STACK_MAX = 8 * 1024;

/**
 * Frames only: Hermes/V8 `at fn (file:1:2)` lines, or JSC-style `fn@file:1:2`.
 * The header line (`TypeError: <message>`) and anything else are dropped.
 */
export function jsFrames(stack: unknown): string {
  if (typeof stack !== 'string') return '';
  const lines = stack
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('at ') || /^[^\s@]*@\S+:\d+(:\d+)?$/.test(l));
  return scrub(lines.join('\n')).slice(0, STACK_MAX);
}

/** A class-like name only (no spaces, no punctuation that could carry text). */
export function exceptionName(e: unknown): string {
  const raw = e instanceof Error ? e.name || e.constructor?.name || 'Error' : 'NonErrorThrown';
  return raw.replace(/[^A-Za-z0-9_.$]/g, '_').slice(0, 200) || 'Error';
}

/** A thrown non-Error (a string, an object) may be content: its text is never kept. */
export function errorMessage(e: unknown): string {
  return e instanceof Error && typeof e.message === 'string' ? scrub(e.message).slice(0, MESSAGE_MAX) : '';
}

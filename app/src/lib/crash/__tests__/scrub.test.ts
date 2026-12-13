import fixture from '../../../../modules/hermes-crash/fixtures/scrub.json';
import { errorMessage, exceptionName, jsFrames, MESSAGE_MAX, scrub, STACK_MAX } from '../scrub';

describe('scrub (shared fixture with Scrub.kt and the bridge)', () => {
  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', (_n, c) => {
    expect(scrub(c.input)).toBe(c.expected);
  });

  it('is stable: scrubbing twice changes nothing more', () => {
    for (const c of fixture.cases) expect(scrub(scrub(c.input))).toBe(c.expected);
  });
});

describe('JS report fields', () => {
  it('keeps frames only, never the header line with the message', () => {
    const e = new TypeError('cannot read note PURPLE-SECRET');
    e.stack = 'TypeError: cannot read note PURPLE-SECRET\n    at render (address at index.android.bundle:1:2345)\nanonymous@index.android.bundle:1:99\nsome junk line';
    expect(jsFrames(e.stack)).toBe('at render (address at index.android.bundle:1:2345)\nanonymous@index.android.bundle:1:99');
  });

  it('caps the stack and the message, and scrubs both', () => {
    expect(jsFrames(Array.from({ length: 2000 }, (_, i) => `at f${i} (x.js:1:${i})`).join('\n')).length).toBeLessThanOrEqual(STACK_MAX);
    expect(errorMessage(new Error('x'.repeat(5000))).length).toBe(MESSAGE_MAX);
    expect(errorMessage(new Error('fetch https://h/notifications?token=abc failed'))).toBe('fetch https://h/notifications?[redacted] failed');
  });

  it('a thrown non-Error keeps no text at all', () => {
    expect(exceptionName('my note text')).toBe('NonErrorThrown');
    expect(errorMessage('my note text')).toBe('');
    expect(errorMessage({ message: 'my note text' })).toBe('');
  });

  it('exception names are class-like', () => {
    class WeirdError extends Error {}
    const w = new WeirdError('m');
    w.name = 'Weird Error <b>';
    expect(exceptionName(w)).toBe('Weird_Error__b_');
    expect(exceptionName(new RangeError('m'))).toBe('RangeError');
  });
});

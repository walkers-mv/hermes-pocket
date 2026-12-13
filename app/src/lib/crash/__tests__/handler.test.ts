import { installJsCrashHandler, type ErrorUtilsLike } from '../handler';

function fakeErrorUtils() {
  const prev = jest.fn();
  let current: (e: unknown, f?: boolean) => void = prev;
  const eu: ErrorUtilsLike = { getGlobalHandler: () => current, setGlobalHandler: (h) => (current = h) };
  return { eu, prev, fire: (e: unknown, f?: boolean) => current(e, f) };
}

it('a fatal error is written (scrubbed, frames only) and then passed on', () => {
  const { eu, prev, fire } = fakeErrorUtils();
  const native = { writeJsReport: jest.fn(() => 'crash-1.json') };
  expect(installJsCrashHandler(native, eu)).toBe(true);
  const e = new TypeError('bad Bearer abcdef123 for note PURPLE');
  e.stack = 'TypeError: bad Bearer abcdef123 for note PURPLE\n    at f (index.android.bundle:1:2)';
  fire(e, true);
  expect(native.writeJsReport).toHaveBeenCalledWith('TypeError', 'bad Bearer [redacted] for note PURPLE', 'at f (index.android.bundle:1:2)');
  expect(prev).toHaveBeenCalledWith(e, true);
});

it('a non-fatal error writes nothing but still reaches the previous handler', () => {
  const { eu, prev, fire } = fakeErrorUtils();
  const native = { writeJsReport: jest.fn() };
  installJsCrashHandler(native, eu);
  fire(new Error('x'), false);
  expect(native.writeJsReport).not.toHaveBeenCalled();
  expect(prev).toHaveBeenCalledTimes(1);
});

it('a failing writer never masks the error', () => {
  const { eu, prev, fire } = fakeErrorUtils();
  installJsCrashHandler({ writeJsReport: () => { throw new Error('disk full'); } }, eu);
  const e = new Error('real');
  expect(() => fire(e, true)).not.toThrow();
  expect(prev).toHaveBeenCalledWith(e, true);
});

it('installs once (fast refresh), and is a no-op without the native module or ErrorUtils', () => {
  const { eu, prev, fire } = fakeErrorUtils();
  const native = { writeJsReport: jest.fn() };
  expect(installJsCrashHandler(native, eu)).toBe(true);
  expect(installJsCrashHandler(native, eu)).toBe(false);
  fire(new Error('x'), true);
  expect(native.writeJsReport).toHaveBeenCalledTimes(1);
  expect(prev).toHaveBeenCalledTimes(1);
  expect(installJsCrashHandler(null, eu)).toBe(false);
  expect(installJsCrashHandler(native, undefined)).toBe(false);
});

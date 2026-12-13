/**
 * Jest-only stand-in for src/voice/stt.ts (owned by lane voice-ptt), shaped exactly
 * like the binding interface in src/voice/stt.ts plus t4's
 * interface additions: readiness() → { verdict, reason }; ensureMicPermission({ explain });
 * listenOnce never prompts and may return { text, partial: true }.
 * Used with jest.mock('../../voice/stt', () => require('../../voice/__mocks__/sttFake').sttFake, { virtual: true }).
 * This is NOT an implementation: each listenOnce is a deferred the test resolves.
 */
type ListenResult = { text: string; partial?: boolean } | { error: string; message?: string };
type ListenCall = {
  opts: { locale?: string; onPartial?: (t: string) => void; signal?: AbortSignal };
  resolve: (r: ListenResult) => void;
};

export const listens: ListenCall[] = [];

export const sttFake = {
  readiness: jest.fn(async (_locale?: string) => ({ verdict: 'READY', reason: 'ready' })),
  ensureMicPermission: jest.fn(async (_opts?: { explain?: () => Promise<boolean> }) => 'granted' as 'granted' | 'denied' | 'blocked'),
  listenOnce: jest.fn(
    (opts: ListenCall['opts']) =>
      new Promise<ListenResult>((resolve) => {
        listens.push({ opts, resolve });
      }),
  ),
  stop: jest.fn(async () => {}),
  abort: jest.fn(() => {}),
};

/** The newest listen the code opened. */
export const lastListen = (): ListenCall => {
  const l = listens[listens.length - 1];
  if (!l) throw new Error('listenOnce was never called');
  return l;
};

export function resetSttFake() {
  listens.length = 0;
  sttFake.readiness.mockClear();
  sttFake.readiness.mockImplementation(async () => ({ verdict: 'READY', reason: 'ready' }));
  sttFake.ensureMicPermission.mockClear();
  sttFake.ensureMicPermission.mockImplementation(async () => 'granted');
  sttFake.listenOnce.mockClear();
  sttFake.stop.mockClear();
  sttFake.abort.mockClear();
}

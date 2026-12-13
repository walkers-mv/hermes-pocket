import * as Speech from 'expo-speech';
import { chunksFor, isSpeaking, maxChunkLength, speak, stop } from '../tts';

type Opts = { onDone?: () => void; onStopped?: () => void; onError?: (e: Error) => void; language?: string };
const mockCalls: { text: string; opts: Opts }[] = [];

jest.mock('expo-speech', () => ({
  speak: jest.fn((text: string, opts: Opts) => mockCalls.push({ text, opts })),
  stop: jest.fn(async () => {}),
  maxSpeechInputLength: 40,
}));


const flush = () => new Promise<void>((r) => setImmediate(r));

beforeEach(() => {
  mockCalls.length = 0;
  jest.mocked(Speech.speak).mockClear();
  jest.mocked(Speech.stop).mockClear();
});

describe('chunking', () => {
  it('uses maxSpeechInputLength - 1', () => {
    expect(maxChunkLength()).toBe(39);
  });

  it('splits long text into chunks no longer than the cap, at sentence boundaries', () => {
    const text = 'One short sentence here. Another short sentence here. And a third one.';
    const chunks = chunksFor(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(39);
    expect(chunks.join(' ')).toBe(text);
  });

  it('makes markdown speakable (no code, no symbols)', () => {
    expect(chunksFor('**Bold** and `x`', 4000)).toEqual(['Bold and x']);
    expect(chunksFor('```\ncode\n```', 4000)).toEqual(['(code block)']);
  });

  it('speaks every chunk in order, each within the cap', () => {
    speak('One short sentence here. Another short sentence here. And a third one.');
    expect(mockCalls.length).toBe(chunksFor('One short sentence here. Another short sentence here. And a third one.').length);
    for (const c of mockCalls) expect(c.text.length).toBeLessThanOrEqual(39);
    stop();
  });
});

describe('onDone', () => {
  it("fires 'done' exactly once, after the LAST chunk", () => {
    const onDone = jest.fn();
    speak('One short sentence here. Another short sentence here.', { onDone });
    expect(mockCalls.length).toBe(2);
    expect(mockCalls[0].opts.onDone).toBeUndefined();
    expect(isSpeaking()).toBe(true);
    mockCalls[1].opts.onDone?.();
    mockCalls[1].opts.onDone?.();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith('done');
    expect(isSpeaking()).toBe(false);
  });

  it("stop() settles 'stopped' immediately and once (late engine callbacks ignored)", async () => {
    const onDone = jest.fn();
    speak('Hello there.', { onDone });
    await stop();
    expect(Speech.stop).toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledWith('stopped');
    mockCalls[0].opts.onStopped?.();
    mockCalls[0].opts.onDone?.();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("a new speak() replaces the old one, which settles 'stopped'", () => {
    const first = jest.fn();
    const second = jest.fn();
    speak('First.', { onDone: first });
    speak('Second.', { onDone: second });
    expect(first).toHaveBeenCalledWith('stopped');
    mockCalls[0].opts.onDone?.(); // the old utterance's late callback
    expect(second).not.toHaveBeenCalled();
    mockCalls[1].opts.onDone?.();
    expect(second).toHaveBeenCalledWith('done');
  });

  it("an engine error settles 'error' and stops the rest", () => {
    const onDone = jest.fn();
    speak('One short sentence here. Another short sentence here.', { onDone });
    jest.mocked(Speech.stop).mockClear();
    mockCalls[0].opts.onError?.(new Error('tts'));
    expect(onDone).toHaveBeenCalledWith('error');
    expect(Speech.stop).toHaveBeenCalled();
    mockCalls[1].opts.onDone?.();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("empty text settles 'done' on the next tick without speaking", async () => {
    const onDone = jest.fn();
    speak('   ', { onDone });
    expect(mockCalls).toEqual([]);
    expect(onDone).not.toHaveBeenCalled();
    await flush();
    expect(onDone).toHaveBeenCalledWith('done');
  });
});

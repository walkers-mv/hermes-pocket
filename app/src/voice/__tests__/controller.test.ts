import { VoiceLoopController, type SttPort, type TtsPort } from '../controller';
import { RELISTEN_DELAY_MS, type LoopState } from '../loop';

type Listen = { resolve: (r: Awaited<ReturnType<SttPort['listenOnce']>>) => void; signal?: AbortSignal; onPartial?: (t: string) => void };

function setup() {
  const listens: Listen[] = [];
  const speaks: { text: string; onDone?: (r: 'done' | 'stopped' | 'error') => void }[] = [];
  const stt = {
    listenOnce: jest.fn(
      (opts: Parameters<SttPort['listenOnce']>[0]) =>
        new Promise<Awaited<ReturnType<SttPort['listenOnce']>>>((resolve) => listens.push({ resolve, signal: opts.signal, onPartial: opts.onPartial })),
    ),
    stop: jest.fn(async () => {}),
    abort: jest.fn(),
  } satisfies SttPort;
  const tts = {
    speak: jest.fn((text: string, opts: { onDone?: (r: 'done' | 'stopped' | 'error') => void }) => {
      speaks.push({ text, onDone: opts.onDone });
    }),
    stop: jest.fn(async () => {}),
  } satisfies TtsPort;
  const send = jest.fn();
  const onClose = jest.fn();
  const states: LoopState[] = [];
  const c = new VoiceLoopController({ stt, tts, send, onClose, onState: (s) => states.push(s) });
  const tick = () => Promise.resolve().then(() => Promise.resolve());
  return { c, stt, tts, send, onClose, listens, speaks, states, tick };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it('runs the full half-duplex loop: listen → send → speak → listen', async () => {
  const t = setup();
  t.c.dispatch({ type: 'ready', busy: false });
  expect(t.stt.listenOnce).toHaveBeenCalledTimes(1);
  t.listens[0].onPartial?.('turn on');
  expect(t.c.state.partial).toBe('turn on');
  t.listens[0].resolve({ text: 'turn on the lights' });
  await t.tick();
  expect(t.send).toHaveBeenCalledWith('turn on the lights');
  expect(t.c.state.phase).toBe('thinking');

  t.c.dispatch({ type: 'replyDone', text: 'Lights on.' });
  expect(t.tts.speak).toHaveBeenCalledWith('Lights on.', expect.anything());
  expect(t.stt.listenOnce).toHaveBeenCalledTimes(1); // mic closed while speaking

  t.speaks[0].onDone?.('done');
  expect(t.c.state.phase).toBe('listening');
  expect(t.stt.listenOnce).toHaveBeenCalledTimes(1); // the half-duplex gap
  jest.advanceTimersByTime(RELISTEN_DELAY_MS);
  expect(t.stt.listenOnce).toHaveBeenCalledTimes(2);
});

it('treats a partial:true result as final text', async () => {
  const t = setup();
  t.c.dispatch({ type: 'ready', busy: false });
  t.listens[0].resolve({ text: 'what time is it', partial: true });
  await t.tick();
  expect(t.send).toHaveBeenCalledWith('what time is it');
});

it('never auto-sends an empty partial:true result', async () => {
  const t = setup();
  t.c.dispatch({ type: 'ready', busy: false });
  t.listens[0].resolve({ text: '', partial: true });
  await t.tick();
  expect(t.send).not.toHaveBeenCalled();
  expect(t.stt.listenOnce).toHaveBeenCalledTimes(2);
});

it('tap during TTS interrupts: stops speaking, then opens the mic at once', () => {
  const t = setup();
  t.c.dispatch({ type: 'ready', busy: true });
  t.c.dispatch({ type: 'replyDone', text: 'A long answer.' });
  t.c.dispatch({ type: 'tap' });
  expect(t.tts.stop).toHaveBeenCalled();
  expect(t.stt.listenOnce).toHaveBeenCalledTimes(1);
  expect(t.tts.stop.mock.invocationCallOrder[0]).toBeLessThan(t.stt.listenOnce.mock.invocationCallOrder[0]);
  // The interrupted utterance's late 'stopped' does not open a second listen.
  t.speaks[0].onDone?.('stopped');
  jest.advanceTimersByTime(1000);
  expect(t.stt.listenOnce).toHaveBeenCalledTimes(1);
});

it('tap while listening finishes the utterance (stt.stop)', () => {
  const t = setup();
  t.c.dispatch({ type: 'ready', busy: false });
  t.c.dispatch({ type: 'tap' });
  expect(t.stt.stop).toHaveBeenCalledTimes(1);
});

it('background aborts listening, stops TTS and closes', () => {
  const t = setup();
  t.c.dispatch({ type: 'ready', busy: false });
  const signal = t.listens[0].signal!;
  t.c.dispatch({ type: 'background' });
  expect(signal.aborted).toBe(true);
  expect(t.stt.abort).toHaveBeenCalled();
  expect(t.tts.stop).toHaveBeenCalled();
  expect(t.onClose).toHaveBeenCalledTimes(1);
  expect(t.c.state.phase).toBe('ended');
});

it('Stop while a delayed re-listen is scheduled never opens the mic', () => {
  const t = setup();
  t.c.dispatch({ type: 'ready', busy: true });
  t.c.dispatch({ type: 'replyDone', text: 'Hi.' });
  t.speaks[0].onDone?.('done');
  t.c.dispatch({ type: 'stop' });
  jest.advanceTimersByTime(5000);
  expect(t.stt.listenOnce).not.toHaveBeenCalled();
});

it('a result from an aborted listen is ignored', async () => {
  const t = setup();
  t.c.dispatch({ type: 'ready', busy: false });
  t.c.dispatch({ type: 'approvalPending', cardId: 'c1', text: 'Approval needed.' });
  t.listens[0].resolve({ text: 'approve' });
  await t.tick();
  expect(t.send).not.toHaveBeenCalled();
});

describe('approval suspension (D13)', () => {
  it('no listenOnce while an approval is pending, whatever happens', async () => {
    const t = setup();
    t.c.dispatch({ type: 'ready', busy: true }); // a reply is streaming
    t.c.dispatch({ type: 'approvalPending', cardId: 'c1', text: 'Approval needed. terminal: rm -rf build' });
    expect(t.tts.speak).toHaveBeenCalledWith('Approval needed. terminal: rm -rf build', expect.anything());

    t.speaks[0].onDone?.('done'); // the read-out finished
    t.c.dispatch({ type: 'tap' });
    t.c.dispatch({ type: 'tap' });
    t.c.dispatch({ type: 'replyDone', text: 'Ran it.' });
    jest.advanceTimersByTime(60_000);
    await t.tick();
    expect(t.stt.listenOnce).not.toHaveBeenCalled();
    expect(t.c.state.phase).toBe('approval');
  });

  it('a listen scheduled before the approval cannot open the mic after it', () => {
    const t = setup();
    t.c.dispatch({ type: 'ready', busy: true });
    t.c.dispatch({ type: 'replyDone', text: 'Hi.' });
    t.speaks[0].onDone?.('done'); // schedules a listen in RELISTEN_DELAY_MS
    t.c.dispatch({ type: 'approvalPending', cardId: 'c1', text: 'x' });
    jest.advanceTimersByTime(RELISTEN_DELAY_MS * 10);
    expect(t.stt.listenOnce).not.toHaveBeenCalled();
  });

  it('a transcript, even "approve", never answers: the controller has no approval port and sends nothing', async () => {
    const t = setup();
    t.c.dispatch({ type: 'ready', busy: false });
    t.c.dispatch({ type: 'approvalPending', cardId: 'c1', text: 'x' });
    t.listens[0].resolve({ text: 'approve once' });
    t.c.dispatch({ type: 'heard', listenId: 1, text: 'yes approve' });
    await t.tick();
    expect(t.send).not.toHaveBeenCalled();
    expect(Object.keys(t.c)).not.toContain('approve');
  });

  it('resumes listening only after the card is answered (cleared)', () => {
    const t = setup();
    t.c.dispatch({ type: 'ready', busy: true });
    t.c.dispatch({ type: 'approvalPending', cardId: 'c1', text: 'x' });
    t.speaks[0].onDone?.('done');
    t.c.dispatch({ type: 'approvalCleared', busy: false });
    jest.advanceTimersByTime(RELISTEN_DELAY_MS);
    expect(t.stt.listenOnce).toHaveBeenCalledTimes(1);
  });
});

it('dispose stops everything and later events do nothing', () => {
  const t = setup();
  t.c.dispatch({ type: 'ready', busy: false });
  t.c.dispose();
  t.c.dispatch({ type: 'tap' });
  t.c.dispatch({ type: 'ready', busy: false });
  expect(t.stt.listenOnce).toHaveBeenCalledTimes(1);
  expect(t.stt.abort).toHaveBeenCalled();
});

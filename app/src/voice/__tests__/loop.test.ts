import {
  approvalSpeech,
  initialLoop,
  MAX_QUIET_LISTENS,
  RELISTEN_DELAY_MS,
  step,
  turnOutcome,
  type Effect,
  type LoopEvent,
  type LoopState,
  type Phase,
} from '../loop';

/** Run events from a state; returns the final state and every effect, in order. */
function run(from: LoopState, ...events: LoopEvent[]) {
  let s = from;
  const effects: Effect[] = [];
  for (const e of events) {
    const out = step(s, e);
    s = out.state;
    effects.push(...out.effects);
  }
  return { s, effects };
}

const types = (fx: Effect[]) => fx.map((f) => f.type);
const listening = () => run(initialLoop, { type: 'ready', busy: false }).s;
const thinking = () => {
  const s = listening();
  return run(s, { type: 'heard', listenId: s.listenId, text: 'hello' }).s;
};
const speaking = () => run(thinking(), { type: 'replyDone', text: 'Hi there.' }).s;
const approval = (from = thinking()) => run(from, { type: 'approvalPending', cardId: 'c1', text: 'Approval needed. rm -rf build' }).s;
const paused = () => {
  const s = listening();
  return run(s, { type: 'listenFailed', listenId: s.listenId, error: 'busy' }).s;
};

describe('entering', () => {
  it('starts in checking and listens once ready', () => {
    expect(initialLoop.phase).toBe('checking');
    const { s, effects } = run(initialLoop, { type: 'ready', busy: false });
    expect(s.phase).toBe('listening');
    expect(effects).toEqual([{ type: 'listen', listenId: 1, delayMs: 0 }]);
  });

  it('waits for an in-flight reply when opened mid-stream (no listen)', () => {
    const { s, effects } = run(initialLoop, { type: 'ready', busy: true });
    expect(s.phase).toBe('thinking');
    expect(effects).toEqual([]);
  });

  it('refuses with the reason and never listens', () => {
    const { s, effects } = run(initialLoop, { type: 'refused', message: 'no model' }, { type: 'tap' }, { type: 'ready', busy: false });
    expect(s.phase).toBe('refused');
    expect(s.message).toBe('no model');
    expect(effects).toEqual([]);
  });

  it('ignores loop events while checking', () => {
    const { s, effects } = run(
      initialLoop,
      { type: 'tap' },
      { type: 'heard', listenId: 0, text: 'x' },
      { type: 'replyDone', text: 'x' },
      { type: 'approvalPending', cardId: 'c1', text: 'x' },
    );
    expect(s.phase).toBe('checking');
    expect(effects).toEqual([]);
  });
});

describe('listening', () => {
  it('sends what was heard and moves to thinking', () => {
    const s = listening();
    const { s: n, effects } = run(s, { type: 'heard', listenId: s.listenId, text: '  turn on the lights ' });
    expect(n.phase).toBe('thinking');
    expect(n.lastHeard).toBe('turn on the lights');
    expect(effects).toEqual([{ type: 'send', text: 'turn on the lights' }]);
  });

  it('never sends an empty result (e.g. an empty partial:true) and listens again', () => {
    const s = listening();
    const { s: n, effects } = run(s, { type: 'heard', listenId: s.listenId, text: '   ' });
    expect(n.phase).toBe('listening');
    expect(types(effects)).toEqual(['listen']);
  });

  it('ignores a result from a stale listen id', () => {
    const s = listening();
    const { s: n, effects } = run(s, { type: 'heard', listenId: s.listenId + 7, text: 'old' });
    expect(n).toBe(s);
    expect(effects).toEqual([]);
  });

  it('shows partials only for the current listen', () => {
    const s = listening();
    expect(run(s, { type: 'partial', listenId: s.listenId, text: 'turn' }).s.partial).toBe('turn');
    expect(run(s, { type: 'partial', listenId: 99, text: 'nope' }).s.partial).toBe('');
  });

  it(`re-listens on no_speech, then pauses after ${MAX_QUIET_LISTENS} in a row`, () => {
    let s = listening();
    for (let i = 1; i < MAX_QUIET_LISTENS; i++) {
      const out = run(s, { type: 'listenFailed', listenId: s.listenId, error: 'no_speech' });
      expect(out.s.phase).toBe('listening');
      expect(types(out.effects)).toEqual(['listen']);
      s = out.s;
    }
    const out = run(s, { type: 'listenFailed', listenId: s.listenId, error: 'no_speech' });
    expect(out.s.phase).toBe('paused');
    expect(out.effects).toEqual([]);
  });

  it.each(['not_ready', 'permission_denied', 'network', 'language_not_supported', 'busy', 'aborted', 'unknown'] as const)(
    'pauses with a message on %s',
    (error) => {
      const s = listening();
      const { s: n, effects } = run(s, { type: 'listenFailed', listenId: s.listenId, error });
      expect(n.phase).toBe('paused');
      expect(n.message).toMatch(/Tap anywhere to talk/);
      expect(effects).toEqual([]);
    },
  );

  it('tap finishes the listen now (keeps what was heard)', () => {
    const s = listening();
    const { s: n, effects } = run(s, { type: 'tap' });
    expect(n.phase).toBe('listening');
    expect(effects).toEqual([{ type: 'finishListen' }]);
  });
});

describe('thinking', () => {
  it('speaks the reply when it finishes', () => {
    const { s, effects } = run(thinking(), { type: 'replyDone', text: 'Done.' });
    expect(s.phase).toBe('speaking');
    expect(effects).toEqual([{ type: 'speak', speakId: s.speakId, text: 'Done.' }]);
  });

  it('listens straight away after an empty reply', () => {
    const { s, effects } = run(thinking(), { type: 'replyDone', text: '' });
    expect(s.phase).toBe('listening');
    expect(types(effects)).toEqual(['listen']);
  });

  it('pauses when the reply fails', () => {
    const { s } = run(thinking(), { type: 'replyFailed', message: 'Hermes couldn’t finish the reply.' });
    expect(s.phase).toBe('paused');
    expect(s.message).toMatch(/couldn’t finish/);
  });

  it('a tap does nothing (the run is not cancelled)', () => {
    const t = thinking();
    const { s, effects } = run(t, { type: 'tap' });
    expect(s).toBe(t);
    expect(effects).toEqual([]);
  });
});

describe('speaking', () => {
  it('listens again after the reply is spoken, with the half-duplex delay', () => {
    const s = speaking();
    const { s: n, effects } = run(s, { type: 'spoken', speakId: s.speakId });
    expect(n.phase).toBe('listening');
    expect(effects).toEqual([{ type: 'listen', listenId: n.listenId, delayMs: RELISTEN_DELAY_MS }]);
  });

  it('tap interrupts: stops TTS first, then listens', () => {
    const { s, effects } = run(speaking(), { type: 'tap' });
    expect(s.phase).toBe('listening');
    expect(types(effects)).toEqual(['stopSpeaking', 'listen']);
    expect(effects[1]).toMatchObject({ delayMs: 0 });
  });

  it('ignores a stale spoken callback', () => {
    const s = speaking();
    expect(run(s, { type: 'spoken', speakId: s.speakId + 1 }).s).toBe(s);
  });
});

describe('paused', () => {
  it('tap resumes listening', () => {
    const { s, effects } = run(paused(), { type: 'tap' });
    expect(s.phase).toBe('listening');
    expect(types(effects)).toEqual(['listen']);
  });
});

describe('stop and background end the mode from every phase', () => {
  const phases: [Phase, () => LoopState][] = [
    ['checking', () => initialLoop],
    ['refused', () => run(initialLoop, { type: 'refused', message: 'x' }).s],
    ['listening', listening],
    ['thinking', thinking],
    ['speaking', speaking],
    ['approval', () => approval()],
    ['paused', paused],
  ];
  it.each(phases)('%s', (_name, make) => {
    for (const type of ['stop', 'background'] as const) {
      const { s, effects } = run(make(), { type });
      expect(s.phase).toBe('ended');
      expect(types(effects)).toEqual(['abortListen', 'stopSpeaking', 'close']);
    }
  });

  it('ended is terminal', () => {
    const ended = run(listening(), { type: 'stop' }).s;
    const all: LoopEvent[] = [
      { type: 'ready', busy: false },
      { type: 'tap' },
      { type: 'heard', listenId: 0, text: 'x' },
      { type: 'replyDone', text: 'x' },
      { type: 'approvalPending', cardId: 'c', text: 'x' },
      { type: 'stop' },
      { type: 'background' },
    ];
    const { s, effects } = run(ended, ...all);
    expect(s).toBe(ended);
    expect(effects).toEqual([]);
  });
});

describe('approvals (D13)', () => {
  it('while thinking: reads the card aloud and waits', () => {
    const { s, effects } = run(thinking(), { type: 'approvalPending', cardId: 'c1', text: 'Approval needed. rm' });
    expect(s.phase).toBe('approval');
    expect(effects).toEqual([{ type: 'speak', speakId: s.speakId, text: 'Approval needed. rm' }]);
  });

  it('while listening: aborts the recognizer before reading aloud', () => {
    const { s, effects } = run(listening(), { type: 'approvalPending', cardId: 'c1', text: 'x' });
    expect(s.phase).toBe('approval');
    expect(s.listenId).toBe(0);
    expect(types(effects)).toEqual(['abortListen', 'speak']);
  });

  it('while speaking: stops TTS before reading aloud', () => {
    const { effects } = run(speaking(), { type: 'approvalPending', cardId: 'c1', text: 'x' });
    expect(types(effects)).toEqual(['stopSpeaking', 'speak']);
  });

  it('nothing in approval ever listens or sends: read-out ending, taps, transcripts, replies', () => {
    const a = approval();
    const { s, effects } = run(
      a,
      { type: 'spoken', speakId: a.speakId }, // read-out finished
      { type: 'tap' },
      { type: 'tap' },
      { type: 'heard', listenId: 0, text: 'approve' },
      { type: 'heard', listenId: a.listenId, text: 'yes approve once' },
      { type: 'partial', listenId: 0, text: 'approve' },
      { type: 'listenFailed', listenId: 0, error: 'no_speech' },
      { type: 'replyDone', text: 'Ran it.' },
      { type: 'approvalPending', cardId: 'c1', text: 'again' },
    );
    expect(s.phase).toBe('approval');
    expect(types(effects).filter((t) => t === 'listen' || t === 'send' || t === 'finishListen')).toEqual([]);
  });

  it('no effect type can answer an approval', () => {
    // Exhaustive over the Effect union: there is no approve/answer effect at all.
    const all: Effect['type'][] = ['listen', 'finishListen', 'abortListen', 'speak', 'stopSpeaking', 'send', 'close'];
    expect(all).not.toContain('approve');
  });

  it('a card already read aloud is not read again', () => {
    const a = approval();
    const cleared = run(a, { type: 'approvalCleared', busy: true }).s;
    const { effects } = run(cleared, { type: 'approvalPending', cardId: 'c1', text: 'x' });
    expect(types(effects)).not.toContain('speak');
  });

  it('cleared while the run is still going → thinking (no listen)', () => {
    const { s, effects } = run(approval(), { type: 'approvalCleared', busy: true });
    expect(s.phase).toBe('thinking');
    expect(types(effects)).toEqual(['stopSpeaking']); // read-out still going
  });

  it('cleared after the run ended → listens', () => {
    const a = approval();
    const done = run(a, { type: 'spoken', speakId: a.speakId }).s;
    const { s, effects } = run(done, { type: 'approvalCleared', busy: false });
    expect(s.phase).toBe('listening');
    expect(types(effects)).toEqual(['listen']);
  });

  it('a reply that finished during the approval is spoken once it clears', () => {
    const a = run(approval(), { type: 'replyDone', text: 'Ran it.' }).s;
    const { s, effects } = run(a, { type: 'approvalCleared', busy: false });
    expect(s.phase).toBe('speaking');
    expect(effects).toContainEqual({ type: 'speak', speakId: s.speakId, text: 'Ran it.' });
  });

  it('a failure during the approval pauses once it clears', () => {
    const a = run(approval(), { type: 'replyFailed', message: 'Failed.' }).s;
    expect(run(a, { type: 'approvalCleared', busy: false }).s.phase).toBe('paused');
  });

  it('approvalCleared outside approval is a no-op', () => {
    const t = thinking();
    expect(run(t, { type: 'approvalCleared', busy: false }).s).toBe(t);
  });

  it('a second, different card replaces the first and is read aloud', () => {
    const a = approval();
    const { s, effects } = run(a, { type: 'approvalPending', cardId: 'c2', text: 'second' });
    expect(s.approvalId).toBe('c2');
    expect(effects).toEqual([{ type: 'stopSpeaking' }, { type: 'speak', speakId: s.speakId, text: 'second' }]);
  });
});

describe('turnOutcome', () => {
  const u = (status: string) => ({ id: 'u', role: 'user' as const, status, content: 'q' });
  const a = (status: string, content = 'answer') => ({ id: 'a', role: 'assistant' as const, status, content });

  it('waits until the chat has been busy and is idle again', () => {
    expect(turnOutcome([u('sending')], false, false, 0)).toBeNull();
    expect(turnOutcome([u('sent'), a('streaming')], true, true, 0)).toBeNull();
  });
  it('stays waiting while queued offline', () => {
    expect(turnOutcome([u('queued')], false, false, 0)).toBeNull();
  });
  it('the newest done/stopped assistant item is the reply', () => {
    expect(turnOutcome([u('sent'), a('done', 'Hi')], false, true, 0)).toEqual({ kind: 'reply', text: 'Hi' });
    expect(turnOutcome([u('sent'), a('stopped', 'Hal')], false, true, 0)).toEqual({ kind: 'reply', text: 'Hal' });
  });
  it('an errored reply or none at all fails', () => {
    expect(turnOutcome([u('sent'), a('error')], false, true, 0)?.kind).toBe('failed');
    expect(turnOutcome([u('sent')], false, true, 0)?.kind).toBe('failed');
  });
  it('a send that errored before it was acknowledged fails right away', () => {
    expect(turnOutcome([a('done'), u('error')], false, false, 1)).toEqual({ kind: 'failed', message: 'The message didn’t send.' });
  });
});

describe('approvalSpeech', () => {
  it('reads the card text and says it needs a tap', () => {
    const t = approvalSpeech('terminal: rm -rf build. Answer it in an app that supports approvals; unanswered means denied.');
    expect(t).toBe('Approval needed. terminal: rm -rf build. Tap Approve once or Deny on the screen. I won’t take a spoken answer.');
  });
  it('falls back when the card has no text', () => {
    expect(approvalSpeech('')).toMatch(/Hermes wants to run a command/);
  });
});

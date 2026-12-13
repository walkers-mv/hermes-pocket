/**
 * Runs the voice loop's effects (src/voice/loop.ts) against injected ports, so
 * tests drive it with a mocked recognizer and TTS. The screen owns one of these.
 *
 * Defence in depth for D13: a `listen` effect calls listenOnce only if, at the
 * moment the mic would open, the loop is still `listening` on that same listen
 * id and no approval is pending. A delayed or stale listen never opens the mic.
 * There is no approval port here: the loop cannot answer an approval.
 */
import { step, type LoopEvent, type LoopState, type SttErrorCode, initialLoop } from './loop';

/** The part of src/voice/stt.ts (lane VA) the loop uses. Structural, so tests can mock it. */
export type SttPort = {
  listenOnce(opts: {
    locale?: string;
    onPartial?: (t: string) => void;
    signal?: AbortSignal;
  }): Promise<{ text: string; partial?: boolean } | { error: SttErrorCode; message?: string }>;
  stop(): Promise<void>;
  abort(): void;
};

export type TtsPort = {
  speak(text: string, opts: { onDone?: (result: 'done' | 'stopped' | 'error') => void }): unknown;
  stop(): Promise<void> | void;
};

export type ControllerDeps = {
  stt: SttPort;
  tts: TtsPort;
  /** The chat's existing send path (useChat().send). */
  send: (text: string) => void;
  onState?: (s: LoopState) => void;
  onClose?: () => void;
  locale?: string;
};

export class VoiceLoopController {
  state: LoopState = initialLoop;
  private listenCtrl: AbortController | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(private deps: ControllerDeps) {}

  /** Swap callbacks (the screen re-wires them each render). */
  update(deps: Partial<ControllerDeps>): void {
    this.deps = { ...this.deps, ...deps };
  }

  dispatch = (e: LoopEvent): void => {
    if (this.disposed) return;
    const { state, effects } = step(this.state, e);
    const changed = state !== this.state;
    this.state = state;
    if (changed) this.deps.onState?.(state);
    for (const fx of effects) this.run(fx);
  };

  /** Stop the mic and TTS without emitting state or close (unmount). Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.deps = { ...this.deps, onState: undefined, onClose: undefined };
    this.dispatch({ type: 'stop' });
    this.disposed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private run(fx: ReturnType<typeof step>['effects'][number]): void {
    switch (fx.type) {
      case 'listen': {
        if (fx.delayMs > 0) {
          const t = setTimeout(() => {
            this.timers.delete(t);
            this.openMic(fx.listenId);
          }, fx.delayMs);
          this.timers.add(t);
        } else this.openMic(fx.listenId);
        return;
      }
      case 'finishListen':
        void this.deps.stt.stop().catch(() => {});
        return;
      case 'abortListen':
        if (this.listenCtrl) {
          this.listenCtrl.abort();
          this.listenCtrl = null;
          this.deps.stt.abort();
        }
        return;
      case 'speak': {
        const id = fx.speakId;
        this.deps.tts.speak(fx.text, { onDone: () => this.dispatch({ type: 'spoken', speakId: id }) });
        return;
      }
      case 'stopSpeaking':
        void Promise.resolve(this.deps.tts.stop()).catch(() => {});
        return;
      case 'send':
        this.deps.send(fx.text);
        return;
      case 'close':
        this.deps.onClose?.();
        return;
    }
  }

  private openMic(listenId: number): void {
    const s = this.state;
    if (this.disposed || s.phase !== 'listening' || s.listenId !== listenId || s.approvalId !== null) return;
    const ctrl = new AbortController();
    this.listenCtrl = ctrl;
    this.deps.stt
      .listenOnce({
        locale: this.deps.locale,
        signal: ctrl.signal,
        onPartial: (t) => this.dispatch({ type: 'partial', listenId, text: t }),
      })
      .then(
        (r) => {
          if (this.listenCtrl === ctrl) this.listenCtrl = null;
          // A `partial: true` result is a normal final text (an empty one is never sent: see loop 'heard').
          if ('text' in r) this.dispatch({ type: 'heard', listenId, text: r.text });
          else this.dispatch({ type: 'listenFailed', listenId, error: r.error });
        },
        () => {
          if (this.listenCtrl === ctrl) this.listenCtrl = null;
          this.dispatch({ type: 'listenFailed', listenId, error: 'unknown' });
        },
      );
  }
}

/**
 * V3 text-to-speech for voice mode (docs/SPIKE-voice.md §3, Wave 3c VB).
 *
 * A thin wrapper over expo-speech: one utterance at a time, split into chunks no
 * longer than Speech.maxSpeechInputLength (Android caps each speak() call), with
 * exactly ONE onDone per speak() call:
 *   'done'    the last chunk finished
 *   'stopped' stop() was called, or a newer speak() replaced it
 *   'error'   the engine reported an error (the remaining chunks are dropped)
 * Callbacks of a replaced utterance never fire twice and never fire late.
 * Nothing is logged; the text only goes to the platform TTS engine.
 */
import * as Speech from 'expo-speech';
import { speakableText, speechChunks } from '@/lib/chatSurface';

export type SpeakResult = 'done' | 'stopped' | 'error';
export type SpeakOptions = { onDone?: (result: SpeakResult) => void; language?: string };

/** Android's documented cap is 4000; keep one character of headroom. */
const FALLBACK_MAX = 3999;

export function maxChunkLength(): number {
  const max = Speech.maxSpeechInputLength;
  return typeof max === 'number' && Number.isFinite(max) && max > 1 ? max - 1 : FALLBACK_MAX;
}

/** What speak() will hand to the engine, in order (markdown is made speakable first). */
export function chunksFor(markdown: string, max = maxChunkLength()): string[] {
  return speechChunks(speakableText(markdown), max);
}

type Current = { id: number; settle: (r: SpeakResult) => void };
let current: Current | null = null;
let counter = 0;

/** Settle the utterance in flight (if any) without touching the engine. */
function settleCurrent(result: SpeakResult) {
  const c = current;
  current = null;
  c?.settle(result);
}

/**
 * Speak `markdown`. Replaces anything already speaking (that one settles 'stopped').
 * Returns an id, mainly for tests. Empty text settles 'done' on the next tick.
 */
export function speak(markdown: string, opts: SpeakOptions = {}): number {
  settleCurrent('stopped');
  void Speech.stop();
  const id = ++counter;
  let settled = false;
  const me: Current = {
    id,
    settle: (r) => {
      if (settled) return;
      settled = true;
      opts.onDone?.(r);
    },
  };
  const chunks = chunksFor(markdown);
  if (chunks.length === 0) {
    void Promise.resolve().then(() => me.settle('done'));
    return id;
  }
  current = me;
  const finish = (r: SpeakResult) => {
    if (current?.id !== id) return; // replaced or stopped: already settled
    current = null;
    if (r === 'error') void Speech.stop();
    me.settle(r);
  };
  chunks.forEach((chunk, i) =>
    Speech.speak(chunk, {
      language: opts.language,
      onDone: i === chunks.length - 1 ? () => finish('done') : undefined,
      onStopped: () => finish('stopped'),
      onError: () => finish('error'),
    }),
  );
  return id;
}

/** Stop speaking now. The current utterance settles 'stopped' immediately. */
export function stop(): Promise<void> {
  settleCurrent('stopped');
  return Speech.stop();
}

/** True while an utterance started by speak() hasn't settled. */
export function isSpeaking(): boolean {
  return current !== null;
}

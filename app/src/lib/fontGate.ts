/**
 * Glass fix #1: Inter must never block startup. The root waits for useFonts() to settle
 * (loaded or failed) but at most FONT_DEADLINE_MS; then it renders with system fonts.
 * Once open the gate stays open. Fonts that arrive after the deadline apply to whatever
 * renders from then on (nothing is remounted, so navigation state is never reset).
 */
import { useEffect, useState } from 'react';

export const FONT_DEADLINE_MS = 3000;

export function useFontGate(loaded: boolean, error: unknown, deadlineMs: number = FONT_DEADLINE_MS): boolean {
  const settled = loaded || !!error;
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (settled || expired) return;
    const t = setTimeout(() => setExpired(true), deadlineMs);
    return () => clearTimeout(t);
  }, [settled, expired, deadlineMs]);
  return settled || expired;
}

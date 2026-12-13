/**
 * A1: fatal JS errors are written to a crash report (kind "js") before the
 * default handler runs (which, in a release build, ends the process).
 * Non-fatal errors are left alone. Chains to the previous handler always.
 */
import type { HermesCrashNative } from '../../../modules/hermes-crash';
import { errorMessage, exceptionName, jsFrames } from './scrub';

type Handler = (error: unknown, isFatal?: boolean) => void;
export type ErrorUtilsLike = { getGlobalHandler(): Handler; setGlobalHandler(h: Handler): void };

const MARK = Symbol.for('hermes.crashHandler');

export function installJsCrashHandler(native: Pick<HermesCrashNative, 'writeJsReport'> | null, eu: ErrorUtilsLike | undefined): boolean {
  if (!native || !eu) return false;
  const previous = eu.getGlobalHandler();
  if ((previous as unknown as Record<symbol, unknown>)?.[MARK]) return false; // already ours (fast refresh)
  const handler: Handler = (error, isFatal) => {
    if (isFatal) {
      try {
        native.writeJsReport(exceptionName(error), errorMessage(error), jsFrames(error instanceof Error ? error.stack : undefined));
      } catch {
        // never mask the real error
      }
    }
    previous?.(error, isFatal);
  };
  (handler as unknown as Record<symbol, unknown>)[MARK] = true;
  eu.setGlobalHandler(handler);
  return true;
}

/**
 * P2-3: a JSON request's deadline covers the body, not just the headers.
 *
 * `fetch` resolves when the response headers arrive; the body is read later with
 * `res.text()`. Clearing the request timer at that point let a stalled body keep
 * /health (and every other JSON call) pending forever. The JSON helpers keep their
 * AbortController timer running until the body is consumed and read the body
 * through `bodyBeforeDeadline`, which also rejects when the signal aborts — so the
 * deadline holds even if a fetch implementation does not wake a pending body read
 * on abort (expo/fetch on Android: unproven until a device run).
 */

/**
 * `res` with `text()`/`json()` that reject with `onAbort()` once `signal` aborts.
 * Status and headers pass through, so error-body helpers can take it unchanged.
 */
export function bodyBeforeDeadline(res: Response, signal: AbortSignal, onAbort: () => Error): Response {
  const text = () => raceAbort(res.text(), signal, onAbort);
  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
    url: res.url,
    text,
    json: () => text().then((t) => JSON.parse(t) as unknown),
  } as Response;
}

function raceAbort<T>(p: Promise<T>, signal: AbortSignal, onAbort: () => Error): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(onAbort());
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(onAbort());
    signal.addEventListener('abort', abort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', abort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(signal.aborted ? onAbort() : e);
      },
    );
  });
}

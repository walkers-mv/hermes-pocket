/**
 * Connectivity state (N1):
 *  offline     – the phone has no network at all
 *  unreachable – network is up but the bridge doesn't answer (usually Tailscale off)
 *  outdated    – bridge speaks a newer major API than this app build
 *  degraded    – bridge answers but reports Hermes is down
 *  ok          – bridge and Hermes reachable
 *  checking    – first probe hasn't finished yet
 */
import { SUPPORTED_API_MAJOR, type Health } from './protocol';

export type ConnState = 'checking' | 'offline' | 'unreachable' | 'outdated' | 'degraded' | 'ok';

export function deriveState(
  networkUp: boolean | null,
  health: Pick<Health, 'bridge' | 'upstream' | 'apiVersion'> | null | 'error',
): ConnState {
  if (networkUp === false) return 'offline';
  if (health === null) return 'checking';
  if (health === 'error' || !health.bridge) return 'unreachable';
  if (health.apiVersion !== null && health.apiVersion > SUPPORTED_API_MAJOR) return 'outdated';
  if (health.upstream === false) return 'degraded';
  return 'ok';
}

export const CONN_COPY: Record<ConnState, { title: string; detail: string } | null> = {
  checking: null,
  ok: null,
  offline: { title: 'No network', detail: 'Messages will send when you’re back online.' },
  unreachable: {
    title: 'Can’t reach your box',
    detail: 'Check that Tailscale is connected on this phone. Messages are queued.',
  },
  outdated: {
    title: 'App update needed',
    detail: 'The bridge on your box is newer than this app. Install the latest build. Messages are queued.',
  },
  degraded: { title: 'Hermes is down', detail: 'The bridge is up but Hermes isn’t answering. Messages are queued.' },
};

/** Poll interval: faster when something is wrong so recovery is noticed quickly. */
export function pollDelayMs(state: ConnState): number {
  return state === 'ok' ? 30_000 : 5_000;
}

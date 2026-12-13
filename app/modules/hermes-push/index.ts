/**
 * JS face of the native hermes-push module (Android, UnifiedPush). On iOS, web,
 * Jest and any build without the module, `HermesPush` is null and callers use
 * the no-op path in src/lib/push.ts.
 *
 * The device token goes IN (setCredentials) and never comes back out.
 */
import { requireOptionalNativeModule, type EventSubscription } from 'expo';

export type NativePushState = {
  /** See PushCore.kt status words; null before the first registration. */
  status: string | null;
  /** scheme://host[:port] of the endpoint; the full URL stays native (it's a capability). */
  endpointOrigin: string | null;
  hasCredentials: boolean;
  notificationsEnabled: boolean;
  /** Package of the acknowledged distributor, e.g. io.heckel.ntfy. Only from getState(). */
  distributor?: string | null;
};

export type HermesPushNative = {
  getDistributors(): string[];
  getState(): NativePushState;
  setCredentials(baseUrl: string, token: string, deviceName: string): Promise<boolean>;
  unpair(): Promise<void>;
  register(): Promise<'requested' | 'no_distributor'>;
  unregister(): Promise<void>;
  addListener(event: 'onPushStatus', cb: (s: NativePushState) => void): EventSubscription;
};

export const HermesPush = requireOptionalNativeModule<HermesPushNative>('HermesPush');

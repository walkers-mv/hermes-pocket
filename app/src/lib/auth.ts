/** Device credentials live only in the OS keystore (expo-secure-store). */
import * as SecureStore from 'expo-secure-store';
import { parseUnrevoked, type UnrevokedDevice } from './signOutNotice';

const KEY_URL = 'hermes.bridgeUrl';
const KEY_TOKEN = 'hermes.deviceToken';
const KEY_USER = 'hermes.user';
const KEY_DEVICE_ID = 'hermes.deviceId';
const KEY_DEVICE_NAME = 'hermes.deviceName';
const KEY_PAIRED_AT = 'hermes.pairedAt';
/** R8: id/name/host (never the token) of a pairing whose unpair could not revoke it. */
const KEY_UNREVOKED = 'hermes.unrevokedDevice';

/** Everything tied to one pairing. The bridge URL outlives it on purpose. */
const PAIRING_KEYS = [KEY_TOKEN, KEY_USER, KEY_DEVICE_ID, KEY_DEVICE_NAME, KEY_PAIRED_AT];

export type Credentials = {
  baseUrl: string;
  token: string;
  user: string | null;
  /** Bridge device id from POST /pair. Null for phones paired before 1.1.0. */
  deviceId: string | null;
  deviceName: string | null;
  /** Epoch ms. Null for phones paired before 1.1.0. */
  pairedAt: number | null;
};

export async function loadCredentials(): Promise<Credentials | null> {
  const [baseUrl, token, user, deviceId, deviceName, pairedAt] = await Promise.all(
    [KEY_URL, KEY_TOKEN, KEY_USER, KEY_DEVICE_ID, KEY_DEVICE_NAME, KEY_PAIRED_AT].map((k) => SecureStore.getItemAsync(k)),
  );
  if (!baseUrl || !token) return null;
  const at = pairedAt ? Number(pairedAt) : NaN;
  return { baseUrl, token, user, deviceId, deviceName, pairedAt: Number.isFinite(at) ? at : null };
}

async function setOrDelete(key: string, value: string | null): Promise<void> {
  if (value) await SecureStore.setItemAsync(key, value);
  else await SecureStore.deleteItemAsync(key);
}

export async function saveCredentials(c: Credentials): Promise<void> {
  await SecureStore.setItemAsync(KEY_URL, c.baseUrl);
  await SecureStore.setItemAsync(KEY_TOKEN, c.token);
  await setOrDelete(KEY_USER, c.user);
  await setOrDelete(KEY_DEVICE_ID, c.deviceId);
  await setOrDelete(KEY_DEVICE_NAME, c.deviceName);
  await setOrDelete(KEY_PAIRED_AT, c.pairedAt !== null ? String(c.pairedAt) : null);
}

/** Change only the bridge address (the box moved); the pairing is kept. */
export async function saveBridgeUrl(baseUrl: string): Promise<void> {
  await SecureStore.setItemAsync(KEY_URL, baseUrl);
}

export async function clearCredentials(): Promise<void> {
  await Promise.all(PAIRING_KEYS.map((k) => SecureStore.deleteItemAsync(k)));
  // Keep the bridge URL so re-pairing only needs a new code.
}

export async function lastBridgeUrl(): Promise<string | null> {
  return SecureStore.getItemAsync(KEY_URL);
}

/** R8: remember (or forget, with null) a pairing the bridge may still accept. Non-secret. */
export async function saveUnrevokedDevice(d: UnrevokedDevice | null): Promise<void> {
  await setOrDelete(KEY_UNREVOKED, d ? JSON.stringify(d) : null);
}

export async function loadUnrevokedDevice(): Promise<UnrevokedDevice | null> {
  return parseUnrevoked(await SecureStore.getItemAsync(KEY_UNREVOKED));
}

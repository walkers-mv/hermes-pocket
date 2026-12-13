import { useKeepAwake } from 'expo-keep-awake';

/**
 * Keeps the screen on while mounted. The chat screen mounts it only while a
 * reply is streaming, so the phone doesn't lock and drop the connection
 * mid-answer. It only has an effect while the app is in the foreground; there
 * is deliberately no background execution here.
 */
export function StreamKeepAwake() {
  // suppressDeactivateWarnings: on Android, releasing after the Activity is gone
  // can otherwise surface an unhandled rejection (expo-keep-awake SDK 58 docs).
  useKeepAwake('hermes-stream', { suppressDeactivateWarnings: true });
  return null;
}

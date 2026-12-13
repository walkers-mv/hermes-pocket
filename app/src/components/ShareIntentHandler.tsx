/**
 * W3b-A share target: listens for Android share intents (expo-share-intent) and
 * opens the /share picker. Waits until the app is paired and the navigator is
 * mounted; an unpaired phone keeps the share until pairing finishes. Never logs
 * what was shared.
 */
import { router, useRootNavigationState } from 'expo-router';
import { useShareIntent } from 'expo-share-intent';
import { useEffect } from 'react';
import { payloadFromIntent, stashShare } from '@/lib/share';

export function ShareIntentHandler({ paired }: { paired: boolean }) {
  const { hasShareIntent, shareIntent, resetShareIntent } = useShareIntent();
  const navKey = useRootNavigationState()?.key;
  useEffect(() => {
    if (!hasShareIntent || !paired || !navKey) return;
    const payload = payloadFromIntent(shareIntent);
    resetShareIntent();
    if (!payload) return;
    router.push({ pathname: '/share', params: { key: stashShare(payload) } });
  }, [hasShareIntent, shareIntent, paired, navKey, resetShareIntent]);
  return null;
}

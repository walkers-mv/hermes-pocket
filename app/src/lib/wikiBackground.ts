/**
 * 1.11.1 hotfix (t4, 28 Nov): the 6-hourly background reconcile is OFF.
 *
 * 1.11.0 crashed at launch on the owner's phone (Android 17) before any network call. The two
 * pieces new at start-up were androidx WorkManager (pulled in by expo-background-task /
 * expo-task-manager, initialised by androidx.startup before app code) and the hermes-alarms
 * OnCreate re-arm. This build removes both background-task libraries and guards the module,
 * which records any start-up error (Settings → Alarms → Alarm check shows it).
 *
 * Reconcile still runs on start-up/foreground and after every wiki save (wikiSync), and armed
 * alarms fire offline from the persisted set, so the only loss is the periodic refresh.
 *
 * This file is still imported from the root layout for one reason: it hands wikiSync the
 * alarms wrapper at app start.
 */
import { alarms } from './alarms';
import { wikiSync } from './wikiSync';

wikiSync.useAlarms(alarms);

export const WIKI_SYNC_TASK = 'hermes-wiki-reconcile';

/** No-op in 1.11.1 (background job removed); kept so callers don't change. Never throws. */
export async function setBackgroundSync(_on: boolean): Promise<void> {
  return;
}

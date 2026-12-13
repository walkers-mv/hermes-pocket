/**
 * JS face of the native hermes-crash module (Android, A1). On iOS, web, Jest and
 * any build without the module, `HermesCrash` is null and src/lib/crash/* no-ops.
 *
 * Reports are files in the app's noBackupFilesDir; see android/.../Report.kt.
 */
import { requireOptionalNativeModule } from 'expo';

export type PendingReport = { name: string; json: string };

export type HermesCrashNative = {
  /** Synchronous: the JS fatal handler must finish writing before the process dies. */
  writeJsReport(exception: string, message: string, stack: string): string;
  list(): Promise<PendingReport[]>;
  remove(name: string): Promise<boolean>;
};

export const HermesCrash = requireOptionalNativeModule<HermesCrashNative>('HermesCrash');

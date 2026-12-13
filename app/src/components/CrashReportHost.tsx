/**
 * A1: uploads pending crash reports (lib/crash/upload) when the app starts
 * connected, on reconnect, and on foreground. Mounted once in the root layout.
 * Renders nothing; failures stay silent (the files are retried next time).
 */
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { HermesCrash } from '../../modules/hermes-crash';
import { useApp } from '@/lib/AppContext';
import { uploadPending } from '@/lib/crash/upload';

export function CrashReportHost() {
  const { client, conn } = useApp();
  const online = conn === 'ok';
  useEffect(() => {
    if (!client || !online || !HermesCrash) return;
    const run = () => {
      uploadPending(client, HermesCrash).catch(() => undefined);
    };
    run();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') run();
    });
    return () => sub.remove();
  }, [client, online]);
  return null;
}

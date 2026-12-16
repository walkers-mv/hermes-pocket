import { SettingsBody } from '@/components/you/SettingsBody';

/** /settings: the same sections the You tab shows (deep links and old pushes still land here). */
export default function SettingsScreen() {
  return <SettingsBody testID="settings-screen" />;
}

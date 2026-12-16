/**
 * You tab (RD shell): everything that was Settings, plus the box's status, devices
 * and the checks. /settings renders the same SettingsBody.
 */
import { useTheme } from '@/components/theme';
import { StartScreenSetting } from '@/components/launcher/StartScreenSetting';
import { AppearanceSetting } from '@/components/you/AppearanceSetting';
import { DevicesSection } from '@/components/you/DevicesSection';
import { Section, SettingsBody, SettingsLink } from '@/components/you/SettingsBody';

export default function YouScreen() {
  const theme = useTheme();
  return (
    <SettingsBody
      testID="you-screen"
      inTabs
      afterBox={
        <Section title="Agent" theme={theme}>
          <SettingsLink label="Agent & box status" detail="Gateway, patches, model, jobs, crashes." href="/agent" testID="you-agent" />
        </Section>
      }
      beforeDevice={
        <>
          <DevicesSection />
          <StartScreenSetting />
          <AppearanceSetting />
        </>
      }
    />
  );
}

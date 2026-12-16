/**
 * You tab (RD shell): everything that was Settings, plus the box's status, devices
 * and the checks. /settings renders the same SettingsBody.
 */
import { router, type Href } from 'expo-router';
import { Pressable, StyleSheet, Text } from 'react-native';
import { useTheme } from '@/components/theme';
import { DevicesSection } from '@/components/you/DevicesSection';
import { Section, SettingsBody } from '@/components/you/SettingsBody';

function Link({ label, detail, href, testID }: { label: string; detail?: string; href: Href; testID: string }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => router.push(href)}
      accessibilityRole="button"
      accessibilityLabel={label}
      testID={testID}
      style={({ pressed }) => [styles.link, pressed && { opacity: 0.6 }]}
    >
      <Text style={{ color: theme.accent, fontSize: 15 }}>{label} ›</Text>
      {detail ? <Text style={[styles.detail, { color: theme.textDim }]}>{detail}</Text> : null}
    </Pressable>
  );
}

export default function YouScreen() {
  const theme = useTheme();
  return (
    <SettingsBody
      testID="you-screen"
      afterBox={
        <Section title="Agent" theme={theme}>
          <Link
            label="Agent & box status"
            detail="Gateway, patches, model, jobs, crashes."
            href="/agent"
            testID="you-agent"
          />
        </Section>
      }
      beforeDevice={
        <>
          <DevicesSection />
          {/* Integration (lead): the launcher lane's StartScreenSetting row goes here. */}
        </>
      }
    />
  );
}

const styles = StyleSheet.create({
  link: { minHeight: 44, justifyContent: 'center', paddingVertical: 8 },
  detail: { fontSize: 13, marginTop: 2 },
});

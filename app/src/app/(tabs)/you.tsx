/**
 * You tab (RD shell): everything that was Settings, plus the box's status, devices
 * and the checks. /settings renders the same SettingsBody.
 * Glass (G4): its own 30px title like Chats / Work / Library, no navigator header.
 */
import { useNavigation } from 'expo-router';
import { useLayoutEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { typography, useTheme } from '@/components/theme';
import { StartScreenSetting } from '@/components/launcher/StartScreenSetting';
import { AppearanceSetting } from '@/components/you/AppearanceSetting';
import { DevicesSection } from '@/components/you/DevicesSection';
import { Section, SettingsBody, SettingsLink } from '@/components/you/SettingsBody';

export default function YouScreen() {
  const theme = useTheme();
  const navigation = useNavigation();
  useLayoutEffect(() => {
    navigation.setOptions?.({ headerShown: false });
  }, [navigation]);
  return (
    <SafeAreaView edges={['top']} style={styles.flex}>
      <View style={styles.header}>
        <Text style={[styles.h1, { color: theme.text }]} accessibilityRole="header">
          You
        </Text>
      </View>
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
    </SafeAreaView>
  );
}

// Same title block as Work / Library (paddingTop 22 under the safe area, 20 sides).
const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { paddingHorizontal: 20, paddingTop: 22, paddingBottom: 6 },
  h1: { ...typography.title },
});

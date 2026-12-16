// A1: the JS fatal-error handler goes in first, before anything else can throw.
import '@/lib/crash/install';
import { Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold, useFonts } from '@expo-google-fonts/inter';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { ActivityIndicator, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { CrashReportHost } from '@/components/CrashReportHost';
import { GlassRoot } from '@/components/glass';
import { ShareIntentHandler } from '@/components/ShareIntentHandler';
import { useTheme } from '@/components/theme';
import { WikiSyncHost } from '@/components/WikiSyncHost';
import { WikiEntryButton } from '@/components/WikiTree';
import { AppProvider, useApp } from '@/lib/AppContext';
import { useStartScreenRedirect } from '@/lib/launch';
// Defines the background reconcile task at module scope (a headless start has no tree).
import '@/lib/wikiBackground';

function RootStack({ fontsReady }: { fontsReady: boolean }) {
  const { ready, creds } = useApp();
  const theme = useTheme();
  // Open to Launcher (You tab): a cold start with no deep link or share lands on /launcher.
  const { pending: launchPending } = useStartScreenRedirect();
  // Glass: nothing with text renders before Inter is in (no system-font flash).
  if (!ready || launchPending || !fontsReady) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.bg }}>
        <ActivityIndicator color={theme.textDim} />
      </View>
    );
  }
  const paired = creds !== null;
  return (
    <>
      <StatusBar style={theme.dark ? 'light' : 'dark'} />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: theme.bg },
          headerTintColor: theme.text,
          headerShadowVisible: false,
          // Glass: screens are transparent over GlassRoot's one static backdrop.
          contentStyle: { backgroundColor: 'transparent' },
        }}
      >
        <Stack.Protected guard={paired}>
          {/* RD shell: the four tabs (Chats · Work · Library · You); `/` is Chats. Everything below pushes over them. */}
          <Stack.Screen name="(tabs)" options={{ headerShown: false, title: 'Hermes' }} />
          <Stack.Screen name="launcher" options={{ headerShown: false, title: 'Launcher' }} />
          <Stack.Screen name="session/[id]" options={{ title: '' }} />
          <Stack.Screen name="settings" options={{ title: 'Settings' }} />
          <Stack.Screen name="settings/approval-rules" options={{ title: 'Approval rules' }} />
          <Stack.Screen name="settings/voice-diagnostics" options={{ title: 'Voice check' }} />
          <Stack.Screen name="settings/alarm-check" options={{ title: 'Alarm check' }} />
          <Stack.Screen name="artifact/[id]" options={{ title: '' }} />
          <Stack.Screen name="artifacts" options={{ title: 'Library', headerRight: () => <WikiEntryButton /> }} />
          <Stack.Screen name="wiki/index" options={{ title: 'Notes' }} />
          <Stack.Screen name="wiki/agenda" options={{ title: 'Agenda' }} />
          <Stack.Screen name="wiki/[id]" options={{ title: '' }} />
          <Stack.Screen name="inbox/index" options={{ title: 'Inbox' }} />
          <Stack.Screen name="inbox/[id]" options={{ title: 'Notification' }} />
          <Stack.Screen name="jobs/index" options={{ title: 'Scheduled' }} />
          <Stack.Screen name="jobs/new" options={{ title: 'New job' }} />
          <Stack.Screen name="jobs/[id]/index" options={{ title: 'Job' }} />
          <Stack.Screen name="jobs/[id]/edit" options={{ title: 'Edit job' }} />
          <Stack.Screen name="jobs/[id]/runs/[sid]" options={{ title: 'Run log' }} />
          <Stack.Screen name="kanban/index" options={{ title: 'Kanban', headerShown: false }} />
          <Stack.Screen name="kanban/[id]" options={{ title: 'Task', headerShown: false }} />
          <Stack.Screen name="kanban/dispatcher" options={{ title: 'Dispatcher' }} />
          <Stack.Screen name="kanban/timeline" options={{ title: 'Timeline' }} />
          <Stack.Screen name="agent/index" options={{ title: 'Agent' }} />
          <Stack.Screen name="agent/doc" options={{ title: '' }} />
          <Stack.Screen name="agent/skills" options={{ title: 'Skills' }} />
          <Stack.Screen name="share" options={{ title: 'Share to Hermes' }} />
          <Stack.Screen name="start" options={{ title: '' }} />
        </Stack.Protected>
        <Stack.Protected guard={!paired}>
          <Stack.Screen name="pair" options={{ title: 'Connect to Hermes', headerShown: false }} />
        </Stack.Protected>
      </Stack>
      <ShareIntentHandler paired={paired} />
      <WikiSyncHost />
      <CrashReportHost />
    </>
  );
}

export default function RootLayout() {
  const [fontsLoaded, fontError] = useFonts({ Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold });
  return (
    <SafeAreaProvider>
      <GlassRoot>
        <AppProvider>
          {/* A font that fails to load falls back to the system font rather than blocking the app. */}
          <RootStack fontsReady={fontsLoaded || !!fontError} />
        </AppProvider>
      </GlassRoot>
    </SafeAreaProvider>
  );
}

// A1: the JS fatal-error handler goes in first, before anything else can throw.
import '@/lib/crash/install';
import { Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold, useFonts } from '@expo-google-fonts/inter';
import { Stack, ThemeProvider, type Theme as NavTheme } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useMemo } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { CrashReportHost } from '@/components/CrashReportHost';
import { GlassRoot, ScreenCanvas } from '@/components/glass';
import { ShareIntentHandler } from '@/components/ShareIntentHandler';
import { fonts, useTheme, type Theme } from '@/components/theme';
import { WikiSyncHost } from '@/components/WikiSyncHost';
import { WikiEntryButton } from '@/components/WikiTree';
import { AppProvider, useApp } from '@/lib/AppContext';
import { useFontGate } from '@/lib/fontGate';
import { useStartScreenRedirect } from '@/lib/launch';
// Defines the background reconcile task at module scope (a headless start has no tree).
import '@/lib/wikiBackground';

/**
 * Navigation theme from the glass tokens: the navigator's own containers paint `bg` (never
 * the library's default light grey), and JS headers (the tabs') title in Inter. fontWeight
 * stays 'normal': the family carries the weight (Android ignores weight on custom families).
 */
function navTheme(theme: Theme): NavTheme {
  return {
    dark: theme.dark,
    colors: { primary: theme.link, background: theme.bg, card: theme.bg, text: theme.text, border: theme.border, notification: theme.badge },
    fonts: {
      regular: { fontFamily: fonts.regular, fontWeight: 'normal' },
      medium: { fontFamily: fonts.medium, fontWeight: 'normal' },
      bold: { fontFamily: fonts.semibold, fontWeight: 'normal' },
      heavy: { fontFamily: fonts.bold, fontWeight: 'normal' },
    },
  };
}

/** Stack screen layout: each screen paints its own opaque canvas (no see-through on push; ScreenCanvas). */
const screenLayout = ({ children }: { children: React.ReactNode }) => <ScreenCanvas>{children}</ScreenCanvas>;

function RootStack({ fontsReady }: { fontsReady: boolean }) {
  const { ready, creds } = useApp();
  const theme = useTheme();
  const nav = useMemo(() => navTheme(theme), [theme]);
  // Open to Launcher (You tab): a cold start with no deep link or share lands on /launcher.
  const { pending: launchPending } = useStartScreenRedirect();
  // Glass: nothing with text renders before Inter is in (no system-font flash), for at most
  // FONT_DEADLINE_MS: a font load that never settles starts the app with system fonts.
  if (!ready || launchPending || !fontsReady) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.bg }}>
        <ActivityIndicator color={theme.textDim} />
      </View>
    );
  }
  const paired = creds !== null;
  return (
    <ThemeProvider value={nav}>
      <StatusBar style={theme.dark ? 'light' : 'dark'} />
      <Stack
        screenLayout={screenLayout}
        screenOptions={{
          // Glass: the native header is transparent over the screen's canvas (orbs run up behind
          // it); ScreenCanvas tints it like the other fixed bars and pads content below it.
          headerTransparent: true,
          headerStyle: { backgroundColor: 'transparent' },
          headerTintColor: theme.text,
          headerTitleStyle: { fontFamily: fonts.semibold, fontSize: 17, color: theme.text },
          headerShadowVisible: false,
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
    </ThemeProvider>
  );
}

export default function RootLayout() {
  const [fontsLoaded, fontError] = useFonts({ Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold });
  const fontsReady = useFontGate(fontsLoaded, fontError);
  return (
    <SafeAreaProvider>
      <GlassRoot>
        <AppProvider>
          {/* A font that fails to load, or hasn't loaded by the deadline, falls back to the system font rather than blocking the app. */}
          <RootStack fontsReady={fontsReady} />
        </AppProvider>
      </GlassRoot>
    </SafeAreaProvider>
  );
}

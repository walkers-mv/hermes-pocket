/**
 * RD shell: the four bottom tabs (Chats · Work · Library · You) that replace the side
 * drawer. Every other route (/session/[id], /inbox, /jobs, /kanban, /artifacts, /wiki,
 * /agent, /settings, …) stays a Stack screen pushed over the tabs, so deep links and
 * Back keep working; `/` is the Chats tab.
 *
 * The dot on Work replaces the hamburger's unread dot: Pulse counts (B1) when the
 * bridge has /pulse, else the Inbox unread count (lib/chatlist.ts useUnreadCount).
 */
import { useFocusEffect } from 'expo-router';
import { Tabs } from 'expo-router/js-tabs';
import { useCallback, useState, type ComponentType } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChatsIcon, LibraryTabIcon, WorkIcon, YouIcon } from '@/components/DrawerIcons';
import { BlurBar, ChromeRing } from '@/components/glass';
import { font, sizes, typography, useTheme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import { useWorkDot } from '@/lib/pulse';

function TabIcon({ Icon, color, focused, dot }: { Icon: ComponentType<{ color: string; size?: number }>; color: unknown; focused: boolean; dot?: boolean }) {
  const theme = useTheme();
  const icon = <Icon color={typeof color === 'string' ? color : theme.tabInactive} size={22} />;
  return (
    <View style={styles.slot}>
      {/* Glass: the active icon sits in the metallic chrome ring (boards G1–G4 nav). */}
      {focused ? <ChromeRing>{icon}</ChromeRing> : icon}
      {dot && <View testID="work-tab-dot" style={[styles.dot, { backgroundColor: theme.badge, borderColor: theme.chrome.inner }]} />}
    </View>
  );
}

/** Glass tab bar background: real blur (BlurBar) under the translucent `tabBar` fill. */
function TabBarBackground() {
  const theme = useTheme();
  // Background only: never takes a touch meant for the tab items above it.
  return <BlurBar pointerEvents="none" fade="above" fill={theme.tabBar} style={StyleSheet.absoluteFill} />;
}

export default function TabsLayout() {
  const theme = useTheme();
  const { conn } = useApp();
  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  const dot = useWorkDot(conn === 'ok' && focused);
  const insets = useSafeAreaInsets();

  return (
    <Tabs
      screenOptions={{
        // Tab headers sit straight on the backdrop (the (tabs) stack screen paints it).
        headerStyle: { backgroundColor: 'transparent' },
        headerTintColor: theme.text,
        headerTitleStyle: { ...typography.heading, color: theme.text },
        headerShadowVisible: false,
        // Glass: scenes are transparent over GlassRoot's backdrop.
        sceneStyle: { backgroundColor: 'transparent' },
        // Glass nav (boards G1–G4): blurred translucent bar, 1px top border, room for the 52x36
        // chrome ring over a 12px label. A custom height replaces the library's (49 + inset), so
        // the bottom inset is added back.
        tabBarBackground: () => <TabBarBackground />,
        tabBarStyle: {
          backgroundColor: 'transparent',
          borderTopColor: theme.tabBarBorder,
          borderTopWidth: 1,
          elevation: 0,
          shadowOpacity: 0,
          height: TAB_BAR_HEIGHT + insets.bottom,
          paddingTop: 8,
        },
        tabBarIconStyle: styles.iconSlot,
        tabBarActiveTintColor: theme.tabActive,
        tabBarInactiveTintColor: theme.tabInactive,
        tabBarLabel: ({ focused: f, color, children }) => (
          <Text style={[styles.label, font(f ? '600' : '500'), { color }]} numberOfLines={1}>
            {children}
          </Text>
        ),
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: 'Chats',
          tabBarButtonTestID: 'tab-chats',
          tabBarIcon: ({ color, focused: f }) => <TabIcon Icon={ChatsIcon} color={color} focused={f} />,
        }}
      />
      <Tabs.Screen
        name="work"
        options={{
          title: 'Work',
          tabBarButtonTestID: 'tab-work',
          tabBarAccessibilityLabel: dot ? 'Work, needs you' : 'Work',
          tabBarIcon: ({ color, focused: f }) => <TabIcon Icon={WorkIcon} color={color} focused={f} dot={dot} />,
        }}
      />
      <Tabs.Screen
        name="library"
        options={{
          title: 'Library',
          tabBarButtonTestID: 'tab-library',
          tabBarIcon: ({ color, focused: f }) => <TabIcon Icon={LibraryTabIcon} color={color} focused={f} />,
        }}
      />
      <Tabs.Screen
        name="you"
        options={{
          title: 'You',
          tabBarButtonTestID: 'tab-you',
          tabBarIcon: ({ color, focused: f }) => <TabIcon Icon={YouIcon} color={color} focused={f} />,
        }}
      />
    </Tabs>
  );
}

const TAB_BAR_HEIGHT = 68;
/** Work dot geometry: inside the ChromeRing, off its stroke. */
const DOT = 9;
const DOT_TOP = 6;
const DOT_RIGHT = 12;

const styles = StyleSheet.create({
  // The library's icon slot is 31x28; the glass icon box (and chrome ring) is 52x36.
  iconSlot: { width: sizes.tabIcon.width, height: sizes.tabIcon.height },
  slot: { width: sizes.tabIcon.width, height: sizes.tabIcon.height, alignItems: 'center', justifyContent: 'center' },
  // On the icon's top-right corner (22px icon centred in 52x36: x 15–37, y 7–29): 4+ px inside the
  // chrome ring's 2px stroke on every side, never on it.
  dot: { position: 'absolute', top: DOT_TOP, right: DOT_RIGHT, width: DOT, height: DOT, borderRadius: DOT / 2, borderWidth: 1.5 },
  label: { fontSize: 12, marginTop: 4 },
});

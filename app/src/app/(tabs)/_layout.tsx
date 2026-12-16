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
import { useTheme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import { useWorkDot } from '@/lib/pulse';

function TabIcon({ Icon, color, focused, dot }: { Icon: ComponentType<{ color: string; size?: number }>; color: unknown; focused: boolean; dot?: boolean }) {
  const theme = useTheme();
  return (
    <View style={[styles.pill, focused && { backgroundColor: theme.tabActiveBg }]}>
      <Icon color={typeof color === 'string' ? color : theme.tabInactive} size={20} />
      {dot && <View testID="work-tab-dot" style={[styles.dot, { backgroundColor: theme.badge }]} />}
    </View>
  );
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
        headerStyle: { backgroundColor: theme.bg },
        headerTintColor: theme.text,
        headerShadowVisible: false,
        // Glass: scenes are transparent over GlassRoot's backdrop.
        sceneStyle: { backgroundColor: 'transparent' },
        // Wireframe nav: flat, 1px top border, room for the 56x30 pill over an 11px label.
        // A custom height replaces the library's (49 + inset), so the bottom inset is added back.
        tabBarStyle: {
          backgroundColor: theme.tabBar,
          borderTopColor: theme.tabBarBorder,
          borderTopWidth: 1,
          elevation: 0,
          shadowOpacity: 0,
          height: TAB_BAR_HEIGHT + insets.bottom,
          paddingTop: 6,
        },
        tabBarIconStyle: styles.iconSlot,
        tabBarActiveTintColor: theme.tabActive,
        tabBarInactiveTintColor: theme.tabInactive,
        tabBarLabel: ({ focused: f, color, children }) => (
          <Text style={[styles.label, { color, fontWeight: f ? '600' : '400' }]} numberOfLines={1}>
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

const TAB_BAR_HEIGHT = 64;

const styles = StyleSheet.create({
  // The library's icon slot is 31x28; the active pill is 56x30 (wireframe C1/C2 nav).
  iconSlot: { width: 56, height: 30 },
  pill: { width: 56, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  dot: { position: 'absolute', top: 2, right: 10, width: 9, height: 9, borderRadius: 5 },
  label: { fontSize: 11, marginTop: 2 },
});

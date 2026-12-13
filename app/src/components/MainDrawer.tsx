import { router, type Href } from 'expo-router';
import { useEffect, useState, type ComponentType } from 'react';
import { Animated, Easing, Modal, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  AgentsIcon,
  ChatsIcon,
  CloseIcon,
  KanbanIcon,
  LibraryDrawerIcon,
  NotificationsIcon,
  ScheduledIcon,
  SettingsIcon,
  WikiIcon,
} from './DrawerIcons';
import { useTheme } from './theme';

/**
 * Chat list side drawer (docs/design/drawer-nav-spec.md). An overlay, not a
 * route: a transparent Modal over the still-mounted chat list, so the list
 * keeps its scroll position and state. Close: X, scrim tap, Android back
 * (Modal onRequestClose), or picking a row — which closes FIRST, then routes.
 */
export const DRAWER_WIDTH = 300;
export const OPEN_MS = 260;
const CLOSE_MS = 200;

type Row = { key: string; label: string; Icon: ComponentType<{ color: string; size?: number }>; href?: Href };

const TOP: Row[] = [
  { key: 'chats', label: 'Chats', Icon: ChatsIcon },
  { key: 'notifications', label: 'Notifications', Icon: NotificationsIcon, href: '/inbox' },
  { key: 'scheduled', label: 'Scheduled', Icon: ScheduledIcon, href: '/jobs' },
  { key: 'kanban', label: 'Kanban', Icon: KanbanIcon, href: '/kanban' },
  { key: 'library', label: 'Library', Icon: LibraryDrawerIcon, href: '/artifacts' },
  { key: 'agents', label: 'Agents', Icon: AgentsIcon, href: '/agent' },
  { key: 'wiki', label: 'Wiki', Icon: WikiIcon, href: '/wiki' },
];
const SETTINGS: Row = { key: 'settings', label: 'Settings', Icon: SettingsIcon, href: '/settings' };

export type DrawerKey = 'chats' | 'kanban';

/** `active` is the screen hosting the drawer (the chat list, or the Kanban board); its row is highlighted and picking it just closes. */
export function MainDrawer({
  open,
  onClose,
  badge,
  active = 'chats',
}: {
  open: boolean;
  onClose: () => void;
  badge: string | null;
  active?: DrawerKey;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { width: screenW } = useWindowDimensions();
  const width = Math.min(DRAWER_WIDTH, Math.round(screenW * 0.85)) || DRAWER_WIDTH;
  const [progress] = useState(() => new Animated.Value(open ? 1 : 0));
  // Stays mounted through the exit animation, then the Modal goes away.
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);

  useEffect(() => {
    const native = Platform.OS !== 'web';
    if (open) {
      Animated.timing(progress, { toValue: 1, duration: OPEN_MS, easing: Easing.out(Easing.cubic), useNativeDriver: native }).start();
    } else {
      Animated.timing(progress, { toValue: 0, duration: CLOSE_MS, easing: Easing.in(Easing.cubic), useNativeDriver: native }).start(
        ({ finished }) => finished && setMounted(false),
      );
    }
  }, [open, progress]);

  /** Close at once (no exit animation over the next screen), then route. */
  const select = (row: Row) => {
    progress.stopAnimation();
    progress.setValue(0);
    setMounted(false);
    onClose();
    if (row.key === active) return;
    if (row.key === 'chats') router.dismissTo('/');
    else if (row.href) router.push(row.href);
  };

  const renderRow = (row: Row) => {
    const isActive = row.key === active;
    const fg = isActive ? theme.drawerActiveText : theme.text;
    const rowBadge = row.key === 'notifications' ? badge : null;
    return (
      <Pressable
        key={row.key}
        onPress={() => select(row)}
        accessibilityRole="button"
        accessibilityLabel={rowBadge ? `${row.label}, ${rowBadge} unread` : row.label}
        accessibilityState={{ selected: isActive }}
        testID={`drawer-${row.key}`}
        style={({ pressed }) => [
          styles.row,
          { backgroundColor: isActive ? theme.drawerActive : pressed ? theme.surfaceAlt : 'transparent' },
        ]}
      >
        <row.Icon color={fg} size={22} />
        <Text style={[styles.label, { color: fg }]} numberOfLines={1}>
          {row.label}
        </Text>
        {rowBadge && (
          <View style={[styles.badge, { backgroundColor: theme.danger }]} testID="inbox-badge">
            <Text style={[styles.badgeText, { color: theme.onDanger }]}>{rowBadge}</Text>
          </View>
        )}
      </Pressable>
    );
  };

  return (
    <Modal testID="drawer-modal" visible={mounted} transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={onClose}>
      <Animated.View style={[StyleSheet.absoluteFill, { opacity: progress }]}>
        <Pressable
          style={[StyleSheet.absoluteFill, { backgroundColor: theme.scrim }]}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close menu"
          testID="drawer-scrim"
        />
      </Animated.View>
      <Animated.View
        accessibilityViewIsModal
        accessibilityLabel="Main menu"
        testID="drawer-panel"
        style={[
          styles.panel,
          {
            width,
            backgroundColor: theme.drawer,
            borderRightColor: theme.drawerBorder,
            paddingTop: insets.top + 8,
            paddingBottom: 24 + insets.bottom,
            transform: [{ translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [-width, 0] }) }],
          },
        ]}
      >
        <View style={styles.head}>
          <Text style={[styles.wordmark, { color: theme.text }]} accessibilityRole="header">
            Hermes
          </Text>
          <Pressable
            onPress={onClose}
            style={styles.close}
            accessibilityRole="button"
            accessibilityLabel="Close menu"
            testID="drawer-close"
          >
            <CloseIcon color={theme.text} />
          </Pressable>
        </View>
        {TOP.map(renderRow)}
        <View style={styles.spacer} />
        <View style={[styles.divider, { backgroundColor: theme.drawerBorder }]} />
        {renderRow(SETTINGS)}
      </Animated.View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  panel: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    borderRightWidth: 1,
    paddingHorizontal: 12,
    flexDirection: 'column',
    gap: 4,
  },
  head: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingLeft: 12, paddingRight: 4, paddingBottom: 12 },
  wordmark: { fontSize: 24, fontWeight: '700' },
  close: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
  row: { height: 52, borderRadius: 12, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 16 },
  label: { flex: 1, fontSize: 16, fontWeight: '500' },
  badge: { minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 6, alignItems: 'center', justifyContent: 'center' },
  badgeText: { fontSize: 11, fontWeight: '700' },
  spacer: { flex: 1 },
  divider: { height: 1, marginVertical: 4 },
});

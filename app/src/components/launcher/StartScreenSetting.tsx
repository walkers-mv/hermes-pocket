/**
 * RD lane `launcher`: "Open to Launcher" preference switch for the You tab.
 * Persists `startScreen: 'chats' | 'launcher'` via `lib/launch.ts`.
 */
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { useTheme } from '@/components/theme';
import { useStartScreen } from '@/lib/launch';

export type StartScreenSettingProps = {
  /** Optional section heading above the card (e.g. "Start screen"). */
  title?: string;
  testID?: string;
};

export function StartScreenSetting({ title, testID = 'start-screen-setting' }: StartScreenSettingProps) {
  const theme = useTheme();
  const [startScreen, setStartScreen] = useStartScreen();
  const enabled = startScreen === 'launcher';

  const onToggle = (next: boolean) => {
    setStartScreen(next ? 'launcher' : 'chats');
  };

  return (
    <View style={styles.section} testID={testID}>
      {title ? (
        <Text style={[styles.head, { color: theme.textDim }]} accessibilityRole="header">
          {title}
        </Text>
      ) : null}
      <View style={[styles.group, { backgroundColor: theme.surface }]}>
        <Pressable
          onPress={() => onToggle(!enabled)}
          accessibilityRole="switch"
          accessibilityLabel="Open to Launcher"
          accessibilityHint="When enabled, opening Hermes starts on the quick voice and prompt launcher instead of Chats"
          accessibilityState={{ checked: enabled }}
          testID="start-screen-row"
          style={({ pressed }) => [styles.row, pressed && { backgroundColor: theme.surfaceAlt }]}
        >
          <View style={styles.body}>
            <Text style={[styles.label, { color: theme.text }]} numberOfLines={1}>
              Open to Launcher
            </Text>
            <Text style={[styles.detail, { color: theme.textDim }]} numberOfLines={2}>
              Start on the quick prompt and voice launcher instead of Chats.
            </Text>
          </View>
          <Switch
            value={enabled}
            onValueChange={onToggle}
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            testID="start-screen-switch"
            trackColor={{ false: theme.border, true: theme.accent }}
          />
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { paddingHorizontal: 16, paddingTop: 16 },
  head: { fontSize: 11, fontWeight: '600', letterSpacing: 0.66, textTransform: 'uppercase', marginBottom: 6 },
  group: { borderRadius: 12, overflow: 'hidden' },
  row: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 12,
  },
  body: { flex: 1, gap: 2 },
  label: { fontSize: 16 },
  detail: { fontSize: 13, lineHeight: 18 },
});

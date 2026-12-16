/**
 * RD lane `launcher`: "Open to Launcher" preference switch for the You tab.
 * Persists `startScreen: 'chats' | 'launcher'` via `lib/launch.ts`.
 */
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { GlassCard } from '@/components/glass';
import { typography, useTheme } from '@/components/theme';
import { SectionLabel } from '@/components/you/kit';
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
        <SectionLabel>{title}</SectionLabel>
      ) : null}
      <GlassCard style={styles.group}>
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
            trackColor={{ false: theme.chipBorder, true: theme.accent }}
          />
        </Pressable>
      </GlassCard>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { marginBottom: 22 },
  group: { padding: 0, overflow: 'hidden' },
  row: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
  },
  body: { flex: 1, gap: 2 },
  label: { ...typography.rowTitle },
  detail: { ...typography.meta, lineHeight: 18 },
});

/**
 * RD lane `launcher`: B1 status pill summarizing needs-you + running counts from `usePulse()`.
 * Tap opens `/work` (the Work tab). Hidden when `unsupported` or before the first pulse;
 * dimmed "Offline · Work" when offline so stale counts are never shown as live.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { font, typography, useTheme } from '@/components/theme';
import type { Pulse } from '@/lib/pulse';

export type StatusPillProps = {
  pulse: Pulse | null;
  unsupported: boolean;
  online?: boolean;
  onPress: () => void;
  testID?: string;
};

export function StatusPill({
  pulse,
  unsupported,
  online = true,
  onPress,
  testID = 'launcher-status-pill',
}: StatusPillProps) {
  const theme = useTheme();
  if (unsupported) return null;
  if (!online) {
    return (
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel="Offline. Open Work"
        testID={testID}
        style={({ pressed }) => [
          styles.pill,
          styles.offlinePill,
          {
            borderColor: theme.chipBorder,
            backgroundColor: pressed ? theme.surfaceAlt : theme.surface,
          },
        ]}
      >
        <View style={styles.segment}>
          <View style={[styles.dot, { backgroundColor: theme.badge }]} />
          <Text style={[styles.text, { color: theme.textDim }]} testID="launcher-pill-offline">
            Offline · Work
          </Text>
        </View>
        <Text style={[styles.chev, { color: theme.textDim }]} accessibilityElementsHidden importantForAccessibility="no">
          ›
        </Text>
      </Pressable>
    );
  }
  if (!pulse) return null;

  const needsYou = pulse.counts.approvals + pulse.counts.blocked;
  const running = pulse.counts.running;
  const active = needsYou > 0 || running > 0;

  const a11yLabel = active
    ? `${needsYou} needs you, ${running} running. Open Work`
    : 'All quiet. Open Work';

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={a11yLabel}
      testID={testID}
      style={({ pressed }) => [
        styles.pill,
        {
          borderColor: theme.chipBorder,
          backgroundColor: pressed ? theme.surfaceAlt : theme.surface,
        },
      ]}
    >
      {active ? (
        <>
          <View style={styles.segment}>
            <View
              style={[
                styles.dot,
                { backgroundColor: needsYou > 0 ? theme.badge : theme.border },
              ]}
            />
            <Text style={[styles.text, { color: theme.text }]}>
              <Text style={styles.count} testID="launcher-pill-needs-count">
                {needsYou}
              </Text>
              {' needs you'}
            </Text>
          </View>
          <Text style={[styles.sep, { color: theme.textDim }]} accessibilityElementsHidden importantForAccessibility="no">
            ·
          </Text>
          <View style={styles.segment}>
            <View
              style={[
                styles.dot,
                { backgroundColor: running > 0 ? theme.accent : theme.border },
              ]}
            />
            <Text style={[styles.text, { color: theme.text }]}>
              <Text style={styles.count} testID="launcher-pill-running-count">
                {running}
              </Text>
              {' running'}
            </Text>
          </View>
        </>
      ) : (
        <View style={styles.segment}>
          <View style={[styles.dot, { backgroundColor: theme.accent }]} />
          <Text style={[styles.text, { color: theme.textDim }]} testID="launcher-pill-quiet">
            All quiet · Work
          </Text>
        </View>
      )}
      <Text style={[styles.chev, { color: theme.textDim }]} accessibilityElementsHidden importantForAccessibility="no">
        ›
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pill: {
    alignSelf: 'flex-start',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    borderRadius: 22,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  offlinePill: {
    opacity: 0.7,
  },
  segment: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  text: {
    ...typography.meta,
  },
  count: {
    ...font('700'),
  },
  sep: {
    ...typography.meta,
  },
  chev: {
    fontSize: 16,
    ...font('400'),
    marginLeft: 2,
  },
});

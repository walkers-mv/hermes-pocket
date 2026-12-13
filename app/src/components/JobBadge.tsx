import { StyleSheet, Text, View } from 'react-native';
import type { JobBadge } from '@/lib/jobs';
import { useTheme } from './theme';

/** A small status pill: OK / Error / Paused / … */
export function Badge({ badge }: { badge: JobBadge }) {
  const theme = useTheme();
  const bg = badge.tone === 'error' ? theme.danger : badge.tone === 'ok' ? theme.surfaceAlt : theme.surface;
  const fg = badge.tone === 'error' ? theme.bg : badge.tone === 'ok' ? theme.text : theme.textDim;
  return (
    <View style={[styles.pill, { backgroundColor: bg, borderColor: theme.border }]} accessibilityLabel={`Status: ${badge.label}`}>
      <Text style={[styles.text, { color: fg }]}>{badge.label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: { borderRadius: 10, paddingHorizontal: 8, paddingVertical: 2, borderWidth: StyleSheet.hairlineWidth },
  text: { fontSize: 12, fontWeight: '600' },
});

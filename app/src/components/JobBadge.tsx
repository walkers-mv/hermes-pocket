import { StyleSheet, Text, View } from 'react-native';
import type { JobBadge } from '@/lib/jobs';
import { font, useTheme } from './theme';

/** A small status pill: OK / Error / Paused / … */
export function Badge({ badge }: { badge: JobBadge }) {
  const theme = useTheme();
  // Error reads as danger text on a glass pill with a danger edge (a light-red fill can't carry white text in dark).
  const bg = badge.tone === 'ok' ? theme.successBg : theme.surface;
  const fg = badge.tone === 'error' ? theme.danger : badge.tone === 'ok' ? theme.successText : theme.textDim;
  const edge = badge.tone === 'error' ? theme.danger : badge.tone === 'ok' ? theme.successBg : theme.chipBorder;
  return (
    <View style={[styles.pill, { backgroundColor: bg, borderColor: edge }]} accessibilityLabel={`Status: ${badge.label}`}>
      <Text style={[styles.text, { color: fg }]}>{badge.label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: { borderRadius: 12, paddingHorizontal: 10, paddingVertical: 3, borderWidth: 1 },
  text: { fontSize: 12, ...font('600') },
});

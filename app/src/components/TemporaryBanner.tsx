import { StyleSheet, Text, View } from 'react-native';
import { expiryText, TEMP_COPY } from '@/lib/temporary';
import { fonts, useTheme } from './theme';

/** Persistent banner at the top of a temporary chat (W3-A). Not dismissible. */
export function TemporaryBanner({ expiresAt }: { expiresAt: number | null }) {
  const theme = useTheme();
  const left = expiryText(expiresAt);
  return (
    <View
      style={[styles.banner, { backgroundColor: theme.surfaceAlt, borderColor: theme.border }]}
      accessibilityRole="summary"
      testID="temporary-banner"
    >
      <Text style={[styles.title, { color: theme.text }]}>
        {TEMP_COPY.option}
        {left ? <Text style={[styles.left, { color: theme.textDim }]}>{`  ·  ${left}`}</Text> : null}
      </Text>
      <Text style={[styles.detail, { color: theme.textDim }]}>{TEMP_COPY.banner}</Text>
    </View>
  );
}

/** The small "Temporary" pill on a chat-list row. */
export function TemporaryBadge() {
  const theme = useTheme();
  return (
    <View style={[styles.badge, { borderColor: theme.textDim }]} testID="temporary-badge">
      <Text style={[styles.badgeText, { color: theme.textDim }]}>{TEMP_COPY.badge}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: { paddingHorizontal: 16, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 13, fontFamily: fonts.semibold },
  left: { fontFamily: fonts.regular },
  detail: { fontSize: 12, lineHeight: 17, marginTop: 2, fontFamily: fonts.regular },
  badge: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 6, paddingHorizontal: 5, paddingVertical: 1 },
  badgeText: { fontSize: 11, fontFamily: fonts.semibold },
});

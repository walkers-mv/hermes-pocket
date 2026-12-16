import { Pressable, StyleSheet, Text } from 'react-native';
import { useApp } from '@/lib/AppContext';
import { CONN_COPY } from '@/lib/connectivity';
import { fonts, useTheme } from './theme';

export function ConnectionBanner() {
  const { conn, recheck } = useApp();
  const theme = useTheme();
  const copy = CONN_COPY[conn];
  if (!copy) return null;
  return (
    <Pressable
      onPress={recheck}
      accessibilityRole="alert"
      accessibilityHint="Tap to check the connection again"
      style={[styles.banner, { backgroundColor: theme.warnBg }]}
    >
      <Text style={[styles.title, { color: theme.warnText }]}>{copy.title}</Text>
      <Text style={[styles.detail, { color: theme.warnText }]}>{copy.detail}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  banner: { paddingHorizontal: 16, paddingVertical: 10 },
  title: { fontSize: 14, fontFamily: fonts.semibold },
  detail: { fontSize: 13, marginTop: 2, fontFamily: fonts.regular },
});

import { router, type Href } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '../theme';

/** A plain list row that opens a route (tab stubs, the You tab). 52dp tall. */
export type LinkRow = { key: string; label: string; detail?: string | null; href: Href; testID?: string };

export function LinkRows({ title, rows }: { title?: string; rows: LinkRow[] }) {
  const theme = useTheme();
  return (
    <View style={styles.section}>
      {title ? (
        <Text style={[styles.head, { color: theme.textDim }]} accessibilityRole="header">
          {title}
        </Text>
      ) : null}
      <View style={[styles.group, { backgroundColor: theme.surface }]}>
        {rows.map((r, i) => (
          <Pressable
            key={r.key}
            onPress={() => router.push(r.href)}
            accessibilityRole="button"
            accessibilityLabel={r.detail ? `${r.label}, ${r.detail}` : r.label}
            testID={r.testID ?? `row-${r.key}`}
            style={({ pressed }) => [
              styles.row,
              i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.border },
              pressed && { backgroundColor: theme.surfaceAlt },
            ]}
          >
            <View style={styles.rowBody}>
              <Text style={[styles.label, { color: theme.text }]} numberOfLines={1}>
                {r.label}
              </Text>
              {r.detail ? (
                <Text style={[styles.detail, { color: theme.textDim }]} numberOfLines={2}>
                  {r.detail}
                </Text>
              ) : null}
            </View>
            <Text style={[styles.chev, { color: theme.textDim }]} accessibilityElementsHidden importantForAccessibility="no">
              ›
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { paddingHorizontal: 16, paddingTop: 16 },
  head: { fontSize: 11, fontWeight: '600', letterSpacing: 0.66, textTransform: 'uppercase', marginBottom: 6 },
  group: { borderRadius: 12, overflow: 'hidden' },
  row: { minHeight: 52, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 10, gap: 8 },
  rowBody: { flex: 1, gap: 2 },
  label: { fontSize: 16 },
  detail: { fontSize: 13 },
  chev: { fontSize: 20 },
});

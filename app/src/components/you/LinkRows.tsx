import { router, type Href } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { GlassCard } from '@/components/glass';
import { font, typography, useTheme } from '../theme';
import { SectionLabel } from './kit';

/** A plain list row that opens a route (tab stubs, the You tab). 52dp tall. */
export type LinkRow = { key: string; label: string; detail?: string | null; href: Href; testID?: string };

export function LinkRows({ title, rows }: { title?: string; rows: LinkRow[] }) {
  const theme = useTheme();
  return (
    <View style={styles.section}>
      {title ? (
        <SectionLabel>{title}</SectionLabel>
      ) : null}
      <GlassCard style={styles.group}>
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
            <Text style={[styles.chev, { color: theme.link }]} accessibilityElementsHidden importantForAccessibility="no">
              ›
            </Text>
          </Pressable>
        ))}
      </GlassCard>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { paddingHorizontal: 16, paddingTop: 16 },
  group: { padding: 0, overflow: 'hidden' },
  row: { minHeight: 52, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12, gap: 8 },
  rowBody: { flex: 1, gap: 3 },
  label: { ...typography.rowTitle },
  detail: { ...typography.meta },
  chev: { fontSize: 20, ...font('400') },
});

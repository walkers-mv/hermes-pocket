/**
 * RD Library tab (C2, wireframe C2-Knowledge) parts: the search field, the agenda
 * strip, the "recently touched" 2-column grid (artifact image thumbnail or B9 text
 * preview; note text preview + root/path; skill description) and entry rows for
 * search results and type lists. Colours from useTheme only.
 */
import { router } from 'expo-router';
import { Image, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useTheme } from '../theme';
import { hrefFor, TYPE_LABEL, type LibEntry } from '@/lib/search';
import { relativeTime } from '@/lib/time';

export function SearchField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const theme = useTheme();
  return (
    <View style={[styles.search, { backgroundColor: theme.surface }]}>
      <Text style={[styles.searchIcon, { color: theme.textDim }]} accessibilityElementsHidden importantForAccessibility="no">
        ⌕
      </Text>
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder="Search artifacts, notes, skills"
        placeholderTextColor={theme.textDim}
        accessibilityLabel="Search artifacts, notes, skills"
        testID="library-search"
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
        clearButtonMode="while-editing"
        style={[styles.searchInput, { color: theme.text }]}
      />
      {value ? (
        <Pressable onPress={() => onChange('')} accessibilityRole="button" accessibilityLabel="Clear search" testID="library-search-clear" hitSlop={10} style={styles.clear}>
          <Text style={{ color: theme.textDim, fontSize: 16 }}>✕</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** "Agenda · 2 due today / From tasks in your notes ›" → /wiki/agenda. */
export function AgendaStrip({ due }: { due: number | null }) {
  const theme = useTheme();
  const head = due === null ? 'Agenda' : due === 0 ? 'Agenda · nothing due today' : `Agenda · ${due} due today`;
  return (
    <Pressable
      onPress={() => router.push('/wiki/agenda')}
      accessibilityRole="button"
      accessibilityLabel={`${head}. From tasks in your notes`}
      testID="library-agenda"
      style={({ pressed }) => [styles.agenda, { backgroundColor: theme.tabActiveBg, opacity: pressed ? 0.85 : 1 }]}
    >
      <View style={styles.flex}>
        <Text style={[styles.agendaHead, { color: theme.tabActive }]} testID="library-agenda-text">
          {head}
        </Text>
        <Text style={[styles.agendaSub, { color: theme.tabActive }]}>From tasks in your notes</Text>
      </View>
      <Text style={{ color: theme.tabActive, fontSize: 18 }} accessibilityElementsHidden importantForAccessibility="no">
        ›
      </Text>
    </Pressable>
  );
}

const open = (e: LibEntry) => router.push(hrefFor(e));

function metaLine(e: LibEntry): string {
  const age = relativeTime(e.updatedAt);
  switch (e.type) {
    case 'artifact':
      return [age, e.sessionId ? 'from a chat' : e.kind].filter(Boolean).join(' · ');
    case 'note': {
      const where = e.path ? `${e.root ? `${e.root}/` : ''}${e.path.replace(/\/?[^/]*$/, '')}` : e.root;
      return [where ? `${where.replace(/\/+$/, '')}/` : null, age ? `edited ${age}` : null].filter(Boolean).join(' · ');
    }
    case 'skill':
      return e.snippet || (age ? `updated ${age}` : 'Skill');
    case 'agent':
    default:
      return age ? `updated ${age}` : 'Agent doc';
  }
}

function TileTop({ e }: { e: LibEntry }) {
  const theme = useTheme();
  if (e.type === 'artifact' && e.thumbUrl) {
    return <Image source={{ uri: e.thumbUrl }} style={[styles.thumb, { backgroundColor: theme.surfaceAlt }]} resizeMode="cover" testID={`tile-thumb-${e.id}`} accessibilityIgnoresInvertColors />;
  }
  if (e.type === 'skill') {
    return (
      <View style={[styles.thumb, styles.center, { backgroundColor: theme.surface }]}>
        <Text style={[styles.mono, { color: theme.textDim }]}>SKILL.md</Text>
      </View>
    );
  }
  const text = e.type === 'artifact' ? e.previewText : e.snippet;
  if (text) {
    return (
      <View style={[styles.thumb, styles.previewBox, { backgroundColor: theme.surface }]} testID={`tile-preview-${e.id}`}>
        <Text style={[styles.previewText, { color: theme.textDim }]} numberOfLines={5}>
          {text}
        </Text>
      </View>
    );
  }
  return (
    <View style={[styles.thumb, styles.center, { backgroundColor: theme.surfaceAlt }]}>
      <Text style={[styles.kindBig, { color: theme.textDim }]}>{e.kind ?? TYPE_LABEL[e.type]}</Text>
    </View>
  );
}

export function RecentGrid({ items }: { items: LibEntry[] }) {
  const theme = useTheme();
  return (
    <View style={styles.grid} testID="library-recent">
      {items.map((e) => (
        <Pressable
          key={`${e.type}:${e.id}`}
          onPress={() => open(e)}
          accessibilityRole="button"
          accessibilityLabel={`${TYPE_LABEL[e.type]}: ${e.title}`}
          testID={`tile-${e.type}-${e.id}`}
          style={({ pressed }) => [styles.tile, { borderColor: theme.chipBorder, opacity: pressed ? 0.85 : 1 }]}
        >
          <TileTop e={e} />
          <View style={styles.tileBody}>
            <Text style={[styles.kind, { color: theme.textDim }]}>{TYPE_LABEL[e.type]}</Text>
            <Text style={[styles.tileTitle, { color: theme.text }]} numberOfLines={2}>
              {e.title}
            </Text>
            <Text style={[styles.meta, { color: theme.textDim }]} numberOfLines={1}>
              {metaLine(e)}
            </Text>
          </View>
        </Pressable>
      ))}
    </View>
  );
}

export function EntryRows({ items, testID }: { items: LibEntry[]; testID: string }) {
  const theme = useTheme();
  return (
    <View testID={testID}>
      {items.map((e) => (
        <Pressable
          key={`${e.type}:${e.id}`}
          onPress={() => open(e)}
          accessibilityRole="button"
          accessibilityLabel={`${TYPE_LABEL[e.type]}: ${e.title}`}
          testID={`entry-${e.type}-${e.id}`}
          style={({ pressed }) => [styles.row, { borderBottomColor: theme.border }, pressed && { backgroundColor: theme.surface }]}
        >
          <Text style={[styles.kind, { color: theme.textDim }]}>{TYPE_LABEL[e.type]}</Text>
          <Text style={[styles.rowTitle, { color: theme.text }]} numberOfLines={1}>
            {e.title}
          </Text>
          {e.snippet ? (
            <Text style={[styles.meta, { color: theme.textDim }]} numberOfLines={2}>
              {e.snippet}
            </Text>
          ) : null}
        </Pressable>
      ))}
    </View>
  );
}

/** A plain row that opens a route (type lists: roots, docs, "All …"). */
export function NavRow({ label, detail, onPress, testID }: { label: string; detail?: string | null; onPress: () => void; testID: string }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={detail ? `${label}, ${detail}` : label}
      testID={testID}
      style={({ pressed }) => [styles.navRow, { borderBottomColor: theme.border }, pressed && { backgroundColor: theme.surface }]}
    >
      <View style={styles.flex}>
        <Text style={[styles.rowTitle, { color: theme.text }]} numberOfLines={1}>
          {label}
        </Text>
        {detail ? (
          <Text style={[styles.meta, { color: theme.textDim }]} numberOfLines={2}>
            {detail}
          </Text>
        ) : null}
      </View>
      <Text style={{ color: theme.textDim, fontSize: 18 }} accessibilityElementsHidden importantForAccessibility="no">
        ›
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { alignItems: 'center', justifyContent: 'center' },
  search: { height: 44, borderRadius: 12, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, gap: 8 },
  searchIcon: { fontSize: 16 },
  searchInput: { flex: 1, fontSize: 14, paddingVertical: 0, height: 44 },
  clear: { minWidth: 32, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  agenda: { flexDirection: 'row', alignItems: 'center', gap: 10, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, minHeight: 56 },
  agendaHead: { fontSize: 13, fontWeight: '600' },
  agendaSub: { fontSize: 12 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 10 },
  tile: { width: '48.5%', borderWidth: 1.5, borderRadius: 14, overflow: 'hidden' },
  thumb: { height: 84, width: '100%' },
  previewBox: { padding: 10 },
  previewText: { fontSize: 10, lineHeight: 13 },
  mono: { fontFamily: 'monospace', fontSize: 12 },
  kindBig: { fontSize: 12, fontWeight: '600' },
  tileBody: { padding: 10, gap: 4 },
  kind: { fontSize: 10, fontWeight: '600', letterSpacing: 0.6, textTransform: 'uppercase' },
  tileTitle: { fontSize: 13, fontWeight: '600' },
  meta: { fontSize: 11 },
  row: { paddingVertical: 10, gap: 2, borderBottomWidth: StyleSheet.hairlineWidth, minHeight: 48 },
  rowTitle: { fontSize: 14, fontWeight: '500' },
  navRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 10, minHeight: 48, borderBottomWidth: StyleSheet.hairlineWidth },
});

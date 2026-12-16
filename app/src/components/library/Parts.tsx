/**
 * RD Library tab (C2, wireframe C2-Knowledge) parts: the search field, the agenda
 * strip, the "recently touched" 2-column grid (artifact image thumbnail or B9 text
 * preview; note text preview + root/path; skill description) and entry rows for
 * search results and type lists. Glass look (board G3): the agenda strip is the screen's
 * one glowing edge, grid tiles are glass cards. Colours from useTheme only.
 */
import { router } from 'expo-router';
import { Image, Pressable, StyleSheet, Text, TextInput, View, type ViewStyle } from 'react-native';
import Svg, { Circle, Path } from 'react-native-svg';
import { cardStyle, RimEdge } from '../glass';
import { font, fonts, radii, sizes, typography, useTheme, type Theme } from '../theme';
import { hrefFor, TYPE_LABEL, type LibEntry } from '@/lib/search';
import { relativeTime } from '@/lib/time';

/** The wireframe's 16dp magnifying glass (C2-Knowledge). */
function SearchIcon({ color }: { color: string }) {
  return (
    <Svg width={17} height={17} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" accessibilityElementsHidden importantForAccessibility="no">
      <Circle cx={11} cy={11} r={7} />
      <Path d="M20 20l-4-4" />
    </Svg>
  );
}

export function SearchField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const theme = useTheme();
  return (
    <View style={[styles.search, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <SearchIcon color={theme.textDim} />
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
        style={[styles.searchInput, { color: theme.text }]}
      />
      {value ? (
        <Pressable onPress={() => onChange('')} accessibilityRole="button" accessibilityLabel="Clear search" testID="library-search-clear" hitSlop={10} style={styles.clear}>
          <Text style={[styles.clearText, { color: theme.textDim }]}>✕</Text>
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
    <RimEdge radius={radii.card}>
      <Pressable
        onPress={() => router.push('/wiki/agenda')}
        accessibilityRole="button"
        accessibilityLabel={`${head}. From tasks in your notes`}
        testID="library-agenda"
        style={({ pressed }) => [styles.agenda, { opacity: pressed ? 0.85 : 1 }]}
      >
        <View style={[styles.agendaIcon, { backgroundColor: theme.surfaceAlt }]}>
          <View style={[styles.agendaDot, { backgroundColor: theme.accent, shadowColor: theme.accent }]} />
        </View>
        <View style={styles.agendaText}>
          <Text style={[styles.agendaHead, { color: theme.text }]} testID="library-agenda-text">
            {head}
          </Text>
          <Text style={[styles.agendaSub, { color: theme.textDim }]}>From tasks in your notes</Text>
        </View>
        <Text style={[styles.chev, { color: theme.link }]} accessibilityElementsHidden importantForAccessibility="no">
          ›
        </Text>
      </Pressable>
    </RimEdge>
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
      <View style={[styles.thumb, styles.center, { backgroundColor: theme.surfaceAlt }]}>
        <Text style={[styles.mono, { color: theme.textDim }]}>SKILL.md</Text>
      </View>
    );
  }
  const text = e.type === 'artifact' ? e.previewText : e.snippet;
  if (text) {
    return (
      <View style={[styles.thumb, styles.previewBox, { backgroundColor: theme.surfaceAlt }]} testID={`tile-preview-${e.id}`}>
        <Text style={[styles.previewText, { color: theme.textDim }]} numberOfLines={4}>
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

/**
 * Grid tiles: in dark a lighter see-through base (the card token reads near-black over the dark
 * canvas, so the orbs couldn't tint it); in light a hairline edge (the white cardEdge vanishes
 * on the pale canvas and Android has no lift shadow).
 */
function tileGlass(theme: Theme): ViewStyle {
  return theme.dark ? { backgroundColor: theme.surface, borderColor: theme.cardEdge } : { backgroundColor: theme.card, borderColor: theme.chipBorder };
}

export function RecentGrid({ items }: { items: LibEntry[] }) {
  const rows: LibEntry[][] = [];
  for (let i = 0; i < items.length; i += 2) rows.push(items.slice(i, i + 2));
  return (
    <View style={styles.grid} testID="library-recent">
      {rows.map((pair) => (
        <View key={`${pair[0].type}:${pair[0].id}`} style={styles.gridRow}>
          {pair.map((e) => (
            <Tile key={`${e.type}:${e.id}`} e={e} />
          ))}
          {pair.length === 1 ? <View style={styles.tileSpacer} /> : null}
        </View>
      ))}
    </View>
  );
}

function Tile({ e }: { e: LibEntry }) {
  const theme = useTheme();
  const meta = metaLine(e);
  return (
    <Pressable
      onPress={() => open(e)}
      accessibilityRole="button"
      accessibilityLabel={`${TYPE_LABEL[e.type]}: ${e.title}${meta ? `, ${meta}` : ''}`}
      testID={`tile-${e.type}-${e.id}`}
      style={({ pressed }) => [cardStyle(theme, radii.card), styles.tile, tileGlass(theme), { opacity: pressed ? 0.85 : 1 }]}
    >
      <TileTop e={e} />
      <View style={[styles.tileRule, { backgroundColor: theme.border }]} />
      <View style={styles.tileBody}>
        <Text style={[styles.kind, { color: theme.textDim }]}>{TYPE_LABEL[e.type]}</Text>
        <Text style={[styles.tileTitle, { color: theme.text }]} numberOfLines={2}>
          {e.title}
        </Text>
        <Text style={[styles.meta, { color: theme.textDim }]} numberOfLines={1}>
          {meta}
        </Text>
      </View>
    </Pressable>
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
          accessibilityLabel={`${TYPE_LABEL[e.type]}: ${e.title}${e.snippet ? `. ${e.snippet}` : ''}`}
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
export function NavRow({ label, detail, onPress, testID, thumbUrl }: { label: string; detail?: string | null; onPress: () => void; testID: string; thumbUrl?: string | null }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={detail ? `${label}, ${detail}` : label}
      testID={testID}
      style={({ pressed }) => [styles.navRow, { borderBottomColor: theme.border }, pressed && { backgroundColor: theme.surface }]}
    >
      {thumbUrl ? <Image source={{ uri: thumbUrl }} style={[styles.rowThumb, { backgroundColor: theme.surfaceAlt }]} testID={`${testID}-thumb`} accessibilityIgnoresInvertColors /> : null}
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
      <Text style={[styles.chev, { color: theme.textDim }]} accessibilityElementsHidden importantForAccessibility="no">
        ›
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { alignItems: 'center', justifyContent: 'center' },
  search: { height: sizes.input, borderRadius: radii.input, borderWidth: 1, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, gap: 10 },
  searchInput: { flex: 1, fontSize: 16, fontFamily: fonts.regular, paddingVertical: 0, height: sizes.input },
  clear: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  clearText: { fontSize: 16, ...font('400') },
  agenda: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 14, minHeight: 64 },
  agendaIcon: { width: 36, height: 36, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  agendaDot: { width: 8, height: 8, borderRadius: 4, shadowOpacity: 0.9, shadowRadius: 4, shadowOffset: { width: 0, height: 0 } },
  agendaText: { flex: 1, gap: 2 },
  agendaHead: { fontSize: 16, ...font('600') },
  agendaSub: { ...typography.meta },
  chev: { fontSize: 20, ...font('400') },
  grid: { gap: 12 },
  gridRow: { flexDirection: 'row', gap: 12 },
  tile: { flex: 1, minWidth: 0, overflow: 'hidden' },
  tileSpacer: { flex: 1 },
  thumb: { height: 104, width: '100%', overflow: 'hidden' },
  previewBox: { paddingHorizontal: 14, paddingVertical: 12 },
  previewText: { fontSize: 13, lineHeight: 18, fontFamily: fonts.regular },
  mono: { fontFamily: 'monospace', fontSize: 12 },
  kindBig: { fontSize: 12, ...font('600') },
  tileBody: { paddingHorizontal: 14, paddingTop: 12, paddingBottom: 14, gap: 4 },
  kind: { fontSize: 11, ...font('600'), letterSpacing: 1.1, textTransform: 'uppercase' },
  tileTitle: { fontSize: 16, lineHeight: 20, ...font('600') },
  tileRule: { height: StyleSheet.hairlineWidth },
  meta: { ...typography.meta },
  row: { paddingVertical: 13, gap: 3, borderBottomWidth: StyleSheet.hairlineWidth, minHeight: 52 },
  rowTitle: { fontSize: 16, ...font('500') },
  rowThumb: { width: 40, height: 40, borderRadius: 10 },
  navRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 13, minHeight: 52, borderBottomWidth: StyleSheet.hairlineWidth },
});

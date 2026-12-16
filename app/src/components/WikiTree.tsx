/**
 * W1-A4: the nested wiki tree as flat FlatList rows (lib/wikiTree.flatten).
 * Tap a title to open the page, the chevron to expand/collapse, long-press for
 * the page menu (only offered when the root is writable and the bridge is up).
 */
import { router } from 'expo-router';
import { useState, type ReactElement } from 'react';
import { FlatList, Pressable, StyleSheet, Text, TextInput, View, type ListRenderItem } from 'react-native';
import Svg, { Path, Rect } from 'react-native-svg';
import type { TreeRow } from '@/lib/wikiTree';
import { Sheet } from './Sheet';
import { font, radii, sizes, useTheme } from './theme';

export function WikiTree({
  rows,
  onOpen,
  onToggle,
  onMenu,
  header,
  empty,
}: {
  rows: TreeRow[];
  onOpen: (row: TreeRow) => void;
  onToggle: (row: TreeRow) => void;
  /** null: no menu (read-only root, or offline). */
  onMenu: ((row: TreeRow) => void) | null;
  header?: ReactElement | null;
  empty?: ReactElement | null;
}) {
  const theme = useTheme();
  const render: ListRenderItem<TreeRow> = ({ item }) => (
    <View style={[styles.row, { paddingLeft: 12 + item.depth * 20 }]} testID={`wiki-row-${item.id}`}>
      {item.hasChildren ? (
        <Pressable
          onPress={() => onToggle(item)}
          testID={`wiki-toggle-${item.id}`}
          accessibilityRole="button"
          accessibilityLabel={`${item.expanded ? 'Collapse' : 'Expand'} ${item.title}`}
          accessibilityState={{ expanded: item.expanded }}
          hitSlop={6}
          style={styles.chevron}
        >
          <Text style={{ color: theme.textDim, fontSize: 14, ...font('400') }}>{item.expanded ? '▾' : '▸'}</Text>
        </Pressable>
      ) : (
        <View style={styles.chevron} />
      )}
      <Pressable
        onPress={() => onOpen(item)}
        onLongPress={onMenu ? () => onMenu(item) : undefined}
        delayLongPress={350}
        accessibilityRole="button"
        accessibilityLabel={item.title}
        accessibilityHint={onMenu ? 'Long-press for rename, move and delete' : undefined}
        style={({ pressed }) => [styles.title, pressed && { backgroundColor: theme.surface }]}
      >
        <Text style={{ color: theme.textDim, fontSize: 15, width: 22, ...font('400') }}>{item.node.folder ? '▤' : '▢'}</Text>
        <Text style={[styles.name, { color: theme.text }]} numberOfLines={1}>
          {item.title}
        </Text>
      </Pressable>
    </View>
  );
  return (
    <FlatList
      data={rows}
      keyExtractor={(r) => r.id}
      renderItem={render}
      ListHeaderComponent={header ?? undefined}
      ListEmptyComponent={empty ?? undefined}
      contentContainerStyle={rows.length === 0 ? styles.grow : undefined}
      keyboardShouldPersistTaps="handled"
    />
  );
}

const styles = StyleSheet.create({
  grow: { flexGrow: 1 },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 50, paddingRight: 8 },
  chevron: { width: 32, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  title: { flex: 1, flexDirection: 'row', alignItems: 'center', minHeight: 46, paddingLeft: 6, paddingRight: 12, borderRadius: radii.input },
  name: { flex: 1, fontSize: 16, ...font('400') },
  input: { borderWidth: 1, borderRadius: radii.input, paddingHorizontal: 16, paddingVertical: 13, fontSize: 16, ...font('400') },
  submit: { marginTop: 14, height: sizes.composer, borderRadius: radii.composer, alignItems: 'center', justifyContent: 'center' },
});

/** A one-field title sheet for "New page" and "Rename". */
export function NameSheet({
  visible,
  title,
  initial,
  action,
  onSubmit,
  onClose,
}: {
  visible: boolean;
  title: string;
  initial: string;
  action: string;
  onSubmit: (name: string) => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const [name, setName] = useState(initial);
  const [shownFor, setShownFor] = useState<string | null>(null);
  // Reset the field each time the sheet opens for a new target (no effect needed).
  const key = visible ? `${title}:${initial}` : null;
  if (key !== shownFor) {
    setShownFor(key);
    setName(initial);
  }
  const ok = name.trim().length > 0;
  return (
    <Sheet visible={visible} title={title} onClose={onClose}>
      <TextInput
        value={name}
        onChangeText={setName}
        autoFocus
        placeholder="Page title"
        placeholderTextColor={theme.textDim}
        accessibilityLabel="Page title"
        returnKeyType="done"
        onSubmitEditing={() => ok && onSubmit(name.trim())}
        style={[styles.input, { color: theme.text, borderColor: theme.border, backgroundColor: theme.surface }]}
      />
      <Pressable
        onPress={() => ok && onSubmit(name.trim())}
        disabled={!ok}
        accessibilityRole="button"
        accessibilityState={{ disabled: !ok }}
        style={[styles.submit, { backgroundColor: ok ? theme.accent : theme.surfaceAlt }]}
      >
        <Text style={{ color: ok ? theme.accentText : theme.textDim, fontSize: 16, ...font('600') }}>{action}</Text>
      </Pressable>
    </Sheet>
  );
}

/** Notes notebook glyph. Same stroke style as LibraryIcon. */
export function NotesIcon({ color, size = 22 }: { color: string; size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <Rect x={5} y={3} width={14} height={18} rx={2} />
      <Path d="M9 3v18M12 8h4M12 11.5h4" />
    </Svg>
  );
}

/** The Library header's entry into Notes & wiki (W1-A8). */
export function WikiEntryButton() {
  const theme = useTheme();
  return (
    <Pressable onPress={() => router.push('/wiki')} hitSlop={10} accessibilityRole="button" accessibilityLabel="Notes" testID="library-wiki">
      <NotesIcon color={theme.text} />
    </Pressable>
  );
}

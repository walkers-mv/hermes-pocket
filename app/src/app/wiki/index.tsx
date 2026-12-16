/**
 * W1-A4 Notes & wiki: the page tree of one root, with a root switcher
 * (Revision 2: roots in place — notes, exercises, recipes, research — replaces
 * the Personal/Household switcher).
 *
 * Long-press a page: New page inside / Rename / Move / Delete (to the box's
 * trash). Read-only roots (research = ~/wiki) get no edit UI, only the note to
 * ask Hermes. Offline: the cached tree, read-only, "offline, last synced …".
 * Titles are content: never logged.
 */
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { MenuSheet, Sheet, type MenuItem } from '@/components/Sheet';
import { font, radii, sizes, useTheme } from '@/components/theme';
import { glassChip, glassChipText } from '@/components/work/FilterChips';
import { WikiSearchField, WikiSearchResults, useWikiSearch } from '@/components/WikiSearch';
import { AlarmsLateBanner, NotificationsOffBanner } from '@/components/WikiSync';
import { NameSheet, WikiTree } from '@/components/WikiTree';
import { useApp } from '@/lib/AppContext';
import { relativeTime } from '@/lib/time';
import {
  createPage,
  deletePage,
  errorText,
  getPage,
  getRoots,
  getTree,
  isReadOnly,
  isStale,
  isUnavailable,
  movePage,
  ROOT_ID_RE,
  savePage,
  wikiStatus,
  type WikiRoot,
  type WikiTree as Tree,
} from '@/lib/wiki';
import { wikiCache, type Synced } from '@/lib/wikiCache';
import { wikiSync } from '@/lib/wikiSync';
import { findNode, flatten, movableTargets, toggle, type TreeRow } from '@/lib/wikiTree';

type Naming = { kind: 'new'; parentId: string | null } | { kind: 'rename'; row: TreeRow };

export default function WikiTreeScreen() {
  const theme = useTheme();
  const { client, conn, reportError } = useApp();
  const params = useLocalSearchParams<{ root?: string }>();
  const online = conn === 'ok';
  const [roots, setRoots] = useState<WikiRoot[]>(() => wikiCache.roots()?.value ?? []);
  const [root, setRootState] = useState<string>(() => {
    const p = typeof params.root === 'string' && ROOT_ID_RE.test(params.root) ? params.root : null;
    return p ?? wikiCache.lastRoot() ?? wikiCache.roots()?.value[0]?.id ?? 'notes';
  });
  const [trees, setTrees] = useState<Record<string, Synced<Tree> | null>>(() => ({ [root]: wikiCache.tree(root) }));
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The fetch that last finished (loading is derived from it, no setState in the effect body). */
  const [settled, setSettled] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [menuFor, setMenuFor] = useState<TreeRow | null>(null);
  const [moving, setMoving] = useState<TreeRow | null>(null);
  const [naming, setNaming] = useState<Naming | null>(null);
  const [showConflicts, setShowConflicts] = useState(false);
  const [query, setQuery] = useState('');
  const search = useWikiSearch(client, online, query, useMemo(() => roots.map((r) => r.id), [roots]), reportError);

  const loadKey = `${root}:${attempt}`;
  const loading = online && !!client && settled !== loadKey;
  const synced = trees[root] ?? wikiCache.tree(root);
  const tree = synced?.value ?? null;
  const rootInfo = roots.find((r) => r.id === root) ?? null;
  const writable = online && !unavailable && (tree?.writable ?? false) && (rootInfo?.writable ?? true);

  const setRoot = (id: string) => {
    setRootState(id);
    setExpanded(new Set());
    setTrees((t) => (id in t ? t : { ...t, [id]: wikiCache.tree(id) }));
    wikiCache.setLastRoot(id);
  };

  useEffect(() => {
    if (!client || !online) return;
    let live = true;
    (async () => {
      try {
        const [status, rs] = await Promise.all([wikiStatus(client).catch(() => ({ available: true, reason: null })), getRoots(client)]);
        if (!live) return;
        if (!status.available || isUnavailable(rs)) {
          setUnavailable(status.reason ?? 'The wiki is turned off on the box.');
          return;
        }
        setUnavailable(null);
        setRoots(rs);
        wikiCache.setRoots(rs);
        const target = rs.some((r) => r.id === root) ? root : rs[0]?.id;
        if (!target) return;
        if (target !== root) {
          setRootState(target);
          return; // the effect re-runs for the new root
        }
        const t = await getTree(client, target);
        if (!live) return;
        if (isUnavailable(t)) {
          setUnavailable('The wiki is turned off on the box.');
          return;
        }
        wikiCache.setTree(t);
        setTrees((prev) => ({ ...prev, [target]: wikiCache.tree(target) ?? { value: t, syncedAt: Math.floor(Date.now() / 1000) } }));
        setError(null);
      } catch (e) {
        if (!live) return;
        reportError(e);
        setError(errorText(e));
      } finally {
        if (live) setSettled(`${root}:${attempt}`);
      }
    })();
    return () => {
      live = false;
    };
  }, [client, online, root, attempt, reportError]);

  const refresh = useCallback(() => setAttempt((a) => a + 1), []);
  const rows = useMemo(() => (tree ? flatten(tree.items, expanded) : []), [tree, expanded]);

  /** Shared handling for a write's outcome; true when it went through. */
  const outcome = (r: unknown): boolean => {
    if (isReadOnly(r)) {
      Alert.alert('Read-only', 'This folder can’t be changed from the phone. Ask Hermes to edit it.');
      return false;
    }
    if (isUnavailable(r)) {
      setUnavailable('The wiki is turned off on the box.');
      return false;
    }
    return true;
  };
  const fail = (what: string, e: unknown) => {
    reportError(e);
    Alert.alert(`Couldn’t ${what}`, errorText(e));
  };

  const submitName = async (name: string) => {
    const n = naming;
    setNaming(null);
    if (!client || !n) return;
    try {
      if (n.kind === 'new') {
        const r = await createPage(client, { title: name, parentId: n.parentId, root });
        if (!outcome(r) || isReadOnly(r) || isUnavailable(r)) return; // (narrowing)
        wikiCache.setPage(r);
        if (n.parentId) setExpanded((x) => new Set(x).add(n.parentId!));
        refresh();
        router.push({ pathname: '/wiki/[id]', params: { id: r.id, edit: '1' } });
      } else {
        // Rename = PUT the current body with a new title (re-read once if the box changed it meanwhile).
        for (let tryNo = 0; tryNo < 2; tryNo++) {
          const p = await getPage(client, n.row.id);
          if (!outcome(p) || isUnavailable(p)) return;
          const r = await savePage(client, p.id, p.body, p.etag, name);
          if (isStale(r)) continue;
          if (!outcome(r) || !('page' in r)) return;
          wikiCache.setPage(r.page);
          refresh();
          return;
        }
        Alert.alert('Couldn’t rename', 'The page kept changing on the box. Try again.');
      }
    } catch (e) {
      fail(n.kind === 'new' ? 'create the page' : 'rename', e);
    }
  };

  const moveTo = async (parentId: string | null) => {
    const row = moving;
    setMoving(null);
    if (!client || !row) return;
    try {
      const r = await movePage(client, row.id, parentId === null ? { parentId: null, root } : { parentId });
      if (!outcome(r)) return;
      if (parentId) setExpanded((x) => new Set(x).add(parentId));
      refresh();
    } catch (e) {
      if (e && typeof e === 'object' && (e as { serverCode?: unknown }).serverCode === 'move_cycle') {
        Alert.alert('Can’t move there', 'A page can’t go inside itself.');
        return;
      }
      fail('move', e);
    }
  };

  const confirmDelete = (row: TreeRow) => {
    Alert.alert(`Delete “${row.title}”?`, 'Moves to trash on the box, with any pages inside it.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          if (!client) return;
          try {
            const r = await deletePage(client, row.id);
            if (!outcome(r)) return;
            wikiCache.forgetPage(row.id);
            wikiSync.afterSave(); // its todos are gone: cancel their alarms
            refresh();
          } catch (e) {
            fail('delete', e);
          }
        },
      },
    ]);
  };

  const menuItems = (row: TreeRow): MenuItem[] => {
    const items: MenuItem[] = [{ label: 'New page inside', onPress: () => setNaming({ kind: 'new', parentId: row.id }) }];
    if (!row.node.folder) {
      items.push(
        { label: 'Rename', onPress: () => setNaming({ kind: 'rename', row }) },
        { label: 'Move', onPress: () => setMoving(row) },
        { label: 'Delete', destructive: true, onPress: () => confirmDelete(row) },
      );
    }
    return items;
  };

  const header = (
    <View>
      {!online && synced ? (
        <Text style={[styles.notice, { color: theme.textDim }]} testID="wiki-offline">
          Offline, last synced {relativeTime(synced.syncedAt) || 'just now'}. Read-only until you’re connected.
        </Text>
      ) : null}
      {error ? (
        <Text style={[styles.notice, { backgroundColor: theme.warnBg, color: theme.warnText }]}>
          Couldn’t refresh ({error}).{' '}
          <Text style={{ color: theme.link }} onPress={refresh} accessibilityRole="button">
            Retry
          </Text>
        </Text>
      ) : null}
      {tree && !tree.writable ? (
        <Text style={[styles.notice, { color: theme.textDim }]} testID="wiki-readonly">
          Read-only on the phone. Open a page and use “Ask Hermes to edit”.
        </Text>
      ) : null}
      {rootInfo?.dirty ? (
        <Text style={[styles.notice, { color: theme.textDim }]}>
          {rootInfo.dirty} uncommitted change{rootInfo.dirty === 1 ? '' : 's'} in this folder’s git repo on the box.
        </Text>
      ) : null}
      {tree && tree.conflicts.length > 0 ? (
        <Pressable onPress={() => setShowConflicts(true)} accessibilityRole="button" testID="wiki-conflicts">
          <Text style={[styles.notice, { backgroundColor: theme.warnBg, color: theme.warnText }]}>
            {tree.conflicts.length} sync conflict file{tree.conflicts.length === 1 ? '' : 's'} on the box. Tap to see.
          </Text>
        </Pressable>
      ) : null}
    </View>
  );

  const empty = loading ? (
    <ActivityIndicator style={styles.center} color={theme.textDim} accessibilityLabel="Loading pages" />
  ) : (
    <View style={styles.center}>
      <Text style={[styles.emptyBody, { color: theme.textDim }]} testID="wiki-empty">
        {!tree && !online
          ? 'The wiki loads once you’re connected, and is saved here for offline reading.'
          : writable
            ? 'No pages yet. Tap “+ New” to write one.'
            : 'No pages here yet.'}
      </Text>
    </View>
  );

  return (
    <View style={styles.flex}>
      <Stack.Screen
        options={{
          title: 'Notes',
          headerRight: () => (
            <View style={styles.headerRow}>
              <Pressable onPress={() => router.push('/wiki/agenda')} hitSlop={10} accessibilityRole="button" accessibilityLabel="Agenda" testID="wiki-agenda">
                <Text style={{ color: theme.link, fontSize: 16, ...font('600') }}>Agenda</Text>
              </Pressable>
              {writable ? (
                <Pressable
                  onPress={() => setNaming({ kind: 'new', parentId: null })}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel="New page"
                  testID="wiki-new"
                >
                  <Text style={{ color: theme.link, fontSize: 16, ...font('600') }}>+ New</Text>
                </Pressable>
              ) : null}
            </View>
          ),
        }}
      />
      <ConnectionBanner />
      <AlarmsLateBanner />
      <NotificationsOffBanner />
      <WikiSearchField value={query} onChange={setQuery} />
      {search.active ? (
        <WikiSearchResults result={search.result} roots={roots} />
      ) : roots.length > 1 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.roots} contentContainerStyle={styles.rootsInner}>
          {roots.map((r) => (
            <Pressable
              key={r.id}
              onPress={() => setRoot(r.id)}
              testID={`wiki-root-${r.id}`}
              accessibilityRole="tab"
              accessibilityState={{ selected: r.id === root }}
              accessibilityLabel={`${r.title}${r.scope === 'household' ? ', shared with the household' : ''}${r.writable ? '' : ', read-only'}`}
              hitSlop={{ top: 4, bottom: 4 }}
              style={[styles.chip, glassChip(theme, r.id === root)]}
            >
              <Text style={[styles.chipText, glassChipText(theme, r.id === root)]}>
                {r.title}
                {r.scope === 'household' ? ' · shared' : ''}
                {r.writable ? '' : ' · read-only'}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}
      {search.active ? null : unavailable ? (
        <View style={styles.center}>
          <Text style={[styles.emptyBody, { color: theme.textDim }]} testID="wiki-unavailable">
            Notes aren’t available on this bridge. {unavailable}
          </Text>
        </View>
      ) : (
        <WikiTree
          rows={rows}
          header={header}
          empty={empty}
          onOpen={(r) => router.push({ pathname: '/wiki/[id]', params: { id: r.id } })}
          onToggle={(r) => setExpanded((x) => toggle(x, r.id))}
          onMenu={writable ? (r) => setMenuFor(r) : null}
        />
      )}
      <MenuSheet visible={menuFor !== null} title={menuFor?.title ?? ''} items={menuFor ? menuItems(menuFor) : []} onClose={() => setMenuFor(null)} />
      <NameSheet
        visible={naming !== null}
        title={naming?.kind === 'rename' ? 'Rename page' : naming?.parentId ? `New page in “${(tree && findNode(tree.items, naming.parentId)?.title) ?? ''}”` : 'New page'}
        initial={naming?.kind === 'rename' ? naming.row.title : ''}
        action={naming?.kind === 'rename' ? 'Rename' : 'Create'}
        onSubmit={(n) => void submitName(n)}
        onClose={() => setNaming(null)}
      />
      <Sheet visible={moving !== null} title={moving ? `Move “${moving.title}” to…` : ''} onClose={() => setMoving(null)}>
        <ScrollView>
          {moving && tree
            ? movableTargets(tree.items, moving.id).map((t) => (
                <Pressable
                  key={t.id ?? '__top'}
                  onPress={() => void moveTo(t.id)}
                  testID={`wiki-move-${t.id ?? 'top'}`}
                  accessibilityRole="button"
                  style={[styles.target, { paddingLeft: 4 + t.depth * 18, borderTopColor: theme.border }]}
                >
                  <Text style={{ color: theme.text, fontSize: 16, ...font('400') }}>{t.title}</Text>
                </Pressable>
              ))
            : null}
        </ScrollView>
      </Sheet>
      <Sheet visible={showConflicts} title="Sync conflicts" onClose={() => setShowConflicts(false)}>
        <Text style={[styles.emptyBody, { color: theme.textDim, textAlign: 'left' }]}>
          Syncthing left these copies on the box. They aren’t shown as pages; sort them out on the box.
        </Text>
        {(tree?.conflicts ?? []).map((p) => (
          <Text key={p} style={{ color: theme.text, fontFamily: 'monospace', fontSize: 13, marginTop: 6 }}>
            {p}
          </Text>
        ))}
      </Sheet>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 18 },
  roots: { flexGrow: 0 },
  // Room above/below for the 4dp hitSlop (a ScrollView clips touches outside it).
  rootsInner: { paddingHorizontal: 20, paddingTop: 8, paddingBottom: 10, gap: 8 },
  chip: { borderWidth: 1, borderRadius: radii.chip, paddingHorizontal: 16, height: sizes.chip, justifyContent: 'center' },
  chipText: { fontSize: 15 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  emptyBody: { fontSize: 14, lineHeight: 20, textAlign: 'center', ...font('400') },
  notice: { fontSize: 13, lineHeight: 18, paddingHorizontal: 20, paddingVertical: 10, ...font('400') },
  target: { paddingVertical: 14, borderTopWidth: StyleSheet.hairlineWidth },
});

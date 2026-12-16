/**
 * W3b-A Library: tabs Pages / Files / Images / Pinned, newest first, with
 * thumbnails and pin/unpin. Rows open the artifact viewer (artifact/[id]) or,
 * for an upload, the system viewer on its signed link.
 *
 * Data: GET /library?tab=… (lib/library.ts), cursor-paged, each tab cached in
 * SQLite (metadata only) so the screen opens instantly and works offline.
 *
 * An older bridge without /library (404/405): Pages falls back to the 1.7.0
 * client-side scan of recent chats (lib/artifacts.ts); the other tabs say the
 * bridge needs an update, and pinning is off.
 */
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, FlatList, Image, Linking, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { font, radii, sizes, type Theme, typography, useTheme } from '@/components/theme';
import { glassChip, glassChipText } from '@/components/work/FilterChips';
import { routeMissing } from '@/lib/agent';
import { useApp } from '@/lib/AppContext';
import { formatBytes, loadLibrary } from '@/lib/artifacts';
import { uploadUrl } from '@/lib/attachments';
import { cache } from '@/lib/cache';
import {
  appendPage,
  applyPin,
  fetchLibraryPage,
  isImage,
  isLibraryTab,
  kindText,
  legacyItems,
  LIBRARY_TABS,
  openPlan,
  setPinned,
  TAB_LABELS,
  type LibraryItem,
  type LibraryTab,
} from '@/lib/library';
import { relativeTime } from '@/lib/time';

type TabState = { items: LibraryItem[]; cursor: string | null; error: string | null; loaded: boolean };
const EMPTY: TabState = { items: [], cursor: null, error: null, loaded: false };

const EMPTY_TEXT: Record<LibraryTab, string> = {
  pages: 'No pages yet. Ask Hermes to “make a page” for a report or dashboard.',
  files: 'No files yet. Files you attach to a message show up here.',
  images: 'No images yet. Photos you attach, and images Hermes makes, show up here.',
  pinned: 'Nothing pinned. Tap the star on any item to keep it here.',
};

export default function LibraryScreen() {
  const theme = useTheme();
  const { client, conn, reportError } = useApp();
  const params = useLocalSearchParams<{ tab?: string }>();
  const [tab, setTab] = useState<LibraryTab>(isLibraryTab(params.tab) ? params.tab : 'pages');
  const [tabs, setTabs] = useState<Partial<Record<LibraryTab, TabState>>>(() => {
    const out: Partial<Record<LibraryTab, TabState>> = {};
    for (const t of LIBRARY_TABS) {
      const items = cache.libraryTab(t);
      if (items) out[t] = { ...EMPTY, items };
    }
    return out;
  });
  /** null = unknown yet; true = bridge has no /library. */
  const [legacy, setLegacy] = useState<boolean | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** The last first-page load that finished; loading is derived from it (no setState in the effect body). */
  const [settled, setSettled] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [pulling, setPulling] = useState(false);
  const online = conn === 'ok';
  const legacyMode = legacy === true;
  const loadKey = `${tab}:${attempt}:${legacyMode}`;
  const loading = online && !!client && settled !== loadKey;
  const busy = loading || more;
  const tabsRef = useRef(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  const put = useCallback((t: LibraryTab, s: Partial<TabState>) => {
    setTabs((prev) => ({ ...prev, [t]: { ...(prev[t] ?? EMPTY), ...s } }));
  }, []);

  // First page of the current tab: on open, on tab switch, on refresh, on reconnect.
  useEffect(() => {
    if (!online || !client) return;
    let live = true;
    const key = `${tab}:${attempt}:${legacyMode}`;
    const run = async () => {
      if (legacyMode) {
        if (tab !== 'pages') return;
        const lib = await loadLibrary(client, { previous: cache.artifactLibrary(), force: attempt > 0 });
        cache.setArtifactLibrary(lib);
        if (live) put(tab, { items: legacyItems(lib.artifacts), cursor: null, error: null, loaded: true });
        return;
      }
      try {
        const page = await fetchLibraryPage(client, tab);
        if (!live) return;
        setLegacy(false);
        cache.setLibraryTab(tab, page.items);
        put(tab, { items: page.items, cursor: page.nextCursor, error: null, loaded: true });
      } catch (e) {
        if (routeMissing(e)) {
          if (live) setLegacy(true); // re-runs this effect in legacy mode
          return;
        }
        throw e;
      }
    };
    run()
      .catch((e: unknown) => {
        reportError(e);
        if (live) put(tab, { error: e instanceof Error ? e.message : 'Couldn’t load', loaded: true });
      })
      .finally(() => {
        if (!live) return;
        setSettled(key);
        setPulling(false);
      });
    return () => {
      live = false;
    };
  }, [online, client, tab, attempt, legacyMode, put, reportError]);

  const loadMore = async () => {
    const s = tabsRef.current[tab];
    if (!client || !online || busy || legacy || !s?.cursor) return;
    setMore(true);
    try {
      const page = await fetchLibraryPage(client, tab, s.cursor);
      put(tab, { items: appendPage(s.items, page.items), cursor: page.nextCursor });
    } catch (e) {
      reportError(e);
      put(tab, { error: e instanceof Error ? e.message : 'Couldn’t load more' });
    } finally {
      setMore(false);
    }
  };

  const refresh = () => {
    setPulling(true);
    setAttempt((n) => n + 1);
  };

  const togglePin = async (item: LibraryItem) => {
    if (!client || legacy) return;
    const next = !item.pinned;
    const before = tabsRef.current;
    const flip = (on: boolean) =>
      setTabs((prev) => {
        const lists = applyPin(Object.fromEntries(LIBRARY_TABS.filter((t) => prev[t]).map((t) => [t, prev[t]!.items])), item, on);
        const out = { ...prev };
        for (const t of LIBRARY_TABS) if (lists[t]) out[t] = { ...(prev[t] ?? EMPTY), items: lists[t]! };
        return out;
      });
    flip(next);
    try {
      await setPinned(client, item, next);
    } catch (e) {
      reportError(e);
      setTabs(before);
      Alert.alert(next ? 'Couldn’t pin' : 'Couldn’t unpin', e instanceof Error ? e.message : 'Try again when connected.');
    }
  };

  const open = async (item: LibraryItem) => {
    const plan = openPlan(item);
    if (plan.kind === 'artifact') {
      router.push({ pathname: '/artifact/[id]', params: { id: plan.id } });
      return;
    }
    try {
      const url = plan.kind === 'external' ? plan.url : client ? await uploadUrl(client, plan.id) : null;
      if (!url) throw new Error('Not connected');
      await Linking.openURL(url);
    } catch (e) {
      reportError(e);
      Alert.alert('Couldn’t open', e instanceof Error ? e.message : 'Try again when connected.');
    }
  };

  const state = tabs[tab] ?? EMPTY;
  const unsupportedTab = legacy === true && tab !== 'pages';
  const showSpinner = online && busy && !pulling && !state.loaded && state.items.length === 0;

  return (
    <SafeAreaView edges={['bottom']} style={styles.flex}>
      <ConnectionBanner />
      <View style={styles.tabs} accessibilityRole="tablist">
        {LIBRARY_TABS.map((t) => (
          <Pressable
            key={t}
            testID={`tab-${t}`}
            onPress={() => setTab(t)}
            accessibilityRole="tab"
            accessibilityState={{ selected: t === tab }}
            hitSlop={{ top: 4, bottom: 4 }}
            style={[styles.tab, glassChip(theme, t === tab)]}
          >
            <Text style={[styles.tabText, glassChipText(theme, t === tab)]}>{TAB_LABELS[t]}</Text>
          </Pressable>
        ))}
      </View>
      {unsupportedTab ? (
        <View style={styles.center}>
          <Text style={[styles.emptyBody, { color: theme.textDim }]} testID="library-unsupported">
            {TAB_LABELS[tab]} needs a newer bridge. Update and restart it on the box; Pages still works.
          </Text>
        </View>
      ) : showSpinner ? (
        <ActivityIndicator style={styles.center} color={theme.textDim} accessibilityLabel="Loading library" />
      ) : (
        <FlatList
          data={state.items}
          keyExtractor={(i) => `${i.kind}:${i.id}`}
          refreshControl={<RefreshControl refreshing={pulling} onRefresh={refresh} enabled={online} tintColor={theme.textDim} />}
          onEndReached={() => void loadMore()}
          onEndReachedThreshold={0.5}
          ListHeaderComponent={
            state.error ? (
              <Text style={[styles.notice, { backgroundColor: theme.warnBg, color: theme.warnText }]}>
                Couldn’t refresh ({state.error}). Pull down to retry.
              </Text>
            ) : !online && state.items.length > 0 ? (
              <Text style={[styles.notice, { color: theme.textDim }]}>Saved list. It refreshes when you’re connected.</Text>
            ) : legacy && tab === 'pages' ? (
              <Text style={[styles.notice, { color: theme.textDim }]}>Built from your recent chats (older bridge). Pinning needs a bridge update.</Text>
            ) : undefined
          }
          ListFooterComponent={busy && state.items.length > 0 && !pulling ? <ActivityIndicator style={styles.footer} color={theme.textDim} /> : undefined}
          ItemSeparatorComponent={() => <View style={[styles.sep, { backgroundColor: theme.border }]} />}
          ListEmptyComponent={
            <View style={styles.center}>
              <Text style={[styles.emptyBody, { color: theme.textDim }]} testID="library-empty">
                {online || state.loaded ? EMPTY_TEXT[tab] : 'The library loads once you’re connected, and is saved here for offline use.'}
              </Text>
            </View>
          }
          renderItem={({ item }) => (
            <Row item={item} theme={theme} onPress={() => void open(item)} onPin={legacy ? null : () => void togglePin(item)} />
          )}
          contentContainerStyle={state.items.length === 0 ? styles.grow : undefined}
        />
      )}
    </SafeAreaView>
  );
}

function Row({ item, theme, onPress, onPin }: { item: LibraryItem; theme: Theme; onPress: () => void; onPin: (() => void) | null }) {
  const when = item.createdAt !== null ? relativeTime(item.createdAt) : '';
  const meta = [kindText(item), formatBytes(item.size), when].filter(Boolean).join(' · ');
  return (
    <View style={styles.row} testID={`item-${item.kind}-${item.id}`}>
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={`${item.title}, ${meta}`}
        style={({ pressed }) => [styles.rowMain, pressed && { backgroundColor: theme.surface }]}
      >
        <Thumb item={item} theme={theme} />
        <View style={styles.flex}>
          <Text style={[styles.name, { color: theme.text }]} numberOfLines={1}>
            {item.title}
          </Text>
          <Text style={[styles.meta, { color: theme.textDim }]}>{meta}</Text>
        </View>
      </Pressable>
      {onPin && (
        <Pressable
          onPress={onPin}
          testID={`pin-${item.kind}-${item.id}`}
          accessibilityRole="button"
          accessibilityLabel={item.pinned ? `Unpin ${item.title}` : `Pin ${item.title}`}
          accessibilityState={{ selected: item.pinned }}
          style={styles.pin}
          hitSlop={6}
        >
          <Text style={{ fontSize: 20, color: item.pinned ? theme.link : theme.textDim, ...font('400') }}>{item.pinned ? '★' : '☆'}</Text>
        </Pressable>
      )}
    </View>
  );
}

function Thumb({ item, theme }: { item: LibraryItem; theme: Theme }) {
  const [broken, setBroken] = useState(false);
  if (item.thumbUrl && !broken) {
    return (
      <Image
        testID="library-thumb"
        source={{ uri: item.thumbUrl }}
        style={[styles.thumb, { backgroundColor: theme.surfaceAlt }]}
        onError={() => setBroken(true)}
        accessibilityIgnoresInvertColors
      />
    );
  }
  const glyph = item.kind === 'artifact' ? (isImage(item) ? '▦' : '◧') : isImage(item) ? '▦' : '▤';
  return (
    <View style={[styles.thumb, styles.glyph, { backgroundColor: theme.surfaceAlt }]}>
      <Text style={{ color: theme.textDim, fontSize: 18, ...font('400') }}>{glyph}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  grow: { flexGrow: 1 },
  tabs: { flexDirection: 'row', gap: 8, paddingHorizontal: 20, paddingTop: 12, paddingBottom: 10 },
  // Glass chips (glassChip): 38dp pills, hitSlop makes the touch target 46dp.
  tab: { flex: 1, height: sizes.chip, minHeight: sizes.chip, borderRadius: radii.chip, borderWidth: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8 },
  tabText: { fontSize: 14 },
  row: { flexDirection: 'row', alignItems: 'center' },
  rowMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 14, paddingLeft: 20, paddingVertical: 12, minHeight: 68 },
  thumb: { width: 44, height: 44, borderRadius: 12 },
  glyph: { alignItems: 'center', justifyContent: 'center' },
  name: { ...typography.rowTitle },
  meta: { ...typography.meta, marginTop: 2 },
  pin: { minWidth: 52, minHeight: 48, marginRight: 4, alignItems: 'center', justifyContent: 'center' },
  sep: { height: StyleSheet.hairlineWidth, marginLeft: 78, marginRight: 20 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  emptyBody: { fontSize: 14, lineHeight: 20, textAlign: 'center', ...font('400') },
  notice: { fontSize: 13, lineHeight: 18, paddingHorizontal: 20, paddingVertical: 10, ...font('400') },
  footer: { padding: 16 },
});

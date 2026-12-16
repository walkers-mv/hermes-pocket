/**
 * Wave 2: search on the wiki tree screen. Online: GET /wiki/search over every root
 * (research included), debounced; offline: page titles in the cached trees only.
 * Tap a result → the page. The query and results are content: never logged.
 */
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { BridgeClient } from '@/lib/api';
import { errorText, isUnavailable, SEARCH_MIN, searchWiki, type SearchHit, type WikiNode, type WikiRoot } from '@/lib/wiki';
import { wikiCache } from '@/lib/wikiCache';
import { font, radii, sizes, useTheme } from './theme';

export const SEARCH_DEBOUNCE_MS = 300;
const OFFLINE_LIMIT = 50;

/** Title matches in the cached trees (offline fallback). Case-insensitive substring, like the bridge. */
export function searchCachedTitles(q: string, roots: string[]): SearchHit[] {
  const needle = q.trim().toLowerCase();
  const out: SearchHit[] = [];
  const walk = (root: string, nodes: WikiNode[]) => {
    for (const n of nodes) {
      if (out.length >= OFFLINE_LIMIT) return;
      if (!n.folder && n.title.toLowerCase().includes(needle)) out.push({ id: n.id, root, title: n.title, path: n.path, snippet: '' });
      walk(root, n.children);
    }
  };
  for (const r of roots) walk(r, wikiCache.tree(r)?.value.items ?? []);
  return out;
}

type Result = { q: string; hits: SearchHit[]; offline: boolean; error: string | null };

export function useWikiSearch(client: Pick<BridgeClient, 'request'> | null, online: boolean, q: string, roots: string[], onError: (e: unknown) => void) {
  const [result, setResult] = useState<Result | null>(null);
  const query = q.trim();
  const rootsKey = roots.join(',');
  useEffect(() => {
    if (query.length < SEARCH_MIN) return;
    let live = true;
    const timer = setTimeout(async () => {
      if (!client || !online) {
        if (live) setResult({ q: query, hits: searchCachedTitles(query, rootsKey ? rootsKey.split(',') : []), offline: true, error: null });
        return;
      }
      try {
        const r = await searchWiki(client, query);
        if (!live) return;
        setResult({ q: query, hits: isUnavailable(r) ? [] : r, offline: false, error: isUnavailable(r) ? 'Search isn’t available on this bridge.' : null });
      } catch (e) {
        if (!live) return;
        onError(e);
        setResult({ q: query, hits: searchCachedTitles(query, rootsKey ? rootsKey.split(',') : []), offline: true, error: errorText(e) });
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, online, query, rootsKey, onError]);
  const active = query.length >= SEARCH_MIN;
  return { active, result: active && result?.q === query ? result : null };
}

export function WikiSearchField({ value, onChange }: { value: string; onChange: (q: string) => void }) {
  const theme = useTheme();
  return (
    <View style={[styles.field, { borderColor: theme.border, backgroundColor: theme.surface }]}>
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder="Search all notes"
        placeholderTextColor={theme.textDim}
        style={[styles.input, { color: theme.text }]}
        returnKeyType="search"
        autoCorrect={false}
        accessibilityLabel="Search all notes"
        testID="wiki-search"
      />
      {value ? (
        <Pressable onPress={() => onChange('')} hitSlop={10} accessibilityRole="button" accessibilityLabel="Clear search" testID="wiki-search-clear">
          <Text style={{ color: theme.textDim, fontSize: 18, ...font('400') }}>×</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function WikiSearchResults({ result, roots }: { result: Result | null; roots: WikiRoot[] }) {
  const theme = useTheme();
  if (!result) return <ActivityIndicator style={styles.pad} color={theme.textDim} accessibilityLabel="Searching" />;
  const rootTitle = (id: string) => roots.find((r) => r.id === id)?.title ?? id;
  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.list} testID="wiki-search-results">
      {result.error ? (
        <Text style={[styles.note, { backgroundColor: theme.warnBg, color: theme.warnText }]}>Couldn’t search on the box ({result.error}).</Text>
      ) : null}
      {result.offline ? (
        <Text style={[styles.note, { color: theme.textDim }]} testID="wiki-search-offline">
          Offline: matching page titles saved on this phone.
        </Text>
      ) : null}
      {result.hits.length === 0 ? (
        <Text style={[styles.pad, { color: theme.textDim, textAlign: 'center' }]} testID="wiki-search-none">
          No matches.
        </Text>
      ) : (
        result.hits.map((h) => (
          <Pressable
            key={`${h.root}:${h.id}`}
            onPress={() => router.push({ pathname: '/wiki/[id]', params: { id: h.id } })}
            accessibilityRole="link"
            testID={`wiki-hit-${h.id}`}
            style={[styles.hit, { borderTopColor: theme.border }]}
          >
            <Text style={{ color: theme.text, fontSize: 16, ...font('600') }}>{h.title}</Text>
            <Text style={{ color: theme.textDim, fontSize: 12, marginTop: 2, ...font('400') }}>{rootTitle(h.root)}</Text>
            {h.snippet ? (
              <Text style={{ color: theme.textDim, fontSize: 14, marginTop: 4, ...font('400') }} numberOfLines={3}>
                {h.snippet}
              </Text>
            ) : null}
          </Pressable>
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  field: { flexDirection: 'row', alignItems: 'center', height: sizes.input, marginHorizontal: 20, marginTop: 10, marginBottom: 4, borderWidth: 1, borderRadius: radii.input, paddingHorizontal: 16 },
  input: { flex: 1, minHeight: 44, fontSize: 16, ...font('400') },
  list: { paddingHorizontal: 20, paddingBottom: 32 },
  hit: { paddingVertical: 14, borderTopWidth: StyleSheet.hairlineWidth },
  note: { fontSize: 13, lineHeight: 18, padding: 12, borderRadius: radii.input, overflow: 'hidden', marginVertical: 6, ...font('400') },
  pad: { padding: 32 },
});

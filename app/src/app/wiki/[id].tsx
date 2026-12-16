/**
 * W1-A5 page screen: breadcrumb, title, body (WikiMarkdown: tappable
 * [[wikilinks]] and checkboxes), "On the box: <root>/<path>", and Edit
 * (WikiEditor, autosave). Opened from the tree or hermes://wiki/{id}.
 *
 * Read-only roots (research = ~/wiki, governed by its SCHEMA.md) have no edit
 * UI, only "Ask Hermes to edit", which opens a new chat with a draft naming the
 * page. Offline: the cached copy, read-only, "offline, last synced …".
 * Titles, bodies and paths are content: never logged.
 */
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { cardStyle } from '@/components/glass';
import { font, radii, typography, useTheme } from '@/components/theme';
import { ConflictSheet, statusAction, statusText, useWikiDoc, WikiEditor } from '@/components/WikiEditor';
import { WikiMarkdown } from '@/components/WikiMarkdown';
import { useApp } from '@/lib/AppContext';
import { relativeTime } from '@/lib/time';
import { askHermesDraft, errorText, getPage, getTree, isUnavailable, type WikiNode, type WikiPage } from '@/lib/wiki';
import { wikiCache } from '@/lib/wikiCache';
import { wikiSync } from '@/lib/wikiSync';
import { pathTo, resolveWikilink } from '@/lib/wikiTree';

export default function WikiPageScreen() {
  const theme = useTheme();
  const { client, conn, reportError } = useApp();
  const params = useLocalSearchParams<{ id: string; edit?: string }>();
  const id = typeof params.id === 'string' ? params.id : '';
  const online = conn === 'ok';
  const cached = useMemo(() => wikiCache.page(id), [id]);
  const [syncedAt, setSyncedAt] = useState<number | null>(cached?.syncedAt ?? null);
  const [fresh, setFresh] = useState(false);
  const [missing, setMissing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(params.edit === '1');
  const [trees, setTrees] = useState<Record<string, WikiNode[] | undefined>>(() => cachedTrees());
  const [asking, setAsking] = useState(false);

  const onSaved = useCallback((p: WikiPage) => {
    wikiCache.setPage(p);
    setSyncedAt(Math.floor(Date.now() / 1000));
    wikiSync.afterSave(); // todos may have changed: re-arm (debounced over autosave bursts)
  }, []);
  const doc = useWikiDoc(client, cached?.value ?? null, onSaved);
  const page = doc.base;
  const { adopt } = doc;

  useEffect(() => {
    if (!client || !online || !id) return;
    let live = true;
    (async () => {
      try {
        const p = await getPage(client, id);
        if (!live) return;
        if (isUnavailable(p)) {
          setMissing('Notes aren’t available on this bridge.');
          return;
        }
        wikiCache.setPage(p);
        adopt(p);
        setSyncedAt(Math.floor(Date.now() / 1000));
        setFresh(true);
        setError(null);
        if (!wikiCache.tree(p.root)) {
          const t = await getTree(client, p.root);
          if (!live || isUnavailable(t)) return;
          wikiCache.setTree(t);
          setTrees(cachedTrees());
        }
      } catch (e) {
        if (!live) return;
        if (e && typeof e === 'object' && (e as { code?: unknown }).code === 'not_found') {
          wikiCache.forgetPage(id);
          setMissing('This page isn’t on the box any more (moved, renamed or deleted there).');
          return;
        }
        reportError(e);
        setError(errorText(e));
      }
    })();
    return () => {
      live = false;
    };
    // adopt is stable enough: it only reads refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, online, id, reportError]);

  const root = page?.root ?? 'notes';
  const resolve = useCallback((target: string) => resolveWikilink(target, root, trees), [root, trees]);
  const crumbs = page ? pathTo(trees[page.root] ?? [], page.id).slice(0, -1) : [];
  const rootTitle = wikiCache.roots()?.value.find((r) => r.id === root)?.title ?? root;
  const canEdit = !!page && page.writable && online && !missing;
  const open = (pid: string) => router.push({ pathname: '/wiki/[id]', params: { id: pid } });

  const askHermes = async () => {
    if (!client || !page || asking) return;
    setAsking(true);
    try {
      const s = await client.createSession();
      router.push({ pathname: '/session/[id]', params: { id: s.id, title: '', draft: askHermesDraft(page, rootTitle) } });
    } catch (e) {
      reportError(e);
      Alert.alert('Couldn’t start a chat', errorText(e));
    } finally {
      setAsking(false);
    }
  };

  const done = () => {
    doc.flush();
    setEditing(false);
  };

  const headerRight = () =>
    editing ? (
      <Pressable onPress={done} hitSlop={10} accessibilityRole="button" accessibilityLabel="Done editing" testID="wiki-done">
        <Text style={{ color: theme.link, fontSize: 16, ...font('600') }}>Done</Text>
      </Pressable>
    ) : canEdit ? (
      <Pressable onPress={() => setEditing(true)} hitSlop={10} accessibilityRole="button" accessibilityLabel="Edit page" testID="wiki-edit">
        <Text style={{ color: theme.link, fontSize: 16, ...font('600') }}>Edit</Text>
      </Pressable>
    ) : null;

  return (
    <View style={styles.flex}>
      <Stack.Screen options={{ title: page?.title ?? '', headerRight }} />
      <ConnectionBanner />
      {!online && page ? (
        <Text style={[styles.notice, { color: theme.textDim }]} testID="wiki-offline">
          Offline, last synced {relativeTime(syncedAt) || 'just now'}. Read-only until you’re connected.
        </Text>
      ) : null}
      {error && page ? (
        <Text style={[styles.notice, { backgroundColor: theme.warnBg, color: theme.warnText }]}>Couldn’t refresh ({error}). Showing the saved copy.</Text>
      ) : null}
      {editing && page && canEdit ? (
        <WikiEditor doc={doc} />
      ) : missing ? (
        <Text style={[styles.pad, { color: theme.textDim }]} testID="wiki-missing">
          {missing}
        </Text>
      ) : !page ? (
        online && !error ? (
          <ActivityIndicator style={styles.pad} color={theme.textDim} accessibilityLabel="Loading page" />
        ) : (
          <Text style={[styles.pad, { color: theme.textDim }]}>
            {error ? `Couldn’t load this page (${error}).` : 'This page opens once you’re connected, then stays readable offline.'}
          </Text>
        )
      ) : (
        <ScrollView contentContainerStyle={styles.body}>
          {crumbs.length ? (
            <View style={styles.crumbs} accessibilityRole="header">
              {crumbs.map((c) => (
                <Text key={c.id} style={{ color: theme.link, fontSize: 13, ...font('400') }} onPress={() => open(c.id)} accessibilityRole="link">
                  {c.title} ›{' '}
                </Text>
              ))}
            </View>
          ) : null}
          <Text style={[styles.title, { color: theme.text }]} accessibilityRole="header">
            {page.title}
          </Text>
          {doc.status !== 'saved' ? (
            <Pressable onPress={statusAction(doc)} disabled={!statusAction(doc)} testID="wiki-save-status">
              <Text style={{ color: doc.status === 'failed' ? theme.danger : theme.textDim, fontSize: 12, ...font('400') }}>{statusText(doc)}</Text>
            </Pressable>
          ) : null}
          {doc.text.trim() ? (
            <WikiMarkdown body={doc.text} resolve={resolve} onOpenPage={open} onToggleTask={canEdit ? doc.toggleLine : null} />
          ) : (
            <Text style={{ color: theme.textDim, fontSize: 15, ...font('400') }}>{canEdit ? 'Empty page. Tap Edit to write.' : 'Empty page.'}</Text>
          )}
          {!page.writable ? (
            <Pressable
              onPress={() => void askHermes()}
              disabled={!online || asking}
              accessibilityRole="button"
              testID="wiki-ask-hermes"
              style={[cardStyle(theme, radii.input), styles.ask, { opacity: online ? 1 : 0.5 }]}
            >
              <Text style={{ color: theme.link, fontSize: 15, ...font('600') }}>Ask Hermes to edit</Text>
              <Text style={{ color: theme.textDim, fontSize: 12, marginTop: 2, ...font('400') }}>Read-only on the phone; Hermes follows this wiki’s rules.</Text>
            </Pressable>
          ) : null}
          <Text style={[styles.details, { color: theme.textDim, borderTopColor: theme.border }]} testID="wiki-details" selectable>
            On the box: {root}/{page.path ?? '…'}
            {page.updatedAt ? ` · changed ${relativeTime(page.updatedAt)}` : ''}
            {fresh || !syncedAt ? '' : ` · saved copy from ${relativeTime(syncedAt)}`}
          </Text>
        </ScrollView>
      )}
      <ConflictSheet doc={doc} />
    </View>
  );
}

function cachedTrees(): Record<string, WikiNode[] | undefined> {
  const out: Record<string, WikiNode[] | undefined> = {};
  const roots = wikiCache.roots()?.value.map((r) => r.id) ?? [];
  for (const r of new Set([...roots, 'notes'])) out[r] = wikiCache.tree(r)?.value.items;
  return out;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { padding: 20, paddingBottom: 40 },
  pad: { padding: 24, fontSize: 14, lineHeight: 20, ...font('400') },
  crumbs: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: 4 },
  title: { ...typography.title, fontSize: 28, marginBottom: 10 },
  notice: { fontSize: 13, lineHeight: 18, paddingHorizontal: 20, paddingVertical: 10, ...font('400') },
  ask: { marginTop: 20, padding: 16 },
  details: { marginTop: 24, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth, fontSize: 12, ...font('400') },
});

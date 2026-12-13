/**
 * Inbox (w1-inbox): every notification the bridge stored for this user, newest
 * first, with filter chips, unread state, read-on-open, swipe to dismiss and
 * inline approval answers. Data: GET /notifications (lib/inbox.ts).
 */
import { router, Stack, useFocusEffect, type Href } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { InboxCard, SwipeToDismiss, useNow } from '@/components/inbox/InboxCard';
import { useApprovals, useInboxClient } from '@/components/inbox/useInboxClient';
import { useTheme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import {
  applyFilter,
  FILTERS,
  replaceItem,
  targetFor,
  unreadCounts,
  type InboxFilter,
  type InboxItem,
} from '@/lib/inbox';

const EMPTY_COPY: Record<InboxFilter, string> = {
  needs: 'Nothing needs you. Approvals and failed jobs show up here.',
  alerts: 'No alerts. Jobs set to deliver alerts to the app post them here.',
  briefs: 'No briefs. Jobs set to deliver briefs to the app post them here.',
  all: 'Your Inbox is empty.',
};

export default function InboxScreen() {
  const { conn, reportError } = useApp();
  const client = useInboxClient();
  const theme = useTheme();
  const online = conn === 'ok';
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState<InboxFilter>('needs');
  const loadSeq = useRef(0);

  const onFresh = useCallback((fresh: InboxItem) => setItems((xs) => (xs ? replaceItem(xs, fresh) : xs)), []);
  const { locals, answer } = useApprovals(client, onFresh);

  const load = useCallback(async () => {
    if (!client) return;
    const seq = ++loadSeq.current;
    try {
      const { items: next } = await client.list();
      if (seq !== loadSeq.current) return;
      setItems(next);
      setError(null);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      reportError(e);
      setError(e instanceof Error ? e.message : 'Couldn’t load the Inbox');
    }
  }, [client, reportError]);

  // Refetch whenever the screen comes back into view (e.g. after an item page).
  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  const visible = useMemo(() => (items ? applyFilter(items, filter) : []), [items, filter]);
  const counts = useMemo(() => unreadCounts(items ?? []), [items]);
  const ticking = visible.some((i) => i.kind === 'approval' && i.approvalState !== 'resolved' && i.approvalState !== 'expired');
  const now = useNow(ticking);

  const open = useCallback(
    (item: InboxItem) => {
      if (item.readAt === null && client) {
        setItems((xs) => (xs ? replaceItem(xs, { ...item, readAt: Date.now() / 1000 }) : xs));
        client.markRead(item.eventId).catch(reportError);
      }
      router.push(targetFor(item) as Href);
    },
    [client, reportError],
  );

  const dismiss = useCallback(
    (item: InboxItem) => {
      if (!client) return;
      setItems((xs) => (xs ? xs.filter((x) => x.eventId !== item.eventId) : xs));
      client.dismiss(item.eventId).catch((e: unknown) => {
        reportError(e);
        // Put it back where it was: a full refetch keeps the order right.
        void load();
      });
    },
    [client, reportError, load],
  );

  let content;
  if (items === null) {
    content = error ? (
      <View style={styles.center}>
        <Text style={[styles.emptyText, { color: theme.danger }]}>{online ? error : 'You’re offline. The Inbox loads when your box is reachable.'}</Text>
        <Pressable accessibilityRole="button" onPress={() => void load()} style={styles.retry}>
          <Text style={{ color: theme.accent, fontWeight: '600', fontSize: 16 }}>Retry</Text>
        </Pressable>
      </View>
    ) : (
      <View style={styles.center}>
        <ActivityIndicator testID="inbox-loading" color={theme.textDim} />
      </View>
    );
  } else {
    content = (
      <FlatList
        data={visible}
        keyExtractor={(i) => i.eventId}
        contentContainerStyle={visible.length === 0 ? styles.emptyList : styles.list}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={theme.textDim} />}
        ListHeaderComponent={
          error ? <Text style={[styles.stale, { color: theme.textDim }]}>Couldn’t refresh: showing what was loaded before.</Text> : undefined
        }
        ListEmptyComponent={<Text style={[styles.emptyText, { color: theme.textDim }]}>{EMPTY_COPY[filter]}</Text>}
        renderItem={({ item }) => (
          <SwipeToDismiss label={item.title} onDismiss={() => dismiss(item)}>
            <InboxCard
              item={item}
              now={now}
              local={locals[item.eventId]}
              online={online}
              onPress={() => open(item)}
              onAnswer={(choice) => {
                setItems((xs) => (xs ? replaceItem(xs, { ...item, readAt: item.readAt ?? Date.now() / 1000 }) : xs));
                void answer(item, choice);
              }}
            />
          </SwipeToDismiss>
        )}
      />
    );
  }

  return (
    <View style={[styles.flex, { backgroundColor: theme.bg }]}>
      <Stack.Screen options={{ title: 'Inbox' }} />
      <ConnectionBanner />
      <View style={styles.chips} accessibilityRole="tablist">
        {FILTERS.map((f) => {
          const active = f.key === filter;
          const n = counts[f.key];
          return (
            <Pressable
              key={f.key}
              testID={`chip-${f.key}`}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              accessibilityLabel={`${f.label}${n ? `, ${n} unread` : ''}`}
              onPress={() => setFilter(f.key)}
              style={[
                styles.chip,
                { backgroundColor: active ? theme.accent : theme.surface, borderColor: active ? theme.accent : theme.border },
              ]}
            >
              <Text style={{ color: active ? theme.accentText : theme.text, fontWeight: '600', fontSize: 14 }}>
                {f.label}
                {n ? ` · ${n}` : ''}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {content}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 16, paddingVertical: 10 },
  chip: { borderWidth: 1, borderRadius: 18, paddingHorizontal: 14, paddingVertical: 7 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  list: { paddingBottom: 24 },
  emptyList: { flexGrow: 1, justifyContent: 'center', padding: 24 },
  emptyText: { fontSize: 15, textAlign: 'center', lineHeight: 21 },
  stale: { fontSize: 13, paddingHorizontal: 16, paddingBottom: 6 },
  retry: { padding: 16 },
});

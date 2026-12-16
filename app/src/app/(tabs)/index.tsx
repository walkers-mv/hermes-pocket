import { router, Stack, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { HomeComposer } from '@/components/home/HomeComposer';
import { NewChatIcon } from '@/components/home/NewChatIcon';
import { PulseHeader } from '@/components/pulse/PulseHeader';
import { useHomePulse } from '@/components/pulse/useHomePulse';
import { MenuSheet, type MenuItem } from '@/components/Sheet';
import { SwipeRow } from '@/components/SwipeRow';
import { TemporaryBadge } from '@/components/TemporaryBanner';
import { useTheme } from '@/components/theme';
import { newHandoffId } from '@/lib/handoff';
import { ApiError } from '@/lib/api';
import { useApp } from '@/lib/AppContext';
import { cache } from '@/lib/cache';
import {
  asChatSession,
  CHAT_FILTERS,
  ChatListApi,
  chatTitle,
  emptyText,
  FlagMutator,
  isUnsupported,
  visibleChats,
  type ChatFilter,
  type ChatSession,
} from '@/lib/chatlist';
import { expiryText, staleTemporary } from '@/lib/temporary';
import { relativeTime } from '@/lib/time';

const SNACK_MS = 5_000;
/** Filter chips are 32dp in a 44dp row: stretch the tap target to the row. */
const CHIP_SLOP = { top: 6, bottom: 6, left: 0, right: 0 };
/** Status pill text by connection state (header "Hermes · box online"). */
const CONN_PILL: Record<string, string> = {
  ok: 'box online',
  checking: 'connecting…',
  offline: 'offline',
  unreachable: 'box unreachable',
  outdated: 'bridge outdated',
  degraded: 'box degraded',
};
const ANSWERED_SNACK: Record<'once' | 'deny' | 'always', string> = {
  once: 'Approved once',
  deny: 'Denied',
  always: 'Approved · rule saved',
};
type Snack = { text: string; undo?: () => void };
type Flag = 'pinned' | 'archived';

const openChat = (
  s: { id: string; title: string | null; displayTitle?: string | null; temporary?: boolean; expiresAt?: number | null },
  runId?: string,
  draft?: { text: string; send: boolean },
) =>
  router.push({
    pathname: '/session/[id]',
    params: {
      id: s.id,
      title: s.title || s.displayTitle || '',
      ...(runId ? { runId, after: '0' } : {}),
      // C4: the chat sends `draft` exactly once when send === '1'; draft alone only prefills.
      ...(draft?.text ? { draft: draft.text, ...(draft.send ? { send: '1', handoff: newHandoffId() } : {}) } : {}),
      // W3 temporary chat: the chat screen shows its banner and confirms on close.
      ...(s.temporary ? { temporary: '1', ...(s.expiresAt != null ? { expiresAt: String(s.expiresAt) } : {}) } : {}),
    },
  });

export default function SessionsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { client, reportError, conn, outbox } = useApp();
  const api = useMemo(() => (client ? new ChatListApi(client) : null), [client]);
  const [sessions, setSessions] = useState<ChatSession[]>(() => cache.sessions().map(asChatSession));
  const [filter, setFilter] = useState<ChatFilter>('all');
  const [refreshing, setRefreshing] = useState(false);
  /** The chip whose list last arrived (or failed); differs from `filter` while switching. */
  const [loadedFilter, setLoadedFilter] = useState<ChatFilter>('all');
  const [query, setQuery] = useState('');
  const [renaming, setRenaming] = useState<ChatSession | null>(null);
  const [creating, setCreating] = useState(false);
  const [snack, setSnack] = useState<Snack | null>(null);
  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  const online = conn === 'ok';
  const live = online && focused;

  // Newest request wins: a slow "All" answer can't overwrite the "Archived" chip.
  const reqId = useRef(0);
  const load = useCallback(
    async (f: ChatFilter) => {
      if (!api) return;
      const mine = ++reqId.current;
      const { sessions: s } = await api.list(f);
      if (mine !== reqId.current) return;
      setSessions(s);
      if (f === 'all') {
        // Temporary chats purged on the box (closed elsewhere or past the TTL): forget them here too.
        for (const id of staleTemporary(cache.sessions().map(asChatSession), s)) {
          cache.forgetSession(id);
          outbox.dropSession(id);
        }
        cache.setSessions(s);
      }
    },
    [api, outbox],
  );

  const titles = useMemo(() => new Map(sessions.map((s) => [s.id, chatTitle(s)])), [sessions]);
  const titleOf = useCallback((id: string) => titles.get(id) ?? null, [titles]);
  const pulse = useHomePulse(api, live, titleOf);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([load(filter), pulse.refresh()]);
    } catch (e) {
      reportError(e);
    } finally {
      setRefreshing(false);
    }
  }, [load, filter, pulse, reportError]);

  // (Re)load on connect, on focus and on chip change; the last list shows meanwhile.
  useEffect(() => {
    if (!live) return;
    let cancelled = false;
    load(filter)
      .catch((e) => !cancelled && reportError(e))
      .finally(() => !cancelled && setLoadedFilter(filter));
    return () => {
      cancelled = true;
    };
  }, [live, filter, load, reportError]);

  // A background run finished: its chat has a new last message, so reload.
  const runIds = pulse.runIds.join(',');
  const prevRunIds = useRef(runIds);
  useEffect(() => {
    const before = prevRunIds.current.split(',').filter(Boolean);
    prevRunIds.current = runIds;
    if (before.some((id) => !runIds.split(',').includes(id))) load(filter).catch(() => {});
  }, [runIds, load, filter]);

  const visible = useMemo(() => visibleChats(sessions, filter, query), [sessions, filter, query]);

  // ------------------------------------------------------------ snackbar
  useEffect(() => {
    if (!snack) return;
    const t = setTimeout(() => setSnack(null), SNACK_MS);
    return () => clearTimeout(t);
  }, [snack]);

  // ------------------------------------------------------- pin / archive
  const mutator = useMemo(
    () =>
      new FlagMutator(setSessions, async (id, flag, on) => {
        if (!api) throw new ApiError('Not connected', null, 'network');
        await api.setFlag(id, flag, on);
      }),
    [api],
  );

  /** Flip a flag; on failure the row is already rolled back, so say why. */
  const applyFlag = useCallback(
    async (s: ChatSession, flag: Flag, on: boolean) => {
      const r = await mutator.set(s.id, flag, on);
      if (r.ok) return;
      reportError(r.error);
      const what = flag === 'pinned' ? 'pin' : 'archive';
      setSnack({
        text: isUnsupported(r.error)
          ? `Your bridge can’t ${what} chats yet.`
          : `Couldn’t ${on ? what : `un${what}`} “${chatTitle(s)}”.`,
      });
    },
    [mutator, reportError],
  );

  /** Swipe / menu action: flip at once, offer Undo (the inverse flip). */
  const setFlag = useCallback(
    (s: ChatSession, flag: Flag, on: boolean) => {
      const verb = flag === 'pinned' ? (on ? 'Pinned' : 'Unpinned') : on ? 'Archived' : 'Unarchived';
      setSnack({ text: verb, undo: () => void applyFlag(s, flag, !on) });
      void applyFlag(s, flag, on);
    },
    [applyFlag],
  );

  // -------------------------------------------------- new / rename / delete
  const newChat = async () => {
    if (!client || creating) return;
    setCreating(true);
    try {
      const s = asChatSession(await client.createSession());
      setSessions((prev) => [s, ...prev]);
      if (filter !== 'all') setFilter('all');
      openChat(s);
    } catch (e) {
      reportError(e);
      Alert.alert('Couldn’t start a chat', e instanceof Error ? e.message : 'Try again when connected.');
    } finally {
      setCreating(false);
    }
  };

  /** Home composer (C4): the chat was created; open it and let it send the text once. */
  const onComposerSent = (c: ChatSession, text: string) => {
    setSessions((prev) => [c, ...prev]);
    if (filter !== 'all') setFilter('all');
    openChat(c, undefined, { text, send: true });
  };

  /** "Temp chat" chip: open it marked temporary; typed text is only a draft there. */
  const onTemporary = (c: ChatSession, draft: string) => {
    setSessions((prev) => [c, ...prev]);
    if (filter !== 'all') setFilter('all');
    openChat(c, undefined, draft ? { text: draft, send: false } : undefined);
  };

  const onAnswered = useCallback(
    (approvalId: string, choice: 'once' | 'deny' | 'always') => {
      pulse.answered(approvalId);
      setSnack({ text: ANSWERED_SNACK[choice] });
    },
    [pulse],
  );

  // A bridge without the route answers 405, or FastAPI's bare 404 "Not Found".
  // Any other 404 was proxied from Hermes: the route exists, the chat doesn't.
  const unsupported = (e: unknown, what: string) =>
    e instanceof ApiError && (e.status === 405 || (e.status === 404 && e.message === 'Not Found'))
      ? `Your bridge doesn’t support ${what} yet. Restart the bridge on the box after updating it.`
      : e instanceof ApiError && e.status === 404
        ? 'That chat no longer exists on the box. Pull down to refresh the list.'
        : e instanceof Error
          ? e.message
          : 'Try again when connected.';

  const confirmDelete = (s: ChatSession) => {
    Alert.alert('Delete chat?', `“${chatTitle(s)}” will be deleted from Hermes. This can’t be undone.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          if (!client) return;
          try {
            await client.deleteSession(s.id);
            setSessions((prev) => prev.filter((x) => x.id !== s.id));
            cache.forgetSession(s.id);
            outbox.dropSession(s.id);
          } catch (e) {
            reportError(e);
            Alert.alert('Couldn’t delete', unsupported(e, 'deleting chats'));
          }
        },
      },
    ]);
  };

  const rename = async (s: ChatSession, title: string) => {
    setRenaming(null);
    const t = title.trim();
    if (!client || !t || t === s.title) return;
    const before = s.title;
    const put = (v: string | null) => setSessions((prev) => prev.map((x) => (x.id === s.id ? { ...x, title: v } : x)));
    put(t);
    try {
      await client.renameSession(s.id, t);
      cache.setSessions(sessions.map((x) => (x.id === s.id ? { ...x, title: t } : x)));
    } catch (e) {
      put(before);
      reportError(e);
      Alert.alert('Couldn’t rename', unsupported(e, 'renaming chats'));
    }
  };

  // Five actions: a sheet, since Android's Alert shows at most three buttons.
  const [menuFor, setMenuFor] = useState<ChatSession | null>(null);
  const menuItems = (s: ChatSession): MenuItem[] => [
    { label: 'Rename', onPress: () => setRenaming(s) },
    { label: s.pinned ? 'Unpin' : 'Pin', onPress: () => setFlag(s, 'pinned', !s.pinned) },
    { label: s.archived ? 'Unarchive' : 'Archive', onPress: () => setFlag(s, 'archived', !s.archived) },
    { label: 'Delete', destructive: true, onPress: () => confirmDelete(s) },
  ];


  const pill = CONN_PILL[conn] ?? 'box offline';
  const header = (
    <View>
      <PulseHeader
        view={pulse.view}
        fallback={pulse.fallback}
        activeRuns={pulse.activeRuns}
        titleOf={titleOf}
        onOpenRun={(id, title, runId) => openChat({ id, title }, runId)}
        onOpenChat={(id, title) => openChat({ id, title })}
        onAnswered={onAnswered}
        onDismissToday={pulse.dismissToday}
        onOpenedToday={pulse.openedToday}
      />
      <Text style={[styles.listTag, { color: theme.textDim }]} accessibilityRole="header" testID="chats-head">
        Chats
      </Text>
      <View style={styles.searchWrap}>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Search chats"
          placeholderTextColor={theme.textDim}
          style={[styles.search, { backgroundColor: theme.surface, color: theme.text }]}
          clearButtonMode="while-editing"
          autoCorrect={false}
          accessibilityLabel="Search chats"
          testID="chat-search"
        />
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.chipsScroll}
        contentContainerStyle={styles.chips}
        testID="chat-filters"
      >
        {CHAT_FILTERS.map((f) => {
          const on = f.key === filter;
          return (
            <Pressable
              key={f.key}
              onPress={() => setFilter(f.key)}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              hitSlop={CHIP_SLOP}
              testID={`chip-${f.key}`}
              style={[styles.chip, { backgroundColor: on ? theme.accent : theme.surface }]}
            >
              <Text style={[styles.chipText, { color: on ? theme.accentText : theme.text }]}>{f.label}</Text>
            </Pressable>
          );
        })}
        {live && loadedFilter !== filter && <ActivityIndicator size="small" color={theme.textDim} style={styles.chipSpinner} />}
      </ScrollView>
    </View>
  );

  return (
    <SafeAreaView edges={[]} style={[styles.flex, { backgroundColor: theme.bg }]}>
      <Stack.Screen
        options={{
          headerTitle: () => (
            <View style={styles.titleRow}>
              <Text style={[styles.wordmark, { color: theme.text }]} accessibilityRole="header">
                Hermes
              </Text>
              <View style={[styles.connPill, { backgroundColor: theme.surface }]} testID="conn-pill" accessible accessibilityLabel={pill}>
                <View style={[styles.connDot, { backgroundColor: online ? theme.successText : theme.textDim }]} />
                <Text style={[styles.connText, { color: theme.textDim }]} numberOfLines={1}>
                  {pill}
                </Text>
              </View>
            </View>
          ),
          headerTitleAlign: 'left',
          headerRight: () => (
            <Pressable
              onPress={newChat}
              disabled={creating || !online}
              accessibilityRole="button"
              accessibilityLabel="New chat"
              accessibilityState={{ disabled: creating || !online, busy: creating }}
              testID="new-chat"
              style={({ pressed }) => [styles.headerBtn, { opacity: !online ? 0.4 : pressed ? 0.6 : 1 }]}
            >
              {creating ? <ActivityIndicator color={theme.text} /> : <NewChatIcon color={theme.text} />}
            </Pressable>
          ),
        }}
      />
      <KeyboardAvoidingView behavior="padding" style={styles.flex} keyboardVerticalOffset={insets.top + 56}>
        <ConnectionBanner />
        <View style={styles.flex}>
          <FlatList
            data={visible}
            keyExtractor={(s) => s.id}
            keyboardShouldPersistTaps="handled"
            ListHeaderComponent={header}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={theme.textDim} />}
            ItemSeparatorComponent={() => <View style={[styles.sep, { backgroundColor: theme.border }]} />}
            ListEmptyComponent={<Text style={[styles.empty, { color: theme.textDim }]}>{emptyText(filter, !!query.trim())}</Text>}
            renderItem={({ item }) => (
              <SwipeRow
                testID={`row-${item.id}`}
                left={{
                  label: item.pinned ? 'Unpin' : 'Pin',
                  color: theme.accent,
                  textColor: theme.accentText,
                  onAction: () => void setFlag(item, 'pinned', !item.pinned),
                }}
                right={{
                  label: item.archived ? 'Unarchive' : 'Archive',
                  color: theme.surfaceAlt,
                  textColor: theme.text,
                  onAction: () => void setFlag(item, 'archived', !item.archived),
                }}
              >
                <Pressable
                  onPress={() => openChat(item)}
                  onLongPress={() => setMenuFor(item)}
                  accessibilityRole="button"
                  accessibilityHint="Swipe right to pin, left to archive. Long-press for more."
                  style={({ pressed }) => [styles.row, { backgroundColor: pressed ? theme.surface : theme.bg }]}
                >
                  <View style={styles.rowTop}>
                    {item.pinned && (
                      <Text style={[styles.pin, { color: theme.accent }]} accessibilityLabel="Pinned">
                        ●
                      </Text>
                    )}
                    {item.temporary && <TemporaryBadge />}
                    <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
                      {chatTitle(item)}
                    </Text>
                    <Text style={[styles.time, { color: theme.textDim }]}>
                      {item.temporary && expiryText(item.expiresAt) ? `${expiryText(item.expiresAt)} · ` : ''}
                      {relativeTime(item.lastActive)}
                    </Text>
                  </View>
                  {!!item.preview && (
                    <Text style={[styles.preview, { color: theme.textDim }]} numberOfLines={2}>
                      {item.preview}
                    </Text>
                  )}
                </Pressable>
              </SwipeRow>
            )}
          />
          {snack && (
            <View style={[styles.snack, { backgroundColor: theme.text }]} accessibilityLiveRegion="polite" testID="snackbar">
              <Text style={[styles.snackText, { color: theme.bg }]} numberOfLines={2}>
                {snack.text}
              </Text>
              {snack.undo && (
                <Pressable
                  onPress={() => {
                    snack.undo?.();
                    setSnack(null);
                  }}
                  hitSlop={12}
                  accessibilityRole="button"
                  accessibilityLabel="Undo"
                  testID="snackbar-undo"
                  style={styles.snackUndoBtn}
                >
                  {/* On the inverted snackbar, accent fails AA; tabActiveBg is >10:1 in both modes. */}
                  <Text style={[styles.snackUndo, { color: theme.tabActiveBg }]}>Undo</Text>
                </Pressable>
              )}
            </View>
          )}
        </View>
        <HomeComposer
          client={client}
          conn={conn}
          onSent={onComposerSent}
          onTemporary={onTemporary}
          reportError={reportError}
        />
      </KeyboardAvoidingView>
      <MenuSheet
        visible={menuFor !== null}
        title={menuFor ? chatTitle(menuFor) : ''}
        items={menuFor ? menuItems(menuFor) : []}
        onClose={() => setMenuFor(null)}
      />
      <RenameModal key={renaming?.id ?? 'none'} session={renaming} onCancel={() => setRenaming(null)} onSave={rename} />
    </SafeAreaView>
  );
}

function RenameModal({
  session,
  onCancel,
  onSave,
}: {
  session: ChatSession | null;
  onCancel: () => void;
  onSave: (s: ChatSession, title: string) => void;
}) {
  const theme = useTheme();
  // Remounted per session via `key`, so initial state is enough.
  const [title, setTitle] = useState(session?.title ?? session?.displayTitle ?? '');
  return (
    <Modal visible={session !== null} transparent animationType="fade" onRequestClose={onCancel}>
      <View style={[styles.modalBackdrop, { backgroundColor: theme.scrim }]}>
        <View style={[styles.modal, { backgroundColor: theme.bg }]}>
          <Text style={[styles.modalTitle, { color: theme.text }]}>Rename chat</Text>
          <TextInput
            value={title}
            onChangeText={setTitle}
            autoFocus
            selectTextOnFocus
            accessibilityLabel="Chat title"
            onSubmitEditing={() => session && onSave(session, title)}
            style={[styles.modalInput, { color: theme.text, borderColor: theme.border, backgroundColor: theme.surface }]}
          />
          <View style={styles.modalButtons}>
            <Pressable onPress={onCancel} accessibilityRole="button" style={styles.modalBtn}>
              <Text style={{ color: theme.textDim, fontSize: 16 }}>Cancel</Text>
            </Pressable>
            <Pressable onPress={() => session && onSave(session, title)} accessibilityRole="button" style={styles.modalBtn}>
              <Text style={{ color: theme.accent, fontSize: 16, fontWeight: '600' }}>Save</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  wordmark: { fontSize: 22, fontWeight: '700' },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  connPill: { flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 4, flexShrink: 1 },
  connDot: { width: 7, height: 7, borderRadius: 4 },
  connText: { fontSize: 12, flexShrink: 1 },
  headerBtn: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', marginRight: 4 },
  searchWrap: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 4 },
  search: { borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, fontSize: 15, minHeight: 44 },
  listTag: { fontSize: 11, fontWeight: '600', letterSpacing: 0.66, textTransform: 'uppercase', paddingHorizontal: 16, paddingTop: 18 },
  // Fixed height + no shrink: the RunStrip mounted beneath used to crush this row (6 + 32 + 6).
  chipsScroll: { flexGrow: 0, flexShrink: 0, height: 44 },
  chips: { paddingHorizontal: 16, paddingVertical: 6, gap: 8, alignItems: 'center' },
  chip: { borderRadius: 16, paddingHorizontal: 14, paddingVertical: 6, height: 32, justifyContent: 'center' },
  chipText: { fontSize: 14, fontWeight: '500', lineHeight: 18 },
  chipSpinner: { marginLeft: 4 },
  row: { paddingHorizontal: 16, paddingVertical: 12 },
  rowTop: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  pin: { fontSize: 10 },
  title: { flex: 1, fontSize: 16, fontWeight: '600' },
  time: { fontSize: 12 },
  preview: { fontSize: 14, lineHeight: 19, marginTop: 3 },
  sep: { height: StyleSheet.hairlineWidth, marginLeft: 16 },
  empty: { textAlign: 'center', marginTop: 48, fontSize: 15, paddingHorizontal: 24 },
  snack: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 12,
    borderRadius: 10,
    paddingHorizontal: 16,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    elevation: 4,
  },
  snackText: { flex: 1, fontSize: 15 },
  snackUndo: { fontSize: 15, fontWeight: '700' },
  snackUndoBtn: { minHeight: 44, minWidth: 44, justifyContent: 'center', alignItems: 'center' },
  modalBackdrop: { flex: 1, justifyContent: 'center', padding: 24 },
  modalBtn: { minHeight: 44, minWidth: 44, justifyContent: 'center', alignItems: 'center' },
  modal: { borderRadius: 14, padding: 20 },
  modalTitle: { fontSize: 17, fontWeight: '600', marginBottom: 12 },
  modalInput: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, padding: 10, fontSize: 16 },
  modalButtons: { flexDirection: 'row', justifyContent: 'flex-end', gap: 16, marginTop: 10 },
});

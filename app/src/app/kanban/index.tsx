/**
 * Kanban board (docs/design/kanban-spec.md §2; API docs/design/kanban-api.md).
 * Six lane tabs with server counts, the Blocked alert dot, the selected lane's
 * cards newest first. Polls every POLL_MS while focused. Everything shown is
 * what the bridge returned; optimistic moves come from the shared overlay.
 */
import { Redirect, router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { BackIcon, ChevronDownIcon, LaneTabs, MoreIcon, TaskCard } from '@/components/KanbanParts';
import { Sheet } from '@/components/Sheet';
import { font, radii, sizes, typography, useTheme } from '@/components/theme';
import { accentGlow } from '@/components/work/FilterChips';
import { useApp } from '@/lib/AppContext';
import {
  isLane,
  laneLabel,
  LANES,
  overlayStore,
  PAGE_SIZE,
  POLL_MS,
  useKanbanApi,
  useOverlayVersion,
  type Board,
  type BoardSummary,
  type KanbanTask,
  type DispatchStatus,
  type LaneId,
} from '@/lib/kanban';
import {
  DISPATCH_ASSIGNEE,
  dispatchLive,
  ERROR_COPY,
  errorCopy,
  isKanbanUnavailable,
  laneHintFor,
  mayDecideDispatch,
  reasonCopy,
  useDispatchStatus,
  workspaceWarning,
} from '@/lib/kanbanDispatch';

type LaneState = { lane: LaneId; items: KanbanTask[]; next: string | null };

export default function KanbanBoardScreen() {
  const theme = useTheme();
  const k = theme.kanban;
  const insets = useSafeAreaInsets();
  const { reportError } = useApp();
  const api = useKanbanApi();
  useOverlayVersion();
  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  const dispatch = useDispatchStatus(api, focused);

  const [summary, setSummary] = useState<BoardSummary | null>(null);
  // RD worklib: the Work tab's lane tiles open /kanban?lane=<id>; anything else → the board's default lane.
  const { lane: laneParam } = useLocalSearchParams<{ lane?: string }>();
  const [initialLane] = useState<LaneId | null>(() => (isLane(laneParam) ? laneParam : null));
  const [lane, setLaneState] = useState<LaneId | null>(initialLane);
  const [page, setPage] = useState<LaneState | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 503 native_kanban_unavailable on the last poll: the board shows that state, not an error line. */
  const [unavailable, setUnavailable] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [boardsOpen, setBoardsOpen] = useState(false);
  const [boards, setBoards] = useState<Board[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const laneRef = useRef<LaneId | null>(initialLane);
  const pageRef = useRef<LaneState | null>(null);
  /** Start tick of the newest poll whose answer is on screen. */
  const appliedRef = useRef(0);
  const [now, setNow] = useState(() => Date.now());
  const commitPage = useCallback((p: LaneState | null) => {
    pageRef.current = p;
    setPage(p);
  }, []);

  const load = useCallback(async () => {
    if (!api) return;
    const started = overlayStore.pollStarted();
    try {
      const s = await api.board();
      const l = laneRef.current ?? s.defaultLane;
      // Keep however many cards are already loaded (Load more) on a refresh.
      const have = pageRef.current?.lane === l ? pageRef.current.items.length : 0;
      const p = await api.lane(l, { limit: Math.min(200, Math.max(PAGE_SIZE, have)) });
      // Polls can answer out of order (5 s interval vs a lane switch or create): an older answer never replaces a newer one.
      if (started < appliedRef.current) return;
      if (laneRef.current !== null && laneRef.current !== l) return; // the user switched lanes meanwhile
      appliedRef.current = started;
      setSummary(s);
      if (laneRef.current === null) {
        laneRef.current = l;
        setLaneState(l);
      }
      commitPage({ lane: l, items: p.items, next: p.next });
      setNow(Date.now());
      overlayStore.reconcile(started);
      setError(null);
      setUnavailable(false);
    } catch (e) {
      reportError(e);
      setUnavailable(isKanbanUnavailable(e));
      setError(errorCopy(e, 'Couldn’t load the board'));
    }
  }, [api, reportError, commitPage]);

  useFocusEffect(
    useCallback(() => {
      void load();
      const t = setInterval(() => void load(), POLL_MS);
      return () => clearInterval(t);
    }, [load]),
  );

  if (!api) return <Redirect href="/pair" />;

  // Ages use the newer of the two polls (board, dispatcher status).
  const at = Math.max(now, dispatch.loadedAt);
  const live = dispatchLive(dispatch.status, at);
  const active = dispatch.status?.active ?? null;

  const selectLane = (l: LaneId) => {
    if (l === laneRef.current) return;
    laneRef.current = l;
    setLaneState(l);
    commitPage(null);
    void load();
  };

  const loadMore = async () => {
    if (!page?.next || loadingMore) return;
    setLoadingMore(true);
    try {
      const p = await api.lane(page.lane, { before: page.next });
      if (laneRef.current === page.lane) commitPage({ lane: page.lane, items: [...page.items, ...p.items], next: p.next });
    } catch (e) {
      reportError(e);
    } finally {
      setLoadingMore(false);
    }
  };

  const openBoards = () => {
    setBoardsOpen(true);
    api.boards().then(setBoards, reportError);
  };

  const current = lane ?? summary?.defaultLane ?? null;
  const lanes = summary ? overlayStore.adjustCounts(summary.lanes) : LANES.map((l) => ({ id: l.id, label: l.label, count: 0 }));
  const blockedCount = lanes.find((l) => l.id === 'blocked')?.count ?? 0;
  // Server `blocked.alert` is `count > 0`; recomputed from the optimistic counts so an approve clears it at once.
  const alert = blockedCount > 0;
  const cards =
    page && current && page.lane === current
      ? [
          ...overlayStore.movedInto(current).filter((t) => !page.items.some((i) => i.id === t.id)),
          ...page.items.map((t) => overlayStore.apply(t)).filter((t) => t.lane === current),
        ].sort((a, b) => b.movedAt - a.movedAt || (a.id < b.id ? 1 : -1))
      : null;
  return (
    <View style={styles.flex}>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={[styles.header, { paddingTop: 28 + insets.top }]}>
        {/* RD shell: the board is reached from the Work tab; Back returns there (or to Work on a cold deep link). */}
        <Pressable
          onPress={() => (router.canGoBack() ? router.back() : router.replace('/work'))}
          style={styles.menu}
          accessibilityRole="button"
          accessibilityLabel="Back"
          testID="kanban-back"
        >
          <BackIcon color={theme.text} />
        </Pressable>
        <Text style={[styles.title, { color: theme.text }]} accessibilityRole="header">
          Kanban
        </Text>
        <Pressable
          onPress={() => setMenuOpen(true)}
          style={styles.menu}
          accessibilityRole="button"
          accessibilityLabel="Board menu"
          testID="board-menu"
        >
          <MoreIcon color={theme.text} />
        </Pressable>
        <Pressable
          onPress={openBoards}
          style={[styles.switcher, { backgroundColor: k.tab, borderColor: theme.chipBorder }]}
          accessibilityRole="button"
          accessibilityLabel={`Board: ${summary?.board.name ?? 'default'}`}
          testID="board-switcher"
        >
          <Text style={[styles.switcherText, { color: k.tabText }]}>{summary?.board.name ?? 'default'}</Text>
          <ChevronDownIcon color={k.tabText} />
        </Pressable>
      </View>
      <ConnectionBanner />
      {current && <LaneTabs lanes={lanes} selected={current} alert={alert} onSelect={selectLane} />}
      {current && !unavailable && (
        <Text style={[styles.hint, { color: k.noteInfo }]} testID="lane-hint">
          {laneHintFor(current, live)}
        </Text>
      )}
      {unavailable ? (
        <View style={styles.unavailable} testID="kanban-unavailable">
          <Text style={[styles.unavailableTitle, { color: theme.text }]}>Kanban unavailable</Text>
          <Text style={[styles.unavailableText, { color: k.noteInfo }]}>{ERROR_COPY.native_kanban_unavailable} The board comes back when Hermes answers again.</Text>
        </View>
      ) : error ? (
        <Text style={[styles.error, { color: theme.danger }]}>{error}</Text>
      ) : null}
      {unavailable ? null : !cards ? (
        !error && <ActivityIndicator style={styles.pad} color={theme.textDim} />
      ) : (
        <FlatList
          data={cards}
          keyExtractor={(t) => t.id}
          renderItem={({ item }) => (
            <TaskCard
              task={item}
              now={at}
              lease={item.lane === 'running' && active?.taskId === item.id ? { holder: active.holder, laneName: active.laneName, lastAliveAt: active.lastAliveAt } : null}
              onPress={() => router.push({ pathname: '/kanban/[id]', params: { id: item.id } })}
            />
          )}
          contentContainerStyle={styles.list}
          ItemSeparatorComponent={() => <View style={styles.gap} />}
          ListEmptyComponent={
            <Text style={[styles.empty, { color: k.noteInfo }]} testID="lane-empty">
              No tasks in {laneLabel(current!)}
            </Text>
          }
          ListFooterComponent={
            page?.next ? (
              <Pressable onPress={loadMore} accessibilityRole="button" style={styles.more} testID="load-more">
                {loadingMore ? <ActivityIndicator color={theme.textDim} /> : <Text style={{ color: k.link, fontSize: 15, ...font('500') }}>Load more</Text>}
              </Pressable>
            ) : undefined
          }
        />
      )}
      <Pressable
        onPress={() => setCreating(true)}
        style={[styles.fab, { backgroundColor: k.primary, bottom: 28 + insets.bottom }, accentGlow(theme)]}
        accessibilityRole="button"
        testID="new-task"
      >
        <Text style={[styles.fabText, { color: k.onPrimary }]}>New task</Text>
      </Pressable>
      <Sheet visible={boardsOpen} title="Boards" onClose={() => setBoardsOpen(false)}>
        {(boards ?? (summary ? [summary.board] : [])).map((b) => (
          <View key={b.id} style={[styles.boardRow, { borderTopColor: theme.border }]}>
            <Text style={{ color: theme.text, fontSize: 16, flex: 1, ...font('400') }}>{b.name}</Text>
            {b.id === (summary?.board.id ?? 'default') && <Text style={{ color: k.link, fontSize: 14, ...font('400') }}>Current</Text>}
          </View>
        ))}
      </Sheet>
      <Sheet visible={menuOpen} title="Board" onClose={() => setMenuOpen(false)}>
        <Pressable
          onPress={() => {
            setMenuOpen(false);
            router.push('/kanban/dispatcher');
          }}
          style={[styles.boardRow, { borderTopColor: theme.border }]}
          accessibilityRole="button"
          testID="open-dispatcher"
        >
          <View style={{ flex: 1 }}>
            <Text style={{ color: theme.text, fontSize: 16, ...font('400') }}>Dispatcher</Text>
            <Text style={{ color: k.noteInfo, fontSize: 13, marginTop: 2, ...font('400') }}>{dispatchSummary(dispatch.status, dispatch.notHere, live)}</Text>
          </View>
          <Text style={{ color: k.link, fontSize: 16, ...font('400') }}>›</Text>
        </Pressable>
      </Sheet>
      <NewTaskSheet
        visible={creating}
        dispatch={dispatch.status}
        onClose={() => setCreating(false)}
        onCreate={async (title, opts) => {
          const t = await api.create(title, 'triage', opts);
          setCreating(false);
          selectLane(t.lane);
          void load();
        }}
      />
    </View>
  );
}

/** One line for the board menu: on / why it's off / leader offline. */
function dispatchSummary(s: DispatchStatus | null, notHere: boolean, live: ReturnType<typeof dispatchLive>): string {
  if (notHere) return 'Only on the default profile';
  if (!s) return 'Status unavailable';
  if (live === 'live') return 'On';
  if (live === 'leader_offline') return 'On, leader offline';
  return reasonCopy(s.reason) ?? 'Off';
}

type CreateOpts = { assignee?: string | null; workspace?: string | null };

function NewTaskSheet({
  visible,
  dispatch,
  onClose,
  onCreate,
}: {
  visible: boolean;
  dispatch: DispatchStatus | null;
  onClose: () => void;
  onCreate: (title: string, opts: CreateOpts) => Promise<void>;
}) {
  const theme = useTheme();
  const k = theme.kanban;
  const { reportError, health } = useApp();
  // R5: opting into dispatch is an admin's decision; a non-admin device doesn't get the toggle.
  const mayDispatch = mayDecideDispatch(health);
  const [title, setTitle] = useState('');
  const [kd, setKd] = useState(false);
  const [workspace, setWorkspace] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const repos = dispatch?.allowlist.repos ?? [];
  const wsWarning = kd ? workspaceWarning(workspace, dispatch) : null;
  const submit = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onCreate(title, kd && mayDispatch ? { assignee: DISPATCH_ASSIGNEE, workspace } : {});
      setTitle('');
      setKd(false);
      setWorkspace('');
    } catch (e) {
      reportError(e);
      setError(errorCopy(e, 'Couldn’t create the task'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet visible={visible} title="New task" onClose={onClose}>
      <View style={styles.sheetBody}>
        <TextInput
          value={title}
          onChangeText={setTitle}
          placeholder="Task title"
          placeholderTextColor={k.noteInfo}
          maxLength={200}
          autoFocus
          onSubmitEditing={submit}
          style={[styles.input, { backgroundColor: k.input, borderColor: theme.border, color: theme.text }]}
          testID="new-task-title"
        />
        {mayDispatch && (
          <View style={styles.toggleRow}>
            <View style={{ flex: 1 }}>
              <Text style={{ color: theme.text, fontSize: 15, ...font('400') }}>Let the dispatcher do it</Text>
              <Text style={{ color: k.noteInfo, fontSize: 12, marginTop: 2, ...font('400') }}>Assigns @kd. It’s dispatched once you move it to Ready.</Text>
            </View>
            <Switch value={kd} onValueChange={setKd} accessibilityLabel="Let the dispatcher do it" testID="new-task-kd" />
          </View>
        )}
        {kd && mayDispatch && (
          <View style={{ gap: 8 }} testID="new-task-workspace-section">
            <Text style={{ color: k.noteInfo, fontSize: 13, ...font('400') }}>Workspace</Text>
            {repos.length > 0 && (
              <View style={styles.chips}>
                {repos.map((r) => {
                  const on = workspace.trim() === r.name;
                  return (
                    <Pressable
                      key={r.name}
                      onPress={() => setWorkspace(r.name)}
                      style={[styles.chip, { backgroundColor: on ? k.tabActive : k.tab, borderColor: on ? k.tabActive : theme.chipBorder }]}
                      accessibilityRole="button"
                      accessibilityState={{ selected: on }}
                      testID={`workspace-${r.name}`}
                    >
                      <Text style={{ color: on ? k.tabActiveText : k.tabText, fontSize: 14, ...font('500') }}>{r.name}</Text>
                    </Pressable>
                  );
                })}
              </View>
            )}
            <TextInput
              value={workspace}
              onChangeText={setWorkspace}
              placeholder={repos.length ? 'Or type a workspace' : 'Workspace'}
              placeholderTextColor={k.noteInfo}
              maxLength={200}
              autoCapitalize="none"
              autoCorrect={false}
              style={[styles.input, { backgroundColor: k.input, borderColor: theme.border, color: theme.text }]}
              testID="new-task-workspace"
            />
            {wsWarning && (
              <Text style={{ color: k.noteWarn, fontSize: 13, ...font('400') }} testID="workspace-warning">
                {wsWarning}
              </Text>
            )}
          </View>
        )}
        <Text style={{ color: k.noteInfo, fontSize: 13, ...font('400') }}>Goes to Triage.</Text>
        {error && <Text style={{ color: theme.danger, fontSize: 13, ...font('400') }}>{error}</Text>}
        <Pressable
          onPress={submit}
          disabled={!title.trim() || busy}
          style={[styles.primary, { backgroundColor: k.primary, opacity: !title.trim() || busy ? 0.5 : 1 }]}
          accessibilityRole="button"
          testID="new-task-create"
        >
          <Text style={{ color: k.onPrimary, fontSize: 16, ...font('600') }}>Create</Text>
        </Pressable>
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  pad: { padding: 20 },
  header: { paddingRight: 20, paddingBottom: 8, paddingLeft: 8, flexDirection: 'row', alignItems: 'center', gap: 4 },
  menu: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
  title: { flex: 1, ...typography.title },
  switcher: { height: 42, borderWidth: 1, paddingLeft: 16, paddingRight: 12, borderRadius: 21, flexDirection: 'row', alignItems: 'center', gap: 6 },
  switcherText: { fontSize: 15, ...font('500') },
  hint: { paddingHorizontal: 20, paddingBottom: 10, fontSize: 13, lineHeight: 18, ...font('400') },
  error: { paddingHorizontal: 20, paddingBottom: 8, fontSize: 13, ...font('400') },
  list: { paddingHorizontal: 20, paddingBottom: 110 },
  gap: { height: 12 },
  empty: { paddingVertical: 24, textAlign: 'center', fontSize: 15, ...font('400') },
  more: { paddingVertical: 16, alignItems: 'center' },
  fab: { position: 'absolute', right: 20, height: sizes.composer, paddingHorizontal: 24, borderRadius: radii.composer, alignItems: 'center', justifyContent: 'center' },
  fabText: { fontSize: 16, ...font('600') },
  boardRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 15, borderTopWidth: StyleSheet.hairlineWidth },
  sheetBody: { paddingHorizontal: 16, paddingTop: 4, gap: 10 },
  input: { height: sizes.input, borderRadius: radii.input, borderWidth: 1, paddingHorizontal: 16, fontSize: 15, ...font('400') },
  toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { height: sizes.chip, borderWidth: 1, paddingHorizontal: 16, borderRadius: radii.chip, alignItems: 'center', justifyContent: 'center' },
  unavailable: { paddingHorizontal: 16, paddingVertical: 32, gap: 6, alignItems: 'center' },
  unavailableTitle: { ...typography.heading, fontSize: 18 },
  unavailableText: { fontSize: 14, lineHeight: 20, textAlign: 'center', ...font('400') },
  primary: { height: sizes.composer, borderRadius: radii.composer, alignItems: 'center', justifyContent: 'center' },
});

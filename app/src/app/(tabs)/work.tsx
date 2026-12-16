/**
 * RD Work tab (C1, wireframe C1-Work): Inbox + Scheduled + Kanban + background runs
 * in one place. Source chips All · Inbox n · Runs n · Jobs n · Board; under All,
 * Needs you (approvals, compact ApprovalCard → "Review" opens the chat; blocked
 * tasks) always comes first, then Running, Inbox, Up next (today's jobs with inline
 * on/off switches), Board lane counts.
 *
 * Data: Pulse (B1, shared poller) for needs-you/running/counts; GET /jobs for the
 * timeline and the Jobs count; GET /notifications for the Inbox rows (B5 unread);
 * GET /kanban/boards/default for lane counts (hidden when kanban isn't configured).
 * Without /pulse: inbox approval items, /runs?active=1 and the Blocked lane instead.
 */
import { router, useFocusEffect, useNavigation, type Href } from 'expo-router';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { InboxCard } from '@/components/inbox/InboxCard';
import { useInboxClient } from '@/components/inbox/useInboxClient';
import { RimEdge } from '@/components/glass';
import { font, radii, typography, useTheme } from '@/components/theme';
import { FilterChips, type Chip } from '@/components/work/FilterChips';
import {
  chipCounts,
  inboxRows,
  jobsFromPulse,
  laneTiles,
  needsYou,
  runningRows,
  sectionsFor,
  type WorkFilter,
} from '@/components/work/model';
import {
  BoardTiles,
  EmptyLine,
  ErrorLine,
  JobRows,
  MoreRow,
  NeedsYouRows,
  RunningRows,
  Section,
  SectionHead,
  Snackbar,
} from '@/components/work/Sections';
import { ApiError } from '@/lib/api';
import { useApp } from '@/lib/AppContext';
import { ChatListApi, useActiveRuns } from '@/lib/chatlist';
import { isPendingApproval, pendingFor, replaceItem, targetFor, type InboxItem, type InboxList, type PendingApproval } from '@/lib/inbox';
import { applyToggles, jobsForDay, laterJobs, setJobOn, useJobsApi, type Job } from '@/lib/jobs';
import { useKanbanApi, type BoardSummary, type KanbanTask } from '@/lib/kanban';
import { isKanbanUnavailable } from '@/lib/kanbanDispatch';
import { usePulse } from '@/lib/pulse';

/** No kanban on this box (503 native_kanban_unavailable, or a bridge without the route). */
const boardMissing = (e: unknown) =>
  isKanbanUnavailable(e) || (e instanceof ApiError && (e.status === 404 || e.status === 405 || e.status === 501 || e.status === 503));

/** Epoch seconds, refreshed every `ms` while `active` (elapsed times, today's date). */
function useTick(active: boolean, ms: number): number {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now() / 1000);
    const first = setTimeout(tick, 0); // catch up after an idle stretch
    const t = setInterval(tick, ms);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [active, ms]);
  return now;
}

export default function WorkScreen() {
  const theme = useTheme();
  const navigation = useNavigation();
  const { client, conn, reportError } = useApp();
  const online = conn === 'ok';
  const inboxClient = useInboxClient();
  const jobsApi = useJobsApi();
  const kanbanApi = useKanbanApi();

  useLayoutEffect(() => {
    navigation.setOptions?.({ headerShown: false });
  }, [navigation]);

  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  const live = focused && online;
  const { pulse, unsupported, refresh: refreshPulse } = usePulse(live, { cap: 10 });
  const chatApi = useMemo(() => (client ? new ChatListApi(client) : null), [client]);
  const { runs: activeRuns, refresh: refreshRuns } = useActiveRuns(chatApi, live && unsupported);

  const [filter, setFilter] = useState<WorkFilter>('all');
  const [inbox, setInbox] = useState<InboxList | null>(null);
  const [inboxError, setInboxError] = useState(false);
  const [boardError, setBoardError] = useState(false);
  /** Fallback (no /pulse): the command of each pending approval, by approval_id. */
  const [details, setDetails] = useState<Record<string, PendingApproval>>({});
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [jobsError, setJobsError] = useState(false);
  const [board, setBoard] = useState<BoardSummary | null>(null);
  const [boardAvailable, setBoardAvailable] = useState(true);
  const [blockedTasks, setBlockedTasks] = useState<KanbanTask[] | null>(null);
  const [toggling, setToggling] = useState<Record<string, boolean>>({});
  const [snack, setSnack] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const hideSnack = useCallback(() => setSnack(null), []);
  const nowSec = useTick(live, 15_000);

  const loadInbox = useCallback(async () => {
    if (!inboxClient) return;
    try {
      setInbox(await inboxClient.list(50));
      setInboxError(false);
    } catch (e) {
      reportError(e);
      setInboxError(true);
    }
  }, [inboxClient, reportError]);

  const loadJobs = useCallback(async () => {
    if (!jobsApi) return;
    try {
      setJobs(await jobsApi.list());
      setJobsError(false);
    } catch (e) {
      reportError(e);
      setJobsError(true);
    }
  }, [jobsApi, reportError]);

  const loadBoard = useCallback(async () => {
    if (!kanbanApi) return;
    try {
      const b = await kanbanApi.board();
      setBoard(b);
      setBoardAvailable(true);
      setBoardError(false);
    } catch (e) {
      if (boardMissing(e)) {
        setBoardAvailable(false);
        setBoard(null);
      } else {
        reportError(e);
        setBoardError(true);
      }
    }
  }, [kanbanApi, reportError]);

  const loadAll = useCallback(async () => {
    await Promise.all([loadInbox(), loadJobs(), loadBoard()]);
  }, [loadInbox, loadJobs, loadBoard]);

  useFocusEffect(
    useCallback(() => {
      if (!online) return;
      void loadAll();
      // Back from a chat ("Review"): drop an approval answered there without waiting for the next poll.
      void refreshPulse();
    }, [online, loadAll, refreshPulse]),
  );

  // New notifications (Pulse unread moved): refresh the Inbox rows.
  const unreadNow = pulse?.counts.unread ?? null;
  const lastUnread = useRef<number | null>(null);
  useEffect(() => {
    if (unreadNow === null || lastUnread.current === unreadNow) return;
    const first = lastUnread.current === null;
    lastUnread.current = unreadNow;
    if (!first) void loadInbox();
  }, [unreadNow, loadInbox]);

  // Without /pulse: the Blocked lane's needs-you tasks.
  const needsBlockedLane = unsupported && boardAvailable && (board?.blocked.needsYou ?? 0) > 0;
  useEffect(() => {
    if (!needsBlockedLane || !kanbanApi) return;
    let alive = true;
    kanbanApi.lane('blocked', { limit: 20 }).then(
      (p) => alive && setBlockedTasks(p.items),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [needsBlockedLane, kanbanApi, board]);

  // Without /pulse: fetch what each pending approval asks (the compact row shows the command).
  const pendingKey = unsupported && inbox ? inbox.items.filter((i) => isPendingApproval(i)).map((i) => `${i.sessionId}/${i.runId}/${i.approvalId}`).slice(0, 5).join(',') : '';
  useEffect(() => {
    if (!pendingKey || !inboxClient || !online) return;
    let alive = true;
    for (const k of pendingKey.split(',')) {
      const [sid, rid, aid] = k.split('/');
      if (!sid || !rid || !aid || sid === 'null' || rid === 'null' || aid === 'null') continue;
      inboxClient.pendingApprovals(sid, rid).then(
        (list) => {
          const p = pendingFor({ approvalId: aid }, list);
          if (alive && p) setDetails((d) => ({ ...d, [aid]: p }));
        },
        () => undefined,
      );
    }
    return () => {
      alive = false;
    };
  }, [pendingKey, inboxClient, online]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await Promise.all([refreshPulse(), unsupported ? refreshRuns() : Promise.resolve(), loadAll()]);
    setRefreshing(false);
  }, [refreshPulse, refreshRuns, unsupported, loadAll]);

  // The Up-next switch: optimistic, rolled back with a snackbar when the bridge says no.
  const toggle = useCallback(
    (job: Job, on: boolean) => {
      if (!jobsApi || job.id in toggling) return;
      setToggling((t) => ({ ...t, [job.id]: on }));
      setJobOn(jobsApi, job, on).then(
        (fresh) => {
          setJobs((list) => (list ? list.map((j) => (j.id === fresh.id ? fresh : j)) : list));
          setToggling(({ [job.id]: _done, ...rest }) => rest);
          void refreshPulse();
        },
        (e: unknown) => {
          if (!(e instanceof ApiError && e.code === 'network')) reportError(e);
          setToggling(({ [job.id]: _done, ...rest }) => rest);
          setSnack(`Couldn’t ${on ? 'turn on' : 'pause'} “${job.name}”. ${e instanceof ApiError && e.code === 'network' ? 'Check the connection and try again.' : 'Try again.'}`);
        },
      );
    },
    [jobsApi, toggling, reportError, refreshPulse],
  );

  const shownJobs = useMemo(() => {
    const base = jobs ?? (jobsError ? jobsFromPulse(pulse) : null);
    return base ? applyToggles(base, toggling) : null;
  }, [jobs, jobsError, pulse, toggling]);
  const nowMs = nowSec * 1000;
  const today = useMemo(() => (shownJobs ? jobsForDay(shownJobs, nowMs) : []), [shownJobs, nowMs]);
  const later = useMemo(() => (shownJobs ? laterJobs(shownJobs, nowMs) : []), [shownJobs, nowMs]);

  // The Board chip goes away when the box turns out to have no kanban: fall back to All.
  const view: WorkFilter = filter === 'board' && !boardAvailable ? 'all' : filter;
  const needs = needsYou(pulse, inbox, needsBlockedLane ? blockedTasks : null, nowSec, details);
  const runs = runningRows(pulse, activeRuns);
  // Runs are known once Pulse answered, or (older bridge) the /runs fallback is live.
  const runsKnown = !!pulse || (unsupported && online);
  const counts = chipCounts(pulse, inbox, runs, shownJobs, runsKnown);
  const inboxList = inboxRows(inbox, view);
  const tiles = laneTiles(board);
  const sections = sectionsFor(view, boardAvailable);
  const offlineText = (what: string) => `${what} when your box is reachable.`;

  const chips: Chip<WorkFilter>[] = [
    { key: 'all', label: 'All' },
    { key: 'inbox', label: 'Inbox', count: counts.inbox, a11y: counts.inbox !== null ? `Inbox, ${counts.inbox} unread` : 'Inbox' },
    { key: 'runs', label: 'Runs', count: counts.runs, a11y: counts.runs !== null ? `Runs, ${counts.runs} running` : 'Runs' },
    { key: 'jobs', label: 'Jobs', count: counts.jobs, a11y: counts.jobs !== null ? `Jobs, ${counts.jobs}` : 'Jobs' },
    ...(boardAvailable ? [{ key: 'board' as const, label: 'Board' }] : []),
  ];

  const openInbox = (item: InboxItem) => {
    if (item.readAt === null && inboxClient) {
      markReadLocally(item);
      inboxClient.markRead(item.eventId).catch(() => {});
    }
    router.push(targetFor(item) as Href);
  };

  const markReadLocally = (item: InboxItem) =>
    setInbox((l) => (l ? { ...l, items: replaceItem(l.items, { ...item, readAt: Date.now() / 1000 }), unread: l.unread !== null ? Math.max(0, l.unread - 1) : null } : l));

  const render = (s: (typeof sections)[number]) => {
    switch (s) {
      case 'needs':
        if (needs.approvals.length + needs.blocked.length === 0) return null;
        return (
          <Section key={s} testID="work-section-needs">
            <SectionHead title="Needs you" />
            <NeedsYouRows approvals={needs.approvals} blocked={needs.blocked} />
          </Section>
        );
      case 'blocked':
        if (needs.blocked.length === 0) return null;
        return (
          <Section key={s} testID="work-section-blocked">
            <SectionHead title="Needs you" />
            <NeedsYouRows approvals={[]} blocked={needs.blocked} />
          </Section>
        );
      case 'running':
        if (runs.length === 0 && view === 'all') return null;
        return (
          <Section key={s} testID="work-section-running">
            <SectionHead title="Running" />
            {runs.length ? (
              <RunningRows runs={runs} nowSec={nowSec} />
            ) : !online ? (
              <EmptyLine text={offlineText('Runs show')} testID="work-running-offline" />
            ) : !runsKnown ? (
              <EmptyLine text="Loading runs…" testID="work-running-loading" />
            ) : (
              <EmptyLine text="Nothing is running." />
            )}
          </Section>
        );
      case 'inbox':
        return (
          <Section key={s} testID="work-section-inbox">
            <SectionHead title="Inbox" />
            {/* The screen's one glowing edge (glass board G2): the Inbox panel. */}
            <RimEdge radius={radii.card} contentStyle={styles.inboxPanel}>
              {inbox === null ? (
                inboxError && online ? (
                  <ErrorLine text="Couldn’t load the Inbox." onRetry={() => void loadInbox()} testID="work-inbox-error" />
                ) : (
                  <EmptyLine text={online ? 'Loading the Inbox…' : offlineText('The Inbox loads')} testID="work-inbox-loading" />
                )
              ) : inboxList.length === 0 ? (
                <EmptyLine text={view === 'inbox' ? 'Your Inbox is empty.' : 'Nothing new.'} />
              ) : null}
              <View style={[styles.cards, inboxList.length > 0 && styles.cardsFilled]}>
                {inboxList.map((item) => (
                  <InboxCard
                    key={item.eventId}
                    item={item}
                    onPress={() => openInbox(item)}
                    onOpenChat={item.sessionId ? () => router.push({ pathname: '/session/[id]', params: { id: item.sessionId! } }) : undefined}
                    onAnswered={() => {
                      if (item.readAt === null) {
                        markReadLocally(item);
                        inboxClient?.markRead(item.eventId).catch(() => {});
                      }
                      void refreshPulse();
                    }}
                  />
                ))}
              </View>
              <MoreRow label="All notifications" onPress={() => router.push('/inbox')} testID="work-inbox" />
            </RimEdge>
          </Section>
        );
      case 'upnext':
        return (
          <Section key={s} testID="work-section-upnext">
            <SectionHead title="Up next" />
            {shownJobs === null ? (
              jobsError && online ? (
                <ErrorLine text="Couldn’t load jobs." onRetry={() => void loadJobs()} testID="work-jobs-error" />
              ) : (
                <EmptyLine text={online ? 'Loading jobs…' : offlineText('Jobs load')} testID="work-jobs-loading" />
              )
            ) : today.length ? (
              <JobRows jobs={today} onToggle={toggle} busy={toggling} testID="work-upnext" />
            ) : (
              <EmptyLine text="No jobs scheduled for the rest of today." testID="work-upnext-empty" />
            )}
            {view === 'all' ? <MoreRow label="All jobs" onPress={() => router.push('/jobs')} testID="work-jobs" /> : null}
          </Section>
        );
      case 'later':
        if (shownJobs === null) return null;
        return (
          <Section key={s} testID="work-section-later">
            <SectionHead title="Later" />
            {later.length ? <JobRows jobs={later} onToggle={toggle} busy={toggling} showDay testID="work-later" /> : <EmptyLine text="No other jobs." />}
            <MoreRow label="All jobs" onPress={() => router.push('/jobs')} testID="work-jobs" />
          </Section>
        );
      case 'board':
        // /kanban stays reachable (it works offline from its own cache) whatever the summary's state.
        return (
          <Section key={s} testID="work-section-board">
            <SectionHead title="Board" action={{ label: 'Open board', onPress: () => router.push('/kanban'), testID: 'work-kanban' }} />
            {board ? (
              <BoardTiles tiles={tiles} />
            ) : boardError && online ? (
              <ErrorLine text="Couldn’t load the board." onRetry={() => void loadBoard()} testID="work-board-error" />
            ) : (
              <EmptyLine text={online ? 'Loading the board…' : offlineText('Lane counts load')} testID="work-board-loading" />
            )}
          </Section>
        );
    }
  };

  return (
    <SafeAreaView edges={['top']} style={styles.flex} testID="work-screen">
      <View style={styles.header}>
        <Text style={[styles.h1, { color: theme.text }]} accessibilityRole="header">
          Work
        </Text>
        <Pressable
          onPress={() => router.push('/jobs/new')}
          accessibilityRole="button"
          accessibilityLabel="New job"
          testID="work-new-job"
          hitSlop={{ top: 4, bottom: 4 }} // 42dp pill (glass board G2), 50dp to touch
          style={({ pressed }) => [styles.newJob, { borderColor: theme.chipBorder, backgroundColor: pressed ? theme.surfaceAlt : theme.surface }]}
        >
          <Text style={[styles.newJobText, { color: theme.text }]}>+ New job</Text>
        </Pressable>
      </View>
      <ConnectionBanner />
      <View>
        <FilterChips chips={chips} value={view} onChange={setFilter} testIDPrefix="work-chip" />
      </View>
      <ScrollView
        testID="work-scroll"
        style={styles.flex}
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void onRefresh()} tintColor={theme.textDim} />}
      >
        {unsupported && view === 'all' ? (
          <Text style={[styles.hint, { color: theme.textDim }]} testID="work-old-bridge">
            Update the bridge for live run steps and one-tap approvals here.
          </Text>
        ) : null}
        {sections.map(render)}
      </ScrollView>
      <Snackbar message={snack} onHide={hideSnack} />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingTop: 22, paddingBottom: 6 },
  h1: { ...typography.title },
  newJob: { height: 42, borderRadius: 21, borderWidth: 1, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
  newJobText: { fontSize: 15, ...font('500') },
  content: { paddingTop: 10, paddingBottom: 32 },
  inboxPanel: { paddingHorizontal: 16, paddingVertical: 4 },
  cards: { gap: 10 },
  cardsFilled: { paddingTop: 12, paddingBottom: 4 },
  hint: { ...typography.meta, paddingHorizontal: 20, marginBottom: 12 },
});

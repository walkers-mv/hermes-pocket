/**
 * Kanban task detail (docs/design/kanban-spec.md §3; API docs/design/kanban-api.md).
 * Note, meta, links, runs ("Log" only when a Hermes session is attached, opened
 * in the existing read-only run-log viewer), the pending question with
 * Approve/Deny, the append-only comments and a pinned composer. Lane changes:
 * the "Move to" chips (Blocked asks for an optional question; no Running chip:
 * only the dispatcher moves a card there, v2.7 P3).
 * Dispatcher (§6): Lease + Branch meta from the detail's `dispatch.lease`, Timeline
 * for native runs, Stop while a lease is live (confirmed first), and on a gate the
 * kind chip, merge params and what Approve does next.
 * Polls every POLL_MS while focused; approve/deny/comment/move are optimistic and
 * reconcile on the next poll.
 */
import { Redirect, router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { ArrowUpIcon, BackIcon, LanePill } from '@/components/KanbanParts';
import { Sheet } from '@/components/Sheet';
import { font, radii, sizes, typography, useTheme } from '@/components/theme';
import { accentGlow } from '@/components/work/FilterChips';
import { useApp } from '@/lib/AppContext';
import { formatWhen } from '@/lib/jobs';
import {
  decisionPatch,
  hasTimeline,
  isAlreadyAnswered,
  isLiveLease,
  laneLabel,
  LANES,
  movePatch,
  overlayStore,
  POLL_MS,
  useKanbanApi,
  useOverlayVersion,
  type Decision,
  type LaneId,
  type TaskComment,
  type TaskDetail,
} from '@/lib/kanban';
import {
  claimedLine,
  DENY_COPY,
  ERROR_COPY,
  errorCopy,
  gateLabel,
  heartbeatLine,
  isDispatchTask,
  leaseLine,
  mayDecideDispatch,
  mergeParams,
  mergePolicy,
  nextStepCopy,
  useDispatchStatus,
} from '@/lib/kanbanDispatch';
import { ApiError } from '@/lib/api';
import { relativeTime } from '@/lib/time';

let localSeq = 0;

export default function KanbanTaskScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const k = theme.kanban;
  const insets = useSafeAreaInsets();
  const { reportError, health } = useApp();
  const api = useKanbanApi();
  useOverlayVersion();

  const [fetched, setFetched] = useState<TaskDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [blocking, setBlocking] = useState(false);
  const [question, setQuestion] = useState('');
  const [stopping, setStopping] = useState(false);
  const [focused, setFocused] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const dispatch = useDispatchStatus(api, focused);
  /** Start tick of the newest poll whose answer is on screen. */
  const appliedRef = useRef(0);

  const load = useCallback(async () => {
    if (!api || !id) return;
    const started = overlayStore.pollStarted();
    try {
      const d = await api.task(id);
      // Polls can answer out of order (5 s interval vs the reload after a write): an older answer never replaces a newer one.
      if (started < appliedRef.current) return;
      appliedRef.current = started;
      setFetched(d);
      setNow(Date.now());
      overlayStore.reconcile(started);
      setError(null);
    } catch (e) {
      reportError(e);
      setError(e instanceof Error ? e.message : 'Couldn’t load this task');
    }
  }, [api, id, reportError]);

  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      void load();
      const t = setInterval(() => void load(), POLL_MS);
      return () => {
        clearInterval(t);
        setFocused(false);
      };
    }, [load]),
  );


  if (!api) return <Redirect href="/pair" />;

  const task = fetched ? overlayStore.apply(fetched) : null;

  const run = async (what: () => Promise<unknown>, failMsg: string) => {
    setNotice(null);
    try {
      await what();
    } catch (e) {
      reportError(e);
      const code = e instanceof ApiError ? e.serverCode : null;
      setNotice(code && ERROR_COPY[code] ? ERROR_COPY[code] : isAlreadyAnswered(e) ? 'Already answered — showing the latest.' : errorCopy(e, failMsg));
    }
    void load();
  };

  const decide = (d: Decision) => {
    if (!fetched) return;
    void run(() => overlayStore.mutate(fetched, { patch: decisionPatch(d) }, () => api.decide(fetched.id, d)), 'Couldn’t send that answer');
  };

  const move = (lane: LaneId, q?: string) => {
    if (!fetched) return;
    void run(() => overlayStore.mutate(fetched, { patch: movePatch(lane, q) }, () => api.move(fetched.id, lane, q)), 'Couldn’t move the task');
  };

  const send = () => {
    const body = draft.trim();
    if (!fetched || !body) return;
    setDraft('');
    const pending: TaskComment = { id: `local-${++localSeq}`, author: '', authorKind: 'user', kind: 'comment', body, createdAt: Date.now() / 1000, pending: true };
    void run(() => overlayStore.mutate(fetched, { comment: pending }, () => api.comment(fetched.id, body)), 'Couldn’t post the comment');
  };

  const stop = () => {
    if (!fetched) return;
    setStopping(false);
    void run(async () => {
      await api.stop(fetched.id);
      await dispatch.reload();
    }, 'Couldn’t stop it');
  };

  const needsYou = task?.lane === 'blocked' && task.question;
  const lease = task?.dispatch?.lease ?? null;
  const active = task && dispatch.status?.active?.taskId === task.id ? dispatch.status.active : null;
  // A lease is live if the detail's lease says so, or the dispatcher's status names this task as active.
  const live = isLiveLease(lease) || active !== null;
  const stopRequested = (isLiveLease(lease) && lease.cancelRequested) || active?.cancelRequested === true;
  const claimed = isLiveLease(lease) ? claimedLine(lease.holder, lease.laneName) : active ? claimedLine(active.holder, active.laneName) : null;
  // Ages use the newer of the two polls (detail, dispatcher status).
  const hb = live ? heartbeatLine(isLiveLease(lease) ? lease.lastAliveAt : (active?.lastAliveAt ?? null), Math.max(now, dispatch.loadedAt)) : null;
  const gate = needsYou && task?.dispatch?.gate?.status === 'pending' ? task.dispatch.gate : null;
  // R5: a dispatch task's Ready, questions and gates are an admin's (the bridge enforces it).
  const adminOnly = !!task && isDispatchTask(task, gate) && !mayDecideDispatch(health);
  const policy = gate ? mergePolicy(dispatch.status, typeof gate.params.repo === 'string' ? gate.params.repo : null) : null;

  return (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.flex}>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={[styles.header, { paddingTop: 28 + insets.top }]}>
        <Pressable onPress={() => router.back()} style={styles.back} accessibilityRole="button" accessibilityLabel="Back" testID="kanban-back">
          <BackIcon color={theme.text} />
        </Pressable>
        <Text style={[styles.boardName, { color: k.noteInfo }]} numberOfLines={1}>
          {task ? `${task.board} board` : ''}
        </Text>
        {task && <LanePill lane={task.lane} />}
      </View>
      <ConnectionBanner />
      {!task ? (
        error ? (
          <Text style={[styles.pad, { color: theme.danger }]}>{error}</Text>
        ) : (
          <ActivityIndicator style={styles.pad} color={theme.textDim} />
        )
      ) : (
        <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled" testID="task-body">
          <Text style={[styles.h1, { color: theme.text }]} accessibilityRole="header">
            {task.title}
          </Text>
          {error && <Text style={{ color: theme.danger, fontSize: 13, ...font('400') }}>{error}</Text>}
          {notice && (
            <Text style={{ color: k.noteWarn, fontSize: 13, ...font('400') }} testID="task-notice">
              {notice}
            </Text>
          )}
          {task.note ? (
            <Text style={[styles.note, { color: task.noteKind === 'warn' ? k.noteWarn : task.noteKind === 'heartbeat' ? k.noteLive : k.noteInfo }]}>{task.note}</Text>
          ) : null}
          {live && (claimed || hb) ? (
            <Text style={{ fontSize: 13, color: hb?.stale ? k.noteWarn : k.noteInfo, ...font('400') }} testID="lease-live-line">
              {[claimed, hb?.text].filter(Boolean).join(' · ')}
            </Text>
          ) : null}
          {live ? (
            <Pressable
              onPress={() => setStopping(true)}
              disabled={stopRequested}
              style={[styles.stop, { borderColor: k.noteWarn, opacity: stopRequested ? 0.5 : 1 }]}
              accessibilityRole="button"
              testID="stop-lease"
            >
              <Text style={[styles.btnText, { color: k.noteWarn }]}>{stopRequested ? 'Stop requested' : 'Stop'}</Text>
            </Pressable>
          ) : null}

          {needsYou ? (
            <View style={[styles.needs, { backgroundColor: k.needsBg, borderColor: k.needsBorder }]} testID="needs-you">
              <View style={styles.needsHead}>
                <Text style={[styles.needsLabel, { color: k.needsLabel }]}>Needs you</Text>
                {gate ? (
                  <View style={[styles.gateChip, { borderColor: k.needsBorder }]} testID="gate-chip">
                    <Text style={{ color: k.needsLabel, fontSize: 12, ...font('600') }}>{gateLabel(gate)}</Text>
                  </View>
                ) : null}
              </View>
              <Text style={[styles.question, { color: theme.text }]}>{task.question!.text}</Text>
              {gate && mergeParams(gate).length ? (
                <View style={styles.grid} testID="gate-params">
                  {mergeParams(gate).map((p) => (
                    <Meta key={p.label} label={p.label} value={p.value} />
                  ))}
                </View>
              ) : null}
              {adminOnly ? (
                <Text style={[styles.nextStep, { color: k.noteInfo }]} testID="decide-admin-only">
                  Only an admin device can answer this.
                </Text>
              ) : (
                <View style={styles.btnRow}>
                  <Pressable onPress={() => decide('approve')} style={[styles.approve, { backgroundColor: k.primary }, accentGlow(theme)]} accessibilityRole="button" testID="approve">
                    <Text style={[styles.btnText, { color: k.onPrimary }]}>Approve and unblock</Text>
                  </Pressable>
                  <Pressable onPress={() => decide('deny')} style={[styles.deny, { borderColor: k.primary }]} accessibilityRole="button" testID="deny">
                    <Text style={[styles.btnText, { color: k.link }]}>Deny</Text>
                  </Pressable>
                </View>
              )}
              {gate ? (
                <Text style={[styles.nextStep, { color: k.noteInfo }]} testID="gate-next">
                  {nextStepCopy(gate, policy)} {DENY_COPY}
                </Text>
              ) : null}
            </View>
          ) : null}

          <View style={styles.grid}>
            <Meta label="Assignee" value={task.assignee ?? 'Unassigned'} />
            {task.workspace ? <Meta label="Workspace" value={task.workspace} /> : null}
            <Meta label="Created" value={formatWhen(task.createdAt)} />
            {task.blockedAt ? <Meta label="Blocked" value={formatWhen(task.blockedAt)} /> : null}
            {lease ? <Meta label="Lease" value={leaseLine(lease)} /> : null}
            {lease?.branch ? <Meta label="Branch" value={lease.branch} /> : null}
          </View>

          <Section label="Move to">
            <View style={styles.chips}>
              {LANES.filter((l) => l.id !== task.lane && l.id !== 'running' && !(adminOnly && l.id === 'ready')).map((l) => (
                <Pressable
                  key={l.id}
                  onPress={() => (l.id === 'blocked' ? setBlocking(true) : move(l.id))}
                  style={[styles.chip, { backgroundColor: k.tab, borderColor: theme.chipBorder }]}
                  accessibilityRole="button"
                  accessibilityLabel={`Move to ${l.label}`}
                  testID={`move-${l.id}`}
                >
                  <Text style={{ color: k.tabText, fontSize: 14, ...font('500') }}>{l.label}</Text>
                </Pressable>
              ))}
            </View>
          </Section>

          <Section label="Links">
            {task.links.length === 0 ? (
              <Text style={[styles.emptyLine, { color: k.noteInfo }]}>No linked tasks.</Text>
            ) : (
              task.links.map((l) => (
                <Pressable
                  key={`${l.type}-${l.task.id}`}
                  onPress={() => router.push({ pathname: '/kanban/[id]', params: { id: l.task.id } })}
                  style={[styles.row, { backgroundColor: k.row, borderColor: k.cardBorder }]}
                  accessibilityRole="button"
                  testID={`link-${l.task.id}`}
                >
                  <Text style={[styles.rowType, { color: k.noteInfo }]}>{l.type === 'blocks' ? 'Blocks' : 'Depends on'}</Text>
                  <Text style={[styles.rowTitle, { color: theme.text }]} numberOfLines={1}>
                    {l.task.title}
                  </Text>
                  <Text style={[styles.rowMeta, { color: k.noteInfo }]}>{laneLabel(l.task.lane)}</Text>
                </Pressable>
              ))
            )}
          </Section>

          <Section label="Runs">
            {task.runs.length === 0 ? (
              <Text style={[styles.emptyLine, { color: k.noteInfo }]}>No runs yet.</Text>
            ) : (
              task.runs.map((r) => (
                <View key={r.id} style={[styles.row, { backgroundColor: k.row, borderColor: k.cardBorder }]} testID={`run-${r.id}`}>
                  <Text style={[styles.rowTitle, { color: theme.text }]} numberOfLines={1}>
                    {r.label}
                  </Text>
                  <Text style={[styles.rowMeta, { color: k.noteInfo }]}>{relativeTime(r.startedAt ?? r.createdAt, now)}</Text>
                  {r.logSessionId ? (
                    <Pressable
                      onPress={() => router.push({ pathname: '/jobs/[id]/runs/[sid]', params: { id: task.id, sid: r.logSessionId!, title: r.label } })}
                      accessibilityRole="link"
                      accessibilityLabel={`Log for ${r.label}`}
                      testID={`run-log-${r.id}`}
                    >
                      <Text style={[styles.log, { color: k.link }]}>Log</Text>
                    </Pressable>
                  ) : hasTimeline(r) ? (
                    <Pressable
                      onPress={() => router.push({ pathname: '/kanban/timeline', params: { id: task.id, runId: String(r.id), label: r.label } })}
                      accessibilityRole="link"
                      accessibilityLabel={`Timeline for ${r.label}`}
                      testID={`run-timeline-${r.id}`}
                    >
                      <Text style={[styles.log, { color: k.link }]}>Timeline</Text>
                    </Pressable>
                  ) : null}
                </View>
              ))
            )}
          </Section>

          <Section label="Comments">
            {task.commentsTruncated && <Text style={[styles.emptyLine, { color: k.noteInfo }]}>Older comments not shown.</Text>}
            {task.comments.length === 0 ? (
              <Text style={[styles.emptyLine, { color: k.noteInfo }]}>No comments yet.</Text>
            ) : (
              task.comments.map((c) => (
                <View key={String(c.id)} style={[styles.comment, { backgroundColor: k.row, borderColor: k.cardBorder, opacity: c.pending ? 0.6 : 1 }]} testID={`comment-${c.id}`}>
                  <Text style={[styles.commentHead, { color: k.noteInfo }]}>
                    {c.pending ? 'Sending…' : `${c.author || 'You'} · ${relativeTime(c.createdAt, now)}`}
                  </Text>
                  <Text style={[styles.commentBody, { color: theme.text, fontStyle: c.kind === 'decision' ? 'italic' : 'normal' }]}>{c.body}</Text>
                </View>
              ))
            )}
          </Section>
        </ScrollView>
      )}
      {task && (
        <View style={[styles.composer, { backgroundColor: k.composerBar, borderTopColor: k.composerBorder, paddingBottom: 24 + insets.bottom }]}>
          <TextInput
            value={draft}
            onChangeText={setDraft}
            placeholder="Add a comment"
            placeholderTextColor={k.noteInfo}
            accessibilityLabel="Add a comment"
            maxLength={4000}
            style={[styles.input, { backgroundColor: k.input, borderColor: theme.border, color: theme.text }]}
            testID="comment-input"
          />
          <Pressable
            onPress={send}
            disabled={!draft.trim()}
            style={[styles.send, { backgroundColor: k.primary, opacity: draft.trim() ? 1 : 0.5 }, draft.trim() ? accentGlow(theme) : null]}
            accessibilityRole="button"
            accessibilityLabel="Send comment"
            testID="comment-send"
          >
            <ArrowUpIcon color={k.onPrimary} />
          </Pressable>
        </View>
      )}
      <Sheet visible={blocking} title="Move to Blocked" onClose={() => setBlocking(false)}>
        <View style={styles.sheetBody}>
          <TextInput
            value={question}
            onChangeText={setQuestion}
            placeholder="Question for you to answer (optional)"
            placeholderTextColor={k.noteInfo}
            maxLength={1000}
            multiline
            style={[styles.qInput, { backgroundColor: k.input, borderColor: theme.border, color: theme.text }]}
            testID="block-question"
          />
          <Pressable
            onPress={() => {
              setBlocking(false);
              move('blocked', question);
              setQuestion('');
            }}
            style={[styles.approve, { backgroundColor: k.primary, flex: 0 }]}
            accessibilityRole="button"
            testID="block-confirm"
          >
            <Text style={[styles.btnText, { color: k.onPrimary }]}>Move to Blocked</Text>
          </Pressable>
        </View>
      </Sheet>
      <Sheet visible={stopping} title="Stop this task?" onClose={() => setStopping(false)}>
        <View style={styles.sheetBody}>
          <Text style={{ color: theme.text, fontSize: 15, lineHeight: 21, ...font('400') }}>
            The leader is asked to stop the lane. When it has, the task goes to Triage.
          </Text>
          <Pressable onPress={stop} style={[styles.approve, { backgroundColor: k.primary, flex: 0 }]} accessibilityRole="button" testID="stop-confirm">
            <Text style={[styles.btnText, { color: k.onPrimary }]}>Stop</Text>
          </Pressable>
        </View>
      </Sheet>
    </KeyboardAvoidingView>
  );
}

function Meta({ label, value }: { label: string; value: string }) {
  const theme = useTheme();
  return (
    <View style={styles.cell}>
      <Text style={{ fontSize: 12, color: theme.kanban.noteInfo, ...font('400') }}>{label}</Text>
      <Text style={{ marginTop: 2, fontSize: 15, color: theme.text, ...font('400') }}>{value}</Text>
    </View>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  const theme = useTheme();
  return (
    <View style={styles.section}>
      <Text style={[styles.sectionLabel, { color: theme.kanban.noteInfo }]}>{label}</Text>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  pad: { padding: 20 },
  header: { paddingRight: 20, paddingBottom: 4, paddingLeft: 8, flexDirection: 'row', alignItems: 'center', gap: 4 },
  back: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
  boardName: { flex: 1, fontSize: 15, ...font('500') },
  body: { paddingTop: 4, paddingHorizontal: 20, paddingBottom: 24, gap: 16 },
  h1: { ...typography.heading, fontSize: 24, lineHeight: 30, letterSpacing: -0.5 },
  note: { fontSize: 15, lineHeight: 21, ...font('400') },
  needs: { padding: 16, borderRadius: radii.card, borderWidth: 1, gap: 10 },
  needsLabel: { ...typography.sectionLabel },
  needsHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  gateChip: { paddingVertical: 3, paddingHorizontal: 10, borderRadius: 12, borderWidth: 1 },
  nextStep: { fontSize: 13, lineHeight: 18, ...font('400') },
  stop: { alignSelf: 'flex-start', height: 42, paddingHorizontal: 18, borderRadius: 21, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  question: { fontSize: 15, lineHeight: 21, ...font('400') },
  btnRow: { flexDirection: 'row', gap: 8 },
  approve: { flex: 1, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
  deny: { height: 48, paddingHorizontal: 20, borderRadius: 24, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  btnText: { fontSize: 15, ...font('600') },
  grid: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 12, columnGap: 16 },
  cell: { width: '46%', flexGrow: 1 },
  section: { gap: 8 },
  sectionLabel: { ...typography.sectionLabel },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { height: sizes.chip, borderWidth: 1, paddingHorizontal: 16, borderRadius: radii.chip, alignItems: 'center', justifyContent: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 12, paddingHorizontal: 14, borderRadius: radii.input, borderWidth: 1 },
  rowType: { fontSize: 12, width: 64, ...font('500') },
  rowTitle: { flex: 1, fontSize: 15, ...font('500') },
  rowMeta: { fontSize: 12, ...font('400') },
  log: { fontSize: 14, ...font('600'), paddingVertical: 6, paddingLeft: 6 },
  emptyLine: { fontSize: 14, ...font('400') },
  comment: { paddingVertical: 12, paddingHorizontal: 14, borderRadius: radii.input, borderWidth: 1, gap: 3 },
  commentHead: { fontSize: 12, ...font('500') },
  commentBody: { fontSize: 15, lineHeight: 21, ...font('400') },
  composer: { paddingTop: 10, paddingHorizontal: 16, borderTopWidth: 1, flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: { flex: 1, height: sizes.input, borderRadius: radii.composer, borderWidth: 1, paddingHorizontal: 18, fontSize: 15, ...font('400') },
  send: { width: sizes.input, height: sizes.input, borderRadius: sizes.input / 2, alignItems: 'center', justifyContent: 'center' },
  sheetBody: { paddingHorizontal: 16, paddingTop: 4, gap: 10 },
  qInput: { minHeight: 88, borderRadius: radii.input, borderWidth: 1, padding: 14, fontSize: 15, textAlignVertical: 'top', ...font('400') },
});

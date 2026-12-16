/**
 * RD Work tab (C1) building blocks: section heads, the Needs-you rows (compact
 * ApprovalCard + blocked tasks), Running rows, the Up-next timeline with inline
 * on/off switches, the Board lane tiles and a snackbar. Colours from useTheme only.
 */
import { router } from 'expo-router';
import { useEffect, type ReactNode } from 'react';
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { ApprovalCard } from '../ApprovalCard';
import { font, radii, typography, useTheme } from '../theme';
import type { ApprovalCardModel } from '@/lib/approvals';
import { clockText, jobOn, type Job } from '@/lib/jobs';
import { shortAge } from '@/lib/kanbanDispatch';
import type { LaneId } from '@/lib/kanban';
import type { RunningRun } from '@/lib/pulse';
import { stepLine, type Blocked } from './model';

const sessionHref = (id: string) => ({ pathname: '/session/[id]' as const, params: { id } });

export function SectionHead({ title, action, testID }: { title: string; action?: { label: string; onPress: () => void; testID: string }; testID?: string }) {
  const theme = useTheme();
  return (
    <View style={styles.head} testID={testID}>
      <Text style={[styles.tag, { color: theme.textDim }]} accessibilityRole="header">
        {title}
      </Text>
      {action ? (
        <Pressable
          onPress={action.onPress}
          accessibilityRole="link"
          accessibilityLabel={action.label}
          testID={action.testID}
          hitSlop={{ top: 12, bottom: 12, left: 8, right: 8 }}
          style={styles.headAction}
        >
          <Text style={[styles.headActionText, { color: theme.link }]}>{action.label}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** A full-width "All notifications ›" style row. */
export function MoreRow({ label, onPress, testID }: { label: string; onPress: () => void; testID: string }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="link"
      accessibilityLabel={label}
      testID={testID}
      style={({ pressed }) => [styles.more, pressed && { opacity: 0.7 }]}
    >
      <Text style={[styles.moreText, { color: theme.link }]}>{label}</Text>
      <Text style={[styles.moreChev, { color: theme.link }]} accessibilityElementsHidden importantForAccessibility="no">
        ›
      </Text>
    </Pressable>
  );
}

/** `divided`: a hairline under it (a row in a panel, e.g. Work's Inbox). */
export function EmptyLine({ text, testID, divided }: { text: string; testID?: string; divided?: boolean }) {
  const theme = useTheme();
  return (
    <Text testID={testID} style={[styles.empty, { color: theme.textDim }, divided && [styles.divided, { borderBottomColor: theme.border }]]}>
      {text}
    </Text>
  );
}

/** A failed load: what failed, in the danger colour, and a Retry. */
export function ErrorLine({ text, onRetry, testID }: { text: string; onRetry: () => void; testID: string }) {
  const theme = useTheme();
  return (
    <View style={styles.errorRow} testID={testID}>
      <Text style={[styles.empty, styles.flex, { color: theme.danger }]}>{text}</Text>
      <Pressable onPress={onRetry} accessibilityRole="button" accessibilityLabel="Retry" testID={`${testID}-retry`} style={styles.retry}>
        <Text style={[styles.headActionText, { color: theme.link }]}>Retry</Text>
      </Pressable>
    </View>
  );
}

export function NeedsYouRows({ approvals, blocked }: { approvals: ApprovalCardModel[]; blocked: Blocked[] }) {
  return (
    <View testID="work-needs">
      {approvals.map((m) => (
        <ApprovalCard
          key={m.approvalId}
          model={m}
          variant="compact"
          onOpenChat={() => router.push(sessionHref(m.sessionId))}
          testID={`work-approval-${m.approvalId}`}
        />
      ))}
      {blocked.map((b) => (
        <BlockedRow key={b.taskId} item={b} />
      ))}
    </View>
  );
}

export function BlockedRow({ item }: { item: Blocked }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => router.push({ pathname: '/kanban/[id]', params: { id: item.taskId } })}
      accessibilityRole="button"
      accessibilityLabel={`Blocked task, needs input: ${item.title}${item.question ? `. ${item.question}` : ''}`}
      testID={`work-blocked-${item.taskId}`}
      style={({ pressed }) => [styles.line, { borderBottomColor: theme.border }, pressed && { backgroundColor: theme.surface }]}
    >
      <View style={[styles.dot, { backgroundColor: theme.badge }]} />
      <View style={styles.body}>
        <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
          {item.title}
        </Text>
        <Text style={[styles.sub, { color: theme.textDim }]} numberOfLines={1}>
          {item.question ? `Board · ${item.question}` : 'Board · blocked, needs input'}
        </Text>
      </View>
      <Text style={[styles.chev, { color: theme.textDim }]} accessibilityElementsHidden importantForAccessibility="no">
        ›
      </Text>
    </Pressable>
  );
}

export function RunningRows({ runs, nowSec }: { runs: RunningRun[]; nowSec: number }) {
  const theme = useTheme();
  return (
    <View testID="work-running">
      {runs.map((r) => {
        const title = r.sessionTitle ?? 'Chat';
        const age = r.startedAt ? shortAge(nowSec - r.startedAt) : null;
        const step = stepLine(r);
        return (
          <Pressable
            key={r.runId}
            onPress={() => router.push(sessionHref(r.sessionId))}
            accessibilityRole="button"
            accessibilityLabel={`Running: ${title}${age ? `, ${age}` : ''}${step ? `, ${step}` : ''}`}
            testID={`work-run-${r.runId}`}
            style={({ pressed }) => [styles.line, { borderBottomColor: theme.border }, pressed && { backgroundColor: theme.surface }]}
          >
            <View style={[styles.dot, { backgroundColor: r.awaitingApproval ? theme.badge : theme.accent }]} />
            <View style={[styles.body, { gap: 4 }]}>
              <View style={styles.spread}>
                <Text style={[styles.title, styles.flex, { color: theme.text }]} numberOfLines={1}>
                  {title}
                </Text>
                {age ? <Text style={[styles.sub, { color: theme.textDim }]}>{age}</Text> : null}
              </View>
              {step ? (
                <Text style={[styles.sub, { color: theme.textDim }]} numberOfLines={1}>
                  {step}
                </Text>
              ) : null}
              <View style={[styles.track, { backgroundColor: theme.surfaceAlt }]}>
                <View style={[styles.bar, { backgroundColor: r.awaitingApproval ? theme.badge : theme.accent }]} />
              </View>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

export function JobRows({ jobs, onToggle, busy, showDay, testID }: { jobs: Job[]; onToggle: (j: Job, on: boolean) => void; busy: Readonly<Record<string, boolean>>; showDay?: boolean; testID: string }) {
  const theme = useTheme();
  return (
    <View testID={testID}>
      {jobs.map((j, i) => {
        const on = jobOn(j);
        const when = showDay && j.nextRunAt
          ? new Date(j.nextRunAt * 1000).toLocaleDateString(undefined, { weekday: 'short' }) + ' ' + clockText(j.nextRunAt)
          : clockText(j.nextRunAt);
        return (
          <View key={j.id} style={[styles.line, { borderBottomColor: theme.border }, i === jobs.length - 1 && styles.last]}>
            <Pressable
              onPress={() => router.push({ pathname: '/jobs/[id]', params: { id: j.id } })}
              accessibilityRole="button"
              accessibilityLabel={`${j.name}, ${when}`}
              testID={`work-job-${j.id}`}
              style={styles.jobMain}
            >
              <Text style={[styles.time, showDay && styles.timeWide, { color: theme.textDim }]}>{when}</Text>
              <Text style={[styles.flex, styles.jobName, { color: theme.text }]} numberOfLines={1}>
                {j.name}
              </Text>
            </Pressable>
            <Switch
              value={on}
              onValueChange={(v) => onToggle(j, v)}
              disabled={j.id in busy}
              accessibilityLabel={j.name}
              testID={`work-job-switch-${j.id}`}
              trackColor={{ true: theme.accent, false: theme.surfaceAlt }}
              thumbColor={on ? theme.accentText : theme.dark ? theme.textDim : theme.bg}
              ios_backgroundColor={theme.surfaceAlt}
            />
          </View>
        );
      })}
    </View>
  );
}

export function BoardTiles({ tiles }: { tiles: { id: LaneId; label: string; count: number }[] }) {
  const theme = useTheme();
  return (
    <View style={styles.tiles} testID="work-board">
      {tiles.map((t) => {
        const pill = theme.kanban.lane[t.id];
        return (
          <Pressable
            key={t.id}
            onPress={() => router.push({ pathname: '/kanban', params: { lane: t.id } })}
            accessibilityRole="button"
            accessibilityLabel={`${t.label}: ${t.count} ${t.count === 1 ? 'task' : 'tasks'}. Open on the board`}
            testID={`work-lane-${t.id}`}
            style={({ pressed }) => [styles.tile, { backgroundColor: pill.bg, opacity: pressed ? 0.8 : 1 }]}
          >
            <Text style={[styles.tileCount, { color: pill.fg }]}>{t.count}</Text>
            <Text style={[styles.tileLabel, { color: pill.fg }]} numberOfLines={1}>
              {t.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** A transient message at the bottom (job switch failures). Hides itself after `ms`. */
export function Snackbar({ message, onHide, ms = 4000 }: { message: string | null; onHide: () => void; ms?: number }) {
  const theme = useTheme();
  useEffect(() => {
    if (!message) return;
    const t = setTimeout(onHide, ms);
    return () => clearTimeout(t);
  }, [message, ms, onHide]);
  if (!message) return null;
  return (
    <View pointerEvents="box-none" style={styles.snackWrap}>
      <View style={[styles.snack, { backgroundColor: theme.text }]} accessibilityLiveRegion="polite" accessibilityRole="alert" testID="work-snackbar">
        <Text style={[styles.snackText, { color: theme.bg }]}>{message}</Text>
      </View>
    </View>
  );
}

export function Section({ children, testID }: { children: ReactNode; testID?: string }) {
  return (
    <View style={styles.section} testID={testID}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { paddingHorizontal: 20, marginBottom: 26 },
  head: { flexDirection: 'row', alignItems: 'center', minHeight: 24, marginBottom: 6 },
  tag: { ...typography.sectionLabel, flex: 1 },
  headAction: { minHeight: 32, justifyContent: 'center' },
  headActionText: { fontSize: 14, ...font('600') },
  line: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 13, minHeight: 52, borderBottomWidth: StyleSheet.hairlineWidth },
  last: { borderBottomWidth: 0 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  body: { flex: 1, minWidth: 0, gap: 2 },
  title: { fontSize: 16, ...font('500') },
  sub: { ...typography.meta },
  chev: { fontSize: 20, ...font('400') },
  spread: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  flex: { flex: 1 },
  track: { height: 4, borderRadius: 2, overflow: 'hidden' },
  bar: { width: '35%', height: 4, borderRadius: 2 },
  jobMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 16, minHeight: 44 },
  time: { width: 48, fontSize: 14, ...font('400'), fontVariant: ['tabular-nums'] },
  timeWide: { width: 88 },
  jobName: { fontSize: 16, ...font('400') },
  tiles: { flexDirection: 'row', gap: 8 },
  tile: { flex: 1, borderRadius: radii.input, padding: 10, gap: 2, minHeight: 60 },
  tileCount: { fontSize: 20, ...font('700'), letterSpacing: -0.4 },
  tileLabel: { fontSize: 12, ...font('500') },
  more: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 48 },
  moreText: { fontSize: 16, ...font('600') },
  moreChev: { fontSize: 20, ...font('400') },
  empty: { ...typography.body, paddingVertical: 12 },
  divided: { paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth },
  errorRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  retry: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
  snackWrap: { position: 'absolute', left: 20, right: 20, bottom: 16 },
  snack: { borderRadius: radii.input, paddingHorizontal: 16, paddingVertical: 13 },
  snackText: { ...typography.body, fontSize: 14 },
});

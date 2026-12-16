/**
 * RD chats: the A1 Pulse above the chat list (Main.dc.html / A1-Home-dark.dc.html).
 *   1 Needs you: the shared ApprovalCard (full) + blocked Kanban rows → /kanban/<id>
 *   2 Running: title, "Step N · tool “preview”" (B4) or "running · 4m" → the chat, attached to the run
 *   3 Today: notification cards "7:00 · scheduled" → targetFor(item)
 * Each section shows at most PULSE_SECTION_CAP rows; "+N more" goes to the Work tab.
 * Empty sections hide; all empty → one line. Older bridge: the old run strip + a hint.
 * Glass (G1): Running rows, Today cards and the run strip are glass cards (translucent, no blur).
 */
import { router } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ApprovalCard } from '@/components/ApprovalCard';
import { cardStyle } from '@/components/glass';
import { MenuSheet } from '@/components/Sheet';
import { font, radii, typography, useTheme } from '@/components/theme';
import type { ActiveRun } from '@/lib/chatlist';
import { targetFor, type InboxItem } from '@/lib/inbox';
import type { RunningRun } from '@/lib/pulse';
import { relativeTime } from '@/lib/time';
import { elapsedText, PULSE_COPY, runningLine, todayLabel, type NeedsYouRow, type PulseView } from './model';

export type PulseHeaderProps = {
  view: PulseView;
  fallback: boolean;
  /** Fallback only: rows for the old run strip. */
  activeRuns: ActiveRun[];
  titleOf: (sessionId: string) => string | null;
  onOpenRun: (sessionId: string, title: string | null, runId: string) => void;
  onOpenChat: (sessionId: string, title: string | null) => void;
  onAnswered: (approvalId: string, choice: 'once' | 'deny' | 'always') => void;
  /** Today: long-press → Dismiss (gone from Chats and the Inbox). */
  onDismissToday?: (item: InboxItem) => void;
  /** Today: a card was opened (mark it read). */
  onOpenedToday?: (item: InboxItem) => void;
};

const toWork = () => router.push('/work');
/** Two cards and a peek of the third on a 390dp phone (wireframe: ~174px each). */
export const TODAY_CARD_WIDTH = 168;

function SectionHead({ label, count, more, testID }: { label: string; count?: number; more: number; testID: string }) {
  const theme = useTheme();
  return (
    <View style={styles.head}>
      <Text style={[typography.sectionLabel, { color: theme.textDim }]} accessibilityRole="header" testID={`${testID}-head`}>
        {count !== undefined ? `${label} · ${count}` : label}
      </Text>
      {more > 0 && (
        <Pressable
          onPress={toWork}
          accessibilityRole="link"
          accessibilityLabel={`${PULSE_COPY.more(more)} in ${label}, open Work`}
          hitSlop={12}
          testID={`${testID}-more`}
          style={styles.more}
        >
          <Text style={[styles.moreText, { color: theme.link }]}>{PULSE_COPY.more(more)}</Text>
        </Pressable>
      )}
    </View>
  );
}

function NeedsYouItem({ row, onOpenChat, onAnswered }: { row: NeedsYouRow } & Pick<PulseHeaderProps, 'onOpenChat' | 'onAnswered'>) {
  const theme = useTheme();
  if (row.kind === 'approval') {
    const a = row.approval;
    return (
      <ApprovalCard
        model={a}
        variant="full"
        onOpenChat={() => onOpenChat(a.sessionId, a.sessionTitle)}
        onAnswered={(choice) => onAnswered(a.approvalId, choice)}
      />
    );
  }
  const t = row.task;
  return (
    <Pressable
      onPress={() => router.push(`/kanban/${encodeURIComponent(t.taskId)}`)}
      accessibilityRole="button"
      accessibilityLabel={`Blocked: ${PULSE_COPY.blocked(t.title)}`}
      testID={`pulse-blocked-${t.taskId}`}
      // Glass card with an amber hairline + dot (not an opaque warn slab).
      style={({ pressed }) => [cardStyle(theme, radii.input), styles.blocked, { borderColor: theme.kanban.needsBorder, opacity: pressed ? 0.7 : 1 }]}
    >
      <View style={[styles.blockedDot, { backgroundColor: theme.badge }]} importantForAccessibility="no" accessibilityElementsHidden />
      <Text style={[styles.blockedText, { color: theme.text }]} numberOfLines={2}>
        <Text style={[styles.bold, { color: theme.kanban.needsLabel }]}>Blocked</Text> · {PULSE_COPY.blocked(t.title)}
      </Text>
      <Text style={{ color: theme.textDim }} importantForAccessibility="no" accessibilityElementsHidden>
        ›
      </Text>
    </Pressable>
  );
}

function RunningItem({ run, onOpenRun }: { run: RunningRun; onOpenRun: PulseHeaderProps['onOpenRun'] }) {
  const theme = useTheme();
  const title = run.sessionTitle ?? 'A chat';
  const line = runningLine(run);
  // Without B4 fields the line already reads "running · 4m": don't print the time twice.
  const elapsed = line.startsWith('running') ? null : elapsedText(run.startedAt);
  return (
    <Pressable
      onPress={() => onOpenRun(run.sessionId, run.sessionTitle, run.runId)}
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${line}${elapsed ? `, ${elapsed}` : ''}`}
      testID={`run-${run.runId}`}
      style={({ pressed }) => [cardStyle(theme, radii.input), styles.running, { opacity: pressed ? 0.7 : 1 }]}
    >
      <View style={styles.runTop}>
        <Text style={[styles.runTitle, { color: theme.text }]} numberOfLines={1}>
          {title}
        </Text>
        {elapsed && <Text style={[styles.small, { color: theme.textDim }]}>{elapsed}</Text>}
      </View>
      <Text style={[styles.small, { color: run.awaitingApproval ? theme.warnText : theme.textDim }]} numberOfLines={1}>
        {line}
      </Text>
    </Pressable>
  );
}

function TodayCard({ item, onOpen, onMenu, onDismiss }: { item: InboxItem; onOpen: () => void; onMenu: () => void; onDismiss: () => void }) {
  const theme = useTheme();
  const read = item.readAt !== null;
  return (
    <Pressable
      onPress={() => {
        onOpen();
        router.push(targetFor(item) as never);
      }}
      onLongPress={onMenu}
      delayLongPress={350}
      accessibilityRole="button"
      accessibilityLabel={`${todayLabel(item)}: ${item.title}${read ? '' : ', unread'}`}
      accessibilityHint="Long-press to dismiss"
      accessibilityActions={[{ name: 'dismiss', label: 'Dismiss' }]}
      onAccessibilityAction={(e) => {
        if (e.nativeEvent.actionName === 'dismiss') onDismiss();
      }}
      testID={`today-${item.eventId}`}
      style={({ pressed }) => [cardStyle(theme, radii.input), styles.today, { opacity: pressed ? 0.7 : read ? 0.6 : 1 }]}
    >
      <Text style={[styles.small, { color: theme.textDim }]} numberOfLines={1}>
        {todayLabel(item)}
      </Text>
      <Text style={[styles.todayTitle, { color: theme.text }, !read && styles.unread]} numberOfLines={2}>
        {item.title}
      </Text>
      {!!item.body.trim() && (
        <Text style={[styles.small, { color: theme.textDim }]} numberOfLines={1} testID={`today-${item.eventId}-body`}>
          {item.body}
        </Text>
      )}
    </Pressable>
  );
}

/** Older bridge (no B1): the pre-redesign "Running in background" strip, unchanged in behaviour. */
export function RunStrip({ runs, titleOf, onOpenRun }: Pick<PulseHeaderProps, 'titleOf' | 'onOpenRun'> & { runs: ActiveRun[] }) {
  const theme = useTheme();
  return (
    <View style={[cardStyle(theme, radii.input), styles.strip]} testID="run-strip">
      <Text style={[typography.sectionLabel, styles.stripHead, { color: theme.textDim }]} accessibilityRole="header">
        Running in background
      </Text>
      {runs.map((r) => {
        const title = titleOf(r.sessionId) ?? 'A chat';
        const when = r.startedAt ? `started ${relativeTime(r.startedAt)}` : 'running';
        return (
          <Pressable
            key={r.runId}
            onPress={() => onOpenRun(r.sessionId, titleOf(r.sessionId), r.runId)}
            accessibilityRole="button"
            accessibilityLabel={`${title}, running`}
            accessibilityHint={when}
            testID={`run-${r.runId}`}
            style={({ pressed }) => [styles.stripRow, pressed && { opacity: 0.6 }]}
          >
            <ActivityIndicator size="small" color={theme.link} />
            <Text style={[styles.stripTitle, { color: theme.text }]} numberOfLines={1}>
              {title}
            </Text>
            <Text style={[styles.small, { color: theme.textDim }]}>{when}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function PulseHeader({
  view,
  fallback,
  activeRuns,
  titleOf,
  onOpenRun,
  onOpenChat,
  onAnswered,
  onDismissToday,
  onOpenedToday,
}: PulseHeaderProps) {
  const theme = useTheme();
  const [menuFor, setMenuFor] = useState<InboxItem | null>(null);
  if (view.source === 'loading') return null;
  const { needsYou, running, today } = view;
  return (
    <View style={styles.wrap} testID="pulse">
      {needsYou.rows.length > 0 && (
        <View style={styles.section} testID="pulse-needs-you">
          <SectionHead label={PULSE_COPY.needsYou} count={needsYou.total} more={needsYou.more} testID="pulse-needs-you" />
          {needsYou.rows.map((row) => (
            <NeedsYouItem
              key={row.kind === 'approval' ? `a:${row.approval.approvalId}` : `b:${row.task.taskId}`}
              row={row}
              onOpenChat={onOpenChat}
              onAnswered={onAnswered}
            />
          ))}
        </View>
      )}
      {fallback
        ? activeRuns.length > 0 && <RunStrip runs={activeRuns} titleOf={titleOf} onOpenRun={onOpenRun} />
        : running.rows.length > 0 && (
            <View style={styles.section} testID="pulse-running">
              <SectionHead label={PULSE_COPY.running} count={running.total} more={running.more} testID="pulse-running" />
              {running.rows.map((r) => (
                <RunningItem key={r.runId} run={r} onOpenRun={onOpenRun} />
              ))}
            </View>
          )}
      {today.items.length > 0 && (
        <View style={styles.section} testID="pulse-today">
          <SectionHead label={PULSE_COPY.today} more={today.more} testID="pulse-today" />
          {/* Fixed-width cards that scroll: three flex cards in one row are too narrow on a phone. */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.todayScroll}
            contentContainerStyle={styles.todayRow}
            testID="pulse-today-row"
          >
            {today.items.map((it) => (
              <TodayCard
                key={it.eventId}
                item={it}
                onOpen={() => onOpenedToday?.(it)}
                onMenu={() => setMenuFor(it)}
                onDismiss={() => onDismissToday?.(it)}
              />
            ))}
          </ScrollView>
        </View>
      )}
      {view.empty && !fallback && (
        <Text style={[styles.quiet, { color: theme.textDim }]} testID="pulse-quiet">
          {PULSE_COPY.quiet}
        </Text>
      )}
      {fallback && (
        <Text style={[styles.hint, { color: theme.textDim }]} testID="pulse-update-hint">
          {PULSE_COPY.updateBridge}
        </Text>
      )}
      <MenuSheet
        visible={menuFor !== null}
        title={menuFor?.title ?? ''}
        onClose={() => setMenuFor(null)}
        items={
          menuFor
            ? [
                {
                  label: 'Open',
                  onPress: () => {
                    onOpenedToday?.(menuFor);
                    router.push(targetFor(menuFor) as never);
                  },
                },
                { label: 'Dismiss', onPress: () => onDismissToday?.(menuFor) },
              ]
            : []
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { paddingHorizontal: 20, paddingTop: 8, gap: 18 },
  section: { gap: 10 },
  head: { flexDirection: 'row', alignItems: 'center', minHeight: 24 },
  more: { marginLeft: 'auto', minHeight: 24, justifyContent: 'center' },
  moreText: { fontSize: 13, ...font('500') },
  blocked: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: radii.input,
    borderWidth: 1,
    minHeight: 44,
  },
  blockedDot: { width: 8, height: 8, borderRadius: 4 },
  blockedText: { flex: 1, fontSize: 14, ...font('400') },
  bold: { ...font('700') },
  unread: { ...font('600') },
  running: { gap: 6, paddingVertical: 13, paddingHorizontal: 16, minHeight: 44 },
  runTop: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  runTitle: { flex: 1, fontSize: 15, ...font('600') },
  small: { ...typography.meta },
  todayScroll: { marginHorizontal: -20, flexGrow: 0 },
  // Vertical room for the cards' iOS lift shadow inside the clipping scroller.
  todayRow: { gap: 10, paddingHorizontal: 20, paddingBottom: 6 },
  today: { width: TODAY_CARD_WIDTH, padding: 14, gap: 6, minHeight: 44 },
  todayTitle: { fontSize: 15, ...font('500') },
  quiet: { ...typography.body, paddingVertical: 2 },
  hint: { ...typography.meta },
  strip: { paddingVertical: 8 },
  stripHead: { paddingHorizontal: 16, paddingVertical: 4 },
  stripRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingVertical: 8, minHeight: 44 },
  stripTitle: { flex: 1, fontSize: 15, ...font('500') },
});

/**
 * RD-A2 (wireframe pin 2): one run summary per assistant turn instead of the tool
 * strip. "Worked 42s · 4 tools  Details ▸" with a dot per step (the live step in
 * the accent colour). Tap → the full timeline in a sheet (the T1 tool rows, plus
 * the Trace for a settled reply). "Paused · waiting for your approval" when this
 * turn's approval is docked above the composer.
 *
 * Re-render budget: only <Elapsed> ticks (its own 1 s interval).
 */
import { memo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { ChatItem } from '@/lib/chat';
import { formatDuration, runSummaryText, runSummaryView, type RunDot } from '@/lib/tools';
import { Sheet } from '../Sheet';
import { Elapsed, ToolRow } from '../ToolActivity';
import { fonts, font, useTheme, type Theme } from '../theme';

type Props = {
  item: Pick<ChatItem, 'id' | 'tools' | 'status' | 'reconnecting'>;
  /** B6 whole-run duration for a reloaded reply, when known. */
  durationMs?: number | null;
  /** This turn's approval is docked and waiting. */
  awaitingApproval?: boolean;
  /** Open the Trace for this reply (settled replies with a server id only). */
  onTrace?: () => void;
};

const dotColor = (d: RunDot, theme: Theme) =>
  d === 'live' ? theme.accent : d === 'failed' ? theme.danger : d === 'held' ? theme.warnText : theme.textDim;

function RunSummaryImpl({ item, durationMs = null, awaitingApproval = false, onTrace }: Props) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  if (item.tools.length === 0) return null;
  const view = runSummaryView(item, 8);
  // Waiting on the docked approval: the clock stops ("Paused · 4 tools"); the live dot stays.
  const running = view.state === 'running' && !awaitingApproval;
  const text = runSummaryText(running || !awaitingApproval ? view : { ...view, state: 'paused' }, { durationMs });
  return (
    <View style={styles.wrap}>
      <Pressable
        testID={`run-summary-${item.id}`}
        onPress={() => setOpen(true)}
        accessibilityRole="button"
        accessibilityLabel={text}
        accessibilityHint="Shows each step"
        style={({ pressed }) => [styles.row, { backgroundColor: theme.card, borderColor: theme.cardEdge, boxShadow: theme.cardShadow, opacity: pressed ? 0.75 : 1 }]}
      >
        <View style={styles.dots} testID={`run-dots-${item.id}`}>
          {view.dots.map((d, i) => (
            <View key={i} testID={`run-dot-${d}`} style={[styles.dot, { backgroundColor: dotColor(d, theme) }]} />
          ))}
          {view.more > 0 && <Text style={[styles.more, font('500'), { color: theme.textDim }]}>+{view.more}</Text>}
        </View>
        <Text testID={`run-summary-text-${item.id}`} style={[styles.text, font('500'), { color: theme.text }]} numberOfLines={1}>
          {running ? (
            <>
              {'Working '}
              <Elapsed since={view.startedAt} paused={false} />
              {` · ${runSummaryText(view).replace(/^Working · /, '')}`}
            </>
          ) : (
            text
          )}
        </Text>
        <Text style={[styles.details, font('500'), { color: theme.link }]}>Details ▸</Text>
      </Pressable>
      {open && (
      <RunTimelineSheet
        visible
        item={item}
        title={text}
        onClose={() => setOpen(false)}
        onTrace={
          onTrace
            ? () => {
                setOpen(false);
                onTrace();
              }
            : undefined
        }
      />
      )}
    </View>
  );
}

export const RunSummary = memo(RunSummaryImpl);

export function PausedMarker() {
  const theme = useTheme();
  return (
    <View style={styles.paused} testID="run-paused-approval" accessibilityLiveRegion="polite">
      <View style={[styles.pausedDot, { backgroundColor: theme.badge }]} />
      <Text style={[styles.pausedText, font('500'), { color: theme.textDim }]}>Paused · waiting for your approval</Text>
    </View>
  );
}

/** The full timeline: every call with its status, preview and duration. */
export function RunTimelineSheet({
  visible,
  item,
  title,
  onClose,
  onTrace,
}: {
  visible: boolean;
  item: Pick<ChatItem, 'tools' | 'status' | 'reconnecting'>;
  title: string;
  onClose: () => void;
  onTrace?: () => void;
}) {
  const theme = useTheme();
  const view = runSummaryView(item);
  const paused = view.state === 'paused';
  return (
    <Sheet visible={visible} title={title} onClose={onClose}>
      <ScrollView style={styles.sheetList} testID="run-timeline">
        {item.tools.map((tool, i) => (
          <ToolRow key={i} tool={tool} paused={paused} />
        ))}
        {view.startedAt === null && (
          <Text style={[styles.note, font(), { color: theme.textDim }]}>Step timings aren’t kept in history; names only.</Text>
        )}
        {view.durationMs !== null && (
          <Text style={[styles.note, font(), { color: theme.textDim }]}>Tools ran over {formatDuration(view.durationMs)}.</Text>
        )}
      </ScrollView>
      {onTrace && (
        <Pressable
          onPress={onTrace}
          accessibilityRole="button"
          accessibilityLabel="Open the full trace"
          testID="run-timeline-trace"
          style={({ pressed }) => [styles.trace, { borderTopColor: theme.border, opacity: pressed ? 0.6 : 1 }]}
        >
          <Text style={[font('600'), { color: theme.link }]}>Full trace (arguments and results)</Text>
        </Pressable>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  wrap: { marginBottom: 6, gap: 6 },
  row: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 10 },
  dots: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  more: { fontSize: 11, marginLeft: 2, fontFamily: fonts.regular },
  text: { flex: 1, fontSize: 13, fontFamily: fonts.regular },
  details: { fontSize: 12, fontFamily: fonts.regular },
  paused: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 },
  pausedDot: { width: 7, height: 7, borderRadius: 4 },
  pausedText: { fontSize: 12, fontFamily: fonts.regular },
  sheetList: { maxHeight: 420 },
  note: { fontSize: 12, marginTop: 8, fontFamily: fonts.regular },
  trace: { minHeight: 44, justifyContent: 'center', borderTopWidth: StyleSheet.hairlineWidth, marginTop: 8 },
});

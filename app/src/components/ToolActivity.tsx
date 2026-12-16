/**
 * T1 — the tool strip under an assistant reply.
 *
 * Collapsed: one 44 dp row, e.g. "◌ running shell · 12s · 4 tools · ran shell 3×, read file".
 * Expanded: one row per call (status, tool name, the bridge's preview, duration).
 *
 * Re-render budget: the only thing that ticks is <Elapsed>, which owns its own
 * 1 s interval and state. The message list and the bubble never re-render for
 * the clock, only for real events.
 */
import { memo, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import type { ChatItem, ToolActivity } from '@/lib/chat';
import {
  currentTool,
  elapsedMs,
  formatDuration,
  formatElapsed,
  summarizeTools,
  toolDurationMs,
  toolPresent,
  toolStripState,
  visibleToolRows,
} from '@/lib/tools';
import { fonts, useTheme } from './theme';

/** Ticking "12s" since `since` (epoch seconds; mount time when unknown). Frozen while paused. */
export const Elapsed = memo(function Elapsed({ since, paused }: { since: number | null; paused: boolean }) {
  const [start] = useState(() => since ?? Date.now() / 1000);
  const origin = since ?? start;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (paused) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [paused]);
  return <Text>{formatElapsed(elapsedMs(origin, now))}</Text>;
});

type Props = Pick<ChatItem, 'tools' | 'status' | 'reconnecting'>;

function ToolStripImpl({ tools, status, reconnecting }: Props) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  if (tools.length === 0) return null;

  const state = toolStripState({ tools, status, reconnecting });
  const current = currentTool(tools);
  const summary = summarizeTools(tools);
  const failed = tools.some((t) => t.status === 'failed');
  const { rows, hidden } = visibleToolRows(tools, showAll);

  const glyph =
    state === 'running' ? (
      <ActivityIndicator size="small" color={theme.textDim} style={styles.glyphBox} />
    ) : (
      <Text style={[styles.glyph, { color: failed && state === 'idle' ? theme.danger : theme.textDim }]}>
        {state === 'paused' ? '⏸' : failed ? '!' : '✓'}
      </Text>
    );

  const a11y =
    state === 'running' && current
      ? `${toolPresent(current.name)}. ${summary}`
      : state === 'paused'
        ? `Paused, waiting for connection. ${summary}`
        : summary;

  return (
    <View style={styles.wrap}>
      <Pressable
        onPress={() => setOpen((o) => !o)}
        accessibilityRole="button"
        accessibilityLabel={a11y}
        accessibilityHint={open ? 'Hides tool calls' : 'Shows each tool call'}
        accessibilityState={{ expanded: open }}
        style={({ pressed }) => [styles.summaryRow, pressed && { backgroundColor: theme.surface }]}
      >
        {glyph}
        <Text style={[styles.summary, { color: theme.textDim }]} numberOfLines={1}>
          {state === 'running' && current ? (
            <>
              <Text style={{ color: theme.text }}>{toolPresent(current.name)}</Text>
              {' · '}
              <Elapsed key={tools.lastIndexOf(current)} since={current.startedAt} paused={false} />
              {' · '}
            </>
          ) : state === 'paused' ? (
            'Paused · '
          ) : null}
          {summary}
        </Text>
        <Text style={[styles.chevron, { color: theme.textDim }]}>{open ? '▾' : '▸'}</Text>
      </Pressable>
      {open && (
        <View style={[styles.rows, { borderLeftColor: theme.border }]}>
          {hidden > 0 && (
            <Pressable
              onPress={() => setShowAll(true)}
              accessibilityRole="button"
              style={({ pressed }) => [styles.more, pressed && { backgroundColor: theme.surface }]}
            >
              <Text style={{ color: theme.link, fontSize: 13, fontFamily: fonts.semibold }}>
                Show all {tools.length} ({hidden} earlier)
              </Text>
            </Pressable>
          )}
          {rows.map(({ tool, index }) => (
            <ToolRow key={index} tool={tool} paused={state === 'paused'} />
          ))}
        </View>
      )}
    </View>
  );
}

export const ToolRow = memo(function ToolRow({ tool, paused }: { tool: ToolActivity; paused: boolean }) {
  const theme = useTheme();
  const color = tool.status === 'failed' ? theme.danger : theme.textDim;
  const ms = toolDurationMs(tool);
  return (
    <View style={styles.row} accessible accessibilityLabel={`${tool.name}, ${tool.status}${tool.preview ? `, ${tool.preview}` : ''}`}>
      <Text style={[styles.rowGlyph, { color }]}>
        {tool.status === 'running' ? (paused ? '⏸' : '◌') : tool.status === 'failed' ? '✕' : '✓'}
      </Text>
      <Text style={[styles.rowText, { color }]} numberOfLines={2}>
        <Text style={[styles.mono, { color: tool.status === 'failed' ? theme.danger : theme.text }]}>{tool.name}</Text>
        {tool.preview ? ` ${tool.preview}` : ''}
      </Text>
      <Text style={[styles.rowTime, { color: theme.textDim }]}>
        {tool.status === 'running' ? <Elapsed since={tool.startedAt} paused={paused} /> : ms !== null ? formatDuration(ms) : ''}
      </Text>
    </View>
  );
});

export const ToolStrip = memo(ToolStripImpl);

const styles = StyleSheet.create({
  wrap: { marginBottom: 4 },
  summaryRow: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: 8, paddingRight: 4 },
  glyphBox: { width: 18 },
  glyph: { width: 18, textAlign: 'center', fontSize: 14, fontFamily: fonts.regular },
  summary: { flex: 1, fontSize: 13, fontFamily: fonts.regular },
  chevron: { fontSize: 13, paddingHorizontal: 4, fontFamily: fonts.regular },
  rows: { marginLeft: 8, paddingLeft: 10, borderLeftWidth: StyleSheet.hairlineWidth, marginBottom: 4 },
  more: { minHeight: 44, justifyContent: 'center', borderRadius: 8 },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingVertical: 4 },
  rowGlyph: { width: 14, fontSize: 12, lineHeight: 17, textAlign: 'center', fontFamily: fonts.regular },
  rowText: { flex: 1, fontSize: 12, lineHeight: 17, fontFamily: fonts.regular },
  mono: { fontFamily: 'monospace' },
  rowTime: { fontSize: 12, lineHeight: 17, fontVariant: ['tabular-nums'], minWidth: 40, textAlign: 'right', fontFamily: fonts.regular },
});

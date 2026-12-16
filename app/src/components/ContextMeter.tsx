/**
 * W2-A1 header pieces: the context % meter (GET /sessions/{id}/context) and the
 * tool-scope badges (GET /toolsets). Both hide themselves when there's no data,
 * so an older bridge without these routes shows the header as before.
 */
import { memo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { meterView, toolsetBadges, type ContextInfo, type Toolset } from '@/lib/chatSurface';
import { Sheet } from './Sheet';
import { fonts, useTheme, type Theme } from './theme';

const levelColor = (level: 'ok' | 'warn' | 'high', theme: Theme) =>
  level === 'high' ? theme.danger : level === 'warn' ? theme.warnText : theme.textDim;

export const ContextMeter = memo(function ContextMeter({ context, onPress }: { context: ContextInfo | null; onPress?: () => void }) {
  const theme = useTheme();
  const view = meterView(context);
  if (!view) return null;
  const color = levelColor(view.level, theme);
  return (
    <Pressable
      testID="context-meter"
      onPress={onPress}
      disabled={!onPress}
      hitSlop={8}
      accessibilityRole={onPress ? 'button' : 'text'}
      accessibilityLabel={view.a11y}
      style={styles.meter}
    >
      <View style={[styles.track, { backgroundColor: theme.surfaceAlt }]}>
        <View style={[styles.fill, { width: `${view.percent}%`, backgroundColor: view.level === 'ok' ? theme.accent : color }]} />
      </View>
      <Text style={[styles.pct, { color }]}>{view.label}</Text>
    </Pressable>
  );
});

/** Details behind the meter, shown in a sheet. */
export function ContextSheet({
  visible,
  onClose,
  context,
  onCompress,
}: {
  visible: boolean;
  onClose: () => void;
  context: ContextInfo | null;
  onCompress?: () => void;
}) {
  const theme = useTheme();
  const view = meterView(context);
  return (
    <Sheet visible={visible} title="Context" onClose={onClose}>
      {view && context ? (
        <View style={styles.pad}>
          <Text style={[styles.big, { color: levelColor(view.level, theme) }]}>{view.label} full</Text>
          {context.usedTokens !== null && context.contextWindow !== null && (
            <Text style={[styles.line, { color: theme.text }]}>
              {context.usedTokens.toLocaleString()} of {context.contextWindow.toLocaleString()} tokens
            </Text>
          )}
          {context.model && <Text style={[styles.line, { color: theme.textDim }]}>Model: {context.model}</Text>}
          <Text style={[styles.line, { color: theme.textDim }]}>From the last reply’s prompt. It updates after each reply.</Text>
          {onCompress && view.level !== 'ok' && (
            <Pressable
              onPress={() => {
                onClose();
                onCompress();
              }}
              accessibilityRole="button"
              style={({ pressed }) => [styles.action, { borderColor: theme.border, opacity: pressed ? 0.6 : 1 }]}
            >
              <Text style={{ color: theme.link, fontFamily: fonts.semibold }}>Compress this chat…</Text>
            </Pressable>
          )}
        </View>
      ) : (
        <Text style={[styles.pad, { color: theme.textDim }]}>Context size isn’t known yet.</Text>
      )}
    </Sheet>
  );
}

/** A thin strip of the enabled toolsets; tap for the full list. Hidden when unknown. */
export const ToolScopeBadges = memo(function ToolScopeBadges({ toolsets, onPress }: { toolsets: Toolset[] | null; onPress: () => void }) {
  const theme = useTheme();
  if (!toolsets || toolsets.length === 0) return null;
  const { shown, more, enabled } = toolsetBadges(toolsets);
  return (
    <Pressable
      testID="tool-scope"
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`Tools: ${enabled} toolsets on${shown.length ? `, including ${shown.join(', ')}` : ''}`}
      style={({ pressed }) => [styles.strip, { borderBottomColor: theme.border, opacity: pressed ? 0.7 : 1 }]}
    >
      <Text style={[styles.stripLabel, { color: theme.textDim }]}>Tools</Text>
      {enabled === 0 ? (
        <Text style={[styles.badgeText, { color: theme.textDim }]}>none on</Text>
      ) : (
        shown.map((label) => (
          <View key={label} style={[styles.badge, { backgroundColor: theme.surface, borderColor: theme.border }]}>
            <Text style={[styles.badgeText, styles.badgeLabel, { color: theme.text }]} numberOfLines={1} ellipsizeMode="tail">
              {label}
            </Text>
          </View>
        ))
      )}
      {more > 0 && <Text style={[styles.badgeText, { color: theme.textDim }]}>+{more}</Text>}
    </Pressable>
  );
});

export function ToolScopeSheet({ visible, onClose, toolsets }: { visible: boolean; onClose: () => void; toolsets: Toolset[] | null }) {
  const theme = useTheme();
  const [showOff, setShowOff] = useState(false);
  const list = toolsets ?? [];
  const on = list.filter((t) => t.enabled);
  const off = list.filter((t) => !t.enabled);
  return (
    <Sheet visible={visible} title="Tools Hermes can use here" onClose={onClose}>
      <ScrollView style={styles.scroll}>
        <Text style={[styles.note, { color: theme.textDim }]}>
          Set for the phone platform on your box (platform toolsets), not per message.
        </Text>
        {on.map((t) => (
          <ToolsetRow key={t.name} t={t} theme={theme} />
        ))}
        {off.length > 0 && (
          <Pressable onPress={() => setShowOff((v) => !v)} accessibilityRole="button" style={styles.offToggle}>
            <Text style={{ color: theme.link, fontFamily: fonts.semibold }}>
              {showOff ? 'Hide' : 'Show'} {off.length} off
            </Text>
          </Pressable>
        )}
        {showOff && off.map((t) => <ToolsetRow key={t.name} t={t} theme={theme} />)}
      </ScrollView>
    </Sheet>
  );
}

function ToolsetRow({ t, theme }: { t: Toolset; theme: Theme }) {
  return (
    <View style={[styles.row, { borderTopColor: theme.border }]} accessible accessibilityLabel={`${t.label}, ${t.enabled ? 'on' : 'off'}`}>
      <View style={styles.flex}>
        <Text style={[styles.rowTitle, { color: t.enabled ? theme.text : theme.textDim }]}>{t.label}</Text>
        {t.description ? (
          <Text style={[styles.rowDesc, { color: theme.textDim }]} numberOfLines={2}>
            {t.description}
          </Text>
        ) : null}
      </View>
      <Text style={[styles.rowState, { color: t.enabled ? theme.accent : theme.textDim }]}>{t.enabled ? 'On' : 'Off'}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  meter: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 6 },
  track: { width: 28, height: 4, borderRadius: 2, overflow: 'hidden' },
  fill: { height: 4, borderRadius: 2 },
  pct: { fontSize: 12, fontFamily: fonts.semibold, fontVariant: ['tabular-nums'] },
  pad: { paddingVertical: 8, gap: 6 },
  big: { fontSize: 22, fontFamily: fonts.bold },
  line: { fontSize: 14, lineHeight: 20, fontFamily: fonts.regular },
  action: { marginTop: 8, paddingVertical: 12, borderTopWidth: StyleSheet.hairlineWidth },
  // RX-PILLS: wrap onto a second line instead of overflowing the screen edge.
  strip: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 6,
    rowGap: 4,
    paddingHorizontal: 16,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  stripLabel: { fontSize: 12, fontFamily: fonts.semibold },
  badge: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, maxWidth: 160, flexShrink: 1, minWidth: 0 },
  badgeText: { fontSize: 12, fontFamily: fonts.regular },
  // A label that still doesn't fit truncates inside its own pill, never at the screen edge.
  badgeLabel: { flexShrink: 1, minWidth: 0 },
  scroll: { maxHeight: 420 },
  note: { fontSize: 13, lineHeight: 18, marginBottom: 8, fontFamily: fonts.regular },
  offToggle: { paddingVertical: 12 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, borderTopWidth: StyleSheet.hairlineWidth },
  rowTitle: { fontSize: 15, fontFamily: fonts.medium },
  rowDesc: { fontSize: 12, lineHeight: 16, marginTop: 2, fontFamily: fonts.regular },
  rowState: { fontSize: 13, fontFamily: fonts.semibold },
});

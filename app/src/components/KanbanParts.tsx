import type { ReactNode } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { laneLabel, type KanbanTask, type LaneCount, type LaneId } from '@/lib/kanban';
import { claimedLine, heartbeatLine } from '@/lib/kanbanDispatch';
import { relativeTime } from '@/lib/time';
import { cardStyle } from './glass';
import { font, radii, typography, useTheme } from './theme';

/** Kanban board pieces (docs/design/kanban-spec.md §2–3). Colours only via theme tokens. */

type IconProps = { color: string; size?: number };
function Icon({ color, size = 24, children, strokeWidth = 2 }: IconProps & { children: ReactNode; strokeWidth?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      {children}
    </Svg>
  );
}
export const ChevronDownIcon = (p: IconProps) => (
  <Icon {...p}>
    <Path d="M6 9l6 6 6-6" />
  </Icon>
);
export const BackIcon = (p: IconProps) => (
  <Icon {...p}>
    <Path d="M15 5l-7 7 7 7" />
  </Icon>
);
export const MoreIcon = (p: IconProps) => (
  <Icon {...p} strokeWidth={2.6}>
    <Path d="M5 12h.01M12 12h.01M19 12h.01" />
  </Icon>
);
export const ArrowUpIcon = (p: IconProps) => (
  <Icon {...p} size={p.size ?? 20} strokeWidth={2.2}>
    <Path d="M12 19V5" />
    <Path d="M6 11l6-6 6 6" />
  </Icon>
);

/** The six lane tabs: active fill, count, and the orange dot on Blocked when it has cards and isn't selected. */
export function LaneTabs({ lanes, selected, alert, onSelect }: { lanes: LaneCount[]; selected: LaneId; alert: boolean; onSelect: (l: LaneId) => void }) {
  const theme = useTheme();
  const k = theme.kanban;
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabs} style={styles.tabsScroll} testID="lane-tabs">
      {lanes.map((l) => {
        const active = l.id === selected;
        const fg = active ? k.tabActiveText : k.tabText;
        const dot = l.id === 'blocked' && alert && l.count > 0 && !active;
        return (
          <Pressable
            key={l.id}
            onPress={() => onSelect(l.id)}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            accessibilityLabel={`${l.label}, ${l.count}${dot ? ', needs attention' : ''}`}
            testID={`lane-tab-${l.id}`}
            style={[
              styles.tab,
              { backgroundColor: active ? k.tabActive : k.tab, borderColor: active ? k.tabActive : theme.chipBorder },
              active && Platform.OS === 'ios' ? { shadowColor: k.tabActive, shadowOpacity: 0.45, shadowRadius: 10, shadowOffset: { width: 0, height: theme.dark ? 0 : 6 } } : null,
            ]}
          >
            {dot && <View style={[styles.dot, { backgroundColor: k.alert }]} testID="blocked-alert-dot" />}
            <Text style={[styles.tabLabel, { color: fg }]}>{l.label}</Text>
            <Text style={[styles.tabCount, { color: fg }]}>{l.count}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

export function AssigneePill({ assignee }: { assignee: string | null }) {
  const k = useTheme().kanban;
  return (
    <View style={[styles.assignee, { backgroundColor: k.assigneeBg }]}>
      <Text style={[styles.assigneeText, { color: k.assigneeText }]}>{assignee ?? 'unassigned'}</Text>
    </View>
  );
}

/** What the bridge says about the lease holding a card (GET /kanban/dispatch `active`, or the detail's lease). */
export type CardLease = { holder: string | null; laneName: string | null; lastAliveAt: number | null };

/**
 * A card: title, optional note (coloured by kind), assignee + age since it entered the lane.
 * With a live lease (§6): a "claimed by … · lane …" line, and the age becomes the heartbeat
 * age ("heartbeat 2m ago"; after 5 min "no heartbeat for 12m" in the warn colour).
 */
export function TaskCard({ task, onPress, now, lease }: { task: KanbanTask; onPress: () => void; now?: number; lease?: CardLease | null }) {
  const theme = useTheme();
  const k = theme.kanban;
  const noteColor = task.noteKind === 'warn' ? k.noteWarn : task.noteKind === 'heartbeat' ? k.noteLive : k.noteInfo;
  const claimed = lease ? claimedLine(lease.holder, lease.laneName) : null;
  const hb = lease && now !== undefined ? heartbeatLine(lease.lastAliveAt, now) : null;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      testID={`task-card-${task.id}`}
      style={({ pressed }) => [cardStyle(theme), styles.card, { backgroundColor: k.card, borderColor: k.cardBorder, opacity: pressed ? 0.8 : 1 }]}
    >
      <Text style={[styles.cardTitle, { color: theme.text }]}>{task.title}</Text>
      {task.note ? <Text style={[styles.cardNote, { color: noteColor }]}>{task.note}</Text> : null}
      <View style={styles.cardFoot}>
        <AssigneePill assignee={task.assignee} />
        <View style={styles.flex} />
        {hb ? (
          <Text style={[styles.age, { color: hb.stale ? k.noteWarn : k.noteInfo }]} testID={`card-heartbeat-${task.id}`}>
            {hb.text}
          </Text>
        ) : (
          <Text style={[styles.age, { color: k.noteInfo }]}>{relativeTime(task.movedAt, now)}</Text>
        )}
      </View>
      {claimed ? (
        <Text style={[styles.claimed, { color: k.noteInfo }]} numberOfLines={1} testID={`card-claimed-${task.id}`}>
          {claimed}
        </Text>
      ) : null}
    </Pressable>
  );
}

export function LanePill({ lane }: { lane: LaneId }) {
  const p = useTheme().kanban.lane[lane];
  return (
    <View style={[styles.statusPill, { backgroundColor: p.bg }]} testID="status-pill">
      <Text style={[styles.statusText, { color: p.fg }]}>{laneLabel(lane)}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  tabsScroll: { flexGrow: 0 },
  tabs: { paddingTop: 8, paddingHorizontal: 20, paddingBottom: 14, gap: 8 },
  tab: { height: 44, borderRadius: 22, borderWidth: 1, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  tabLabel: { fontSize: 15, ...font('500') },
  tabCount: { fontSize: 15, ...font('400'), opacity: 0.75 },
  card: { padding: 16, borderRadius: radii.card },
  cardTitle: { fontSize: 16, lineHeight: 22, ...font('500') },
  cardNote: { marginTop: 6, fontSize: 14, lineHeight: 20, ...font('400') },
  cardFoot: { marginTop: 10, flexDirection: 'row', alignItems: 'center', gap: 8 },
  assignee: { paddingVertical: 3, paddingHorizontal: 9, borderRadius: 10 },
  assigneeText: { fontSize: 13, ...font('500') },
  age: { ...typography.meta },
  claimed: { marginTop: 8, fontSize: 12, ...font('400') },
  statusPill: { paddingVertical: 5, paddingHorizontal: 11, borderRadius: 12 },
  statusText: { fontSize: 13, ...font('500') },
});

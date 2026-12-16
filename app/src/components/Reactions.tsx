/**
 * RX-CHIPS: Slack-style reactions. The five chips live in the long-press sheet
 * (ReactionRow); the bubble shows at most one pill for a recorded reaction
 * (ReactionPill). Labels, order and a11y come from lib/reactions.ts only.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { ChatItem } from '@/lib/chat';
import type { ReactionKind } from '@/lib/protocol';
import { CHIP_A11Y, CHIP_LABELS, CHIP_ORDER, isAnswer } from '@/lib/reactions';
import { fonts, useTheme } from './theme';

/**
 * 👍 👎 Yes No Too long, as a row in the message sheet. A chip closes the sheet first
 * (like every menu item), then reacts. Once an answer chip was used, the row collapses
 * to it, display-only (the turn is the record).
 */
export function ReactionRow({
  item,
  reaction,
  onReact,
  onClose,
}: {
  item: ChatItem;
  reaction: ReactionKind | null;
  onReact: (item: ChatItem, kind: ReactionKind) => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const answered = reaction !== null && isAnswer(reaction);
  const kinds = answered ? [reaction] : CHIP_ORDER;
  return (
    <View style={styles.row} testID={`chips-${item.id}`}>
      {kinds.map((k) => {
        const on = reaction === k;
        return (
          <Pressable
            key={k}
            testID={`react-${k}`}
            onPress={
              answered
                ? undefined
                : () => {
                    onClose();
                    onReact(item, k);
                  }
            }
            disabled={answered}
            accessibilityRole="button"
            accessibilityLabel={CHIP_A11Y[k]}
            accessibilityState={{ selected: on, disabled: answered }}
            hitSlop={CHIP_HIT_SLOP}
            style={({ pressed }) => [
              styles.chip,
              { borderColor: on ? theme.accent : theme.border, backgroundColor: on ? theme.accent : theme.surface, opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <Text style={[styles.chipText, { color: on ? theme.accentText : theme.text }]}>{CHIP_LABELS[k]}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * The one recorded reaction under a reply. Tapping an ack (👍/👎) clears it through the
 * same react path (optimistic, reverted on error); an answer pill is display-only.
 */
export function ReactionPill({
  item,
  reaction,
  onReact,
}: {
  item: ChatItem;
  reaction: ReactionKind;
  onReact: (item: ChatItem, kind: ReactionKind) => void;
}) {
  const theme = useTheme();
  const answer = isAnswer(reaction);
  return (
    <Pressable
      testID={`reaction-pill-${item.id}`}
      onPress={answer ? undefined : () => onReact(item, reaction)}
      disabled={answer}
      accessibilityRole={answer ? 'text' : 'button'}
      accessibilityLabel={answer ? CHIP_A11Y[reaction] : `${CHIP_A11Y[reaction]}. Tap to remove`}
      accessibilityState={{ selected: true, disabled: answer }}
      style={({ pressed }) => [styles.pillTarget, { opacity: pressed ? 0.7 : 1 }]}
    >
      <View style={[styles.pill, { borderColor: theme.accent, backgroundColor: theme.surface }]}>
        <Text style={[styles.pillText, { color: theme.text }]}>{CHIP_LABELS[reaction]}</Text>
      </View>
    </Pressable>
  );
}

// RX-PILLS: the visual chip is 36 tall; the slop keeps the tap target at 44.
const CHIP_HIT_SLOP = { top: 4, bottom: 4 };

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 10 },
  chip: { minHeight: 36, minWidth: 44, paddingVertical: 0, paddingHorizontal: 14, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center' },
  chipText: { fontSize: 15, fontFamily: fonts.regular },
  // 44 pt tap target around a compact pill.
  pillTarget: { alignSelf: 'flex-start', minHeight: 44, minWidth: 44, justifyContent: 'center', marginTop: 2 },
  pill: { minHeight: 28, paddingHorizontal: 10, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center' },
  pillText: { fontSize: 14, fontFamily: fonts.regular },
});

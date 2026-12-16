/**
 * RD lane `launcher`: 2-column grid of saved prompts from `useSavedPrompts()`.
 * Capped at 5 prompts + "Save prompt" = 6 tiles (3 even rows) so Recent chats stay above the fold.
 * Tap = send prompt (C4); when offline, tap still invokes `onSendPrompt` so the user sees the
 * offline notice rather than a silent no-op. Long-press = put prompt text into the input field.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '@/components/theme';
import type { SavedPrompt } from '@/lib/commands';

export const MAX_LAUNCHER_PROMPTS = 5;

export type PromptGridProps = {
  prompts: SavedPrompt[];
  /** Visual dim when offline; taps still fire `onSendPrompt` so the screen shows its offline notice. */
  offline?: boolean;
  /** Suppresses taps while a send is already in flight. */
  sending?: boolean;
  onSendPrompt: (prompt: SavedPrompt) => void;
  onPrefillPrompt: (prompt: SavedPrompt) => void;
  onManage: () => void;
};

type GridTile = { kind: 'prompt'; prompt: SavedPrompt } | { kind: 'add' };

function promptGlyph(title: string): string {
  const ch = title.trim()[0];
  return ch ? ch.toUpperCase() : '·';
}

export function PromptGrid({
  prompts,
  offline = false,
  sending = false,
  onSendPrompt,
  onPrefillPrompt,
  onManage,
}: PromptGridProps) {
  const theme = useTheme();
  const visible = prompts.slice(0, MAX_LAUNCHER_PROMPTS);
  const tiles: GridTile[] = [
    ...visible.map((prompt): GridTile => ({ kind: 'prompt', prompt })),
    { kind: 'add' },
  ];

  const rows: GridTile[][] = [];
  for (let i = 0; i < tiles.length; i += 2) {
    rows.push(tiles.slice(i, i + 2));
  }

  return (
    <View style={styles.section} testID="launcher-prompt-grid">
      <View style={styles.header}>
        <Text style={[styles.tag, { color: theme.textDim }]} accessibilityRole="header">
          Pinned prompts
        </Text>
        <Pressable
          onPress={onManage}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={prompts.length > visible.length ? `Edit all ${prompts.length} prompts` : 'Edit pinned prompts'}
          testID="launcher-prompts-manage"
          style={styles.manageBtn}
        >
          <Text style={[styles.manageText, { color: theme.accent }]}>
            {prompts.length > visible.length ? `All (${prompts.length})` : 'Edit'}
          </Text>
        </Pressable>
      </View>

      <View style={styles.grid}>
        {rows.map((row, rowIdx) => (
          <View key={rowIdx} style={styles.row}>
            {row.map((tile) => {
              if (tile.kind === 'add') {
                return (
                  <Pressable
                    key="__add__"
                    onPress={onManage}
                    accessibilityRole="button"
                    accessibilityLabel="Save prompt"
                    testID="launcher-prompt-add"
                    style={({ pressed }) => [
                      styles.tile,
                      styles.addTile,
                      {
                        borderColor: theme.chipBorder,
                        backgroundColor: pressed ? theme.surfaceAlt : 'transparent',
                      },
                    ]}
                  >
                    <Text style={[styles.addPlus, { color: theme.textDim }]}>+</Text>
                    <Text style={[styles.addLabel, { color: theme.textDim }]}>Save prompt</Text>
                  </Pressable>
                );
              }
              const p = tile.prompt;
              return (
                <Pressable
                  key={p.id}
                  onPress={() => {
                    if (!sending) onSendPrompt(p);
                  }}
                  onLongPress={() => onPrefillPrompt(p)}
                  accessibilityRole="button"
                  accessibilityLabel={p.title}
                  accessibilityHint={
                    offline
                      ? 'Offline. Tap for connection notice, or hold to put in message box'
                      : 'Tap to send, hold to put in message box'
                  }
                  accessibilityState={{ disabled: sending }}
                  testID={`launcher-prompt-${p.id}`}
                  style={({ pressed }) => [
                    styles.tile,
                    {
                      borderColor: theme.chipBorder,
                      backgroundColor: pressed ? theme.surfaceAlt : 'transparent',
                      opacity: offline || sending ? 0.65 : 1,
                    },
                  ]}
                >
                  <View
                    style={[styles.iconBox, { backgroundColor: theme.surfaceAlt }]}
                    accessibilityElementsHidden
                    importantForAccessibility="no"
                  >
                    <Text style={[styles.iconGlyph, { color: theme.textDim }]}>{promptGlyph(p.title)}</Text>
                  </View>
                  <Text style={[styles.tileTitle, { color: theme.text }]} numberOfLines={2}>
                    {p.title}
                  </Text>
                </Pressable>
              );
            })}
            {row.length === 1 && <View style={styles.spacer} />}
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 8 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 32,
  },
  tag: {
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.66,
    textTransform: 'uppercase',
  },
  manageBtn: {
    minHeight: 44,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'flex-end',
  },
  manageText: {
    fontSize: 13,
    fontWeight: '600',
  },
  grid: { gap: 8 },
  row: { flexDirection: 'row', gap: 8 },
  tile: {
    flex: 1,
    minHeight: 68,
    borderWidth: 1.5,
    borderRadius: 14,
    padding: 11,
    justifyContent: 'space-between',
    gap: 6,
  },
  iconBox: {
    width: 22,
    height: 22,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconGlyph: {
    fontSize: 11,
    fontWeight: '600',
  },
  tileTitle: {
    fontSize: 13,
    fontWeight: '500',
    lineHeight: 17,
  },
  addTile: {
    borderStyle: 'dashed',
  },
  addPlus: {
    fontSize: 18,
    lineHeight: 22,
    fontWeight: '500',
  },
  addLabel: {
    fontSize: 13,
    fontWeight: '500',
  },
  spacer: { flex: 1 },
});

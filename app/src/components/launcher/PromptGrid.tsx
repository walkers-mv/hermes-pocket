/**
 * RD lane `launcher`: 2-column grid of saved prompts from `useSavedPrompts()`.
 * Tap = send prompt immediately (C4). Long-press = put prompt text into the input field.
 */
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '@/components/theme';
import type { SavedPrompt } from '@/lib/commands';

export const MAX_LAUNCHER_PROMPTS = 6;

export type PromptGridProps = {
  prompts: SavedPrompt[];
  /** Disable direct tap-to-send when offline or already sending; long-press still prefills. */
  sendDisabled?: boolean;
  onSendPrompt: (prompt: SavedPrompt) => void;
  onPrefillPrompt: (prompt: SavedPrompt) => void;
  onManage: () => void;
};

type GridTile = { kind: 'prompt'; prompt: SavedPrompt } | { kind: 'add' };

export function PromptGrid({
  prompts,
  sendDisabled = false,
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
              const showSub = p.text.trim() !== p.title.trim();
              return (
                <Pressable
                  key={p.id}
                  onPress={() => {
                    if (!sendDisabled) onSendPrompt(p);
                  }}
                  onLongPress={() => onPrefillPrompt(p)}
                  accessibilityRole="button"
                  accessibilityLabel={p.title}
                  accessibilityHint={
                    sendDisabled
                      ? 'Offline. Hold to put in message box'
                      : 'Tap to send, hold to put in message box'
                  }
                  accessibilityState={{ disabled: sendDisabled }}
                  testID={`launcher-prompt-${p.id}`}
                  style={({ pressed }) => [
                    styles.tile,
                    {
                      borderColor: theme.chipBorder,
                      backgroundColor: pressed ? theme.surfaceAlt : theme.surface,
                      opacity: sendDisabled ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.tileTitle, { color: theme.text }]} numberOfLines={2}>
                    {p.title}
                  </Text>
                  {showSub ? (
                    <Text style={[styles.tileSub, { color: theme.textDim }]} numberOfLines={1}>
                      {p.text}
                    </Text>
                  ) : null}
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
  section: { gap: 10 },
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
  grid: { gap: 10 },
  row: { flexDirection: 'row', gap: 10 },
  tile: {
    flex: 1,
    minHeight: 74,
    borderWidth: 1.5,
    borderRadius: 14,
    padding: 12,
    justifyContent: 'space-between',
    gap: 4,
  },
  tileTitle: {
    fontSize: 14,
    fontWeight: '600',
    lineHeight: 19,
  },
  tileSub: {
    fontSize: 12,
    lineHeight: 16,
  },
  addTile: {
    borderStyle: 'dashed',
  },
  addPlus: {
    fontSize: 18,
    lineHeight: 20,
    fontWeight: '500',
  },
  addLabel: {
    fontSize: 13,
    fontWeight: '500',
  },
  spacer: { flex: 1 },
});

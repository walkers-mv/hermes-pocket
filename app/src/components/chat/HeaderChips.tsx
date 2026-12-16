/**
 * RD-A2 (wireframe pin 1): the chat header's title with three chips under it:
 * `model ▾` (ModelSheet), `all tools ▾` / `<n> tools ▾` (this chat's sticky tool
 * narrowing), `ctx 38%` (ContextSheet; "ctx —" while unknown). Each chip is a 44 dp
 * touch target (hitSlop around a compact pill).
 */
import { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { contextChip, shortModel, type ContextInfo } from '@/lib/chatSurface';
import { useTheme } from '../theme';

type Props = {
  title: string;
  /** Current model name (from the context route); null → "model". Hidden chip when onModel is absent. */
  model: string | null;
  onModel?: () => void;
  /** "all tools" / "3 tools"; null hides the chip (no toolset list). */
  toolsLabel: string | null;
  toolsNarrowed: boolean;
  onTools?: () => void;
  context: ContextInfo | null;
  onContext?: () => void;
};

function HeaderChipsImpl({ title, model, onModel, toolsLabel, toolsNarrowed, onTools, context, onContext }: Props) {
  const theme = useTheme();
  const ctx = contextChip(context);
  const ctxColor = ctx.level === 'high' ? theme.danger : ctx.level === 'warn' ? theme.warnText : theme.textDim;
  return (
    <View style={styles.wrap} testID="chat-header">
      <Text style={[styles.title, { color: theme.text }]} numberOfLines={1} accessibilityRole="header">
        {title}
      </Text>
      <View style={styles.chips}>
        {onModel && (
          <Chip testID="chip-model" label={`${shortModel(model)} ▾`} a11y={`Model: ${model ?? 'default'}. Change`} onPress={onModel} />
        )}
        {toolsLabel !== null && onTools && (
          <Chip
            testID="chip-tools"
            label={`${toolsLabel} ▾`}
            a11y={`Tools: ${toolsLabel}${toolsNarrowed ? ', narrowed for this chat' : ''}. Change`}
            onPress={onTools}
            color={toolsNarrowed ? theme.accent : undefined}
          />
        )}
        <Chip testID="chip-context" label={ctx.label} a11y={ctx.a11y} onPress={onContext} color={ctxColor} />
      </View>
    </View>
  );
}

function Chip({ label, a11y, onPress, testID, color }: { label: string; a11y: string; onPress?: () => void; testID: string; color?: string }) {
  const theme = useTheme();
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      disabled={!onPress}
      hitSlop={{ top: 12, bottom: 12, left: 2, right: 2 }}
      accessibilityRole="button"
      accessibilityLabel={a11y}
      style={({ pressed }) => [styles.chip, { backgroundColor: theme.surface, opacity: pressed ? 0.7 : 1 }]}
    >
      <Text style={[styles.chipText, { color: color ?? theme.textDim }]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

export const HeaderChips = memo(HeaderChipsImpl);

const styles = StyleSheet.create({
  wrap: { flex: 1, minWidth: 0, gap: 4, paddingVertical: 2 },
  title: { fontSize: 16, fontWeight: '600' },
  chips: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  chip: { borderRadius: 10, paddingHorizontal: 8, paddingVertical: 2, maxWidth: 150 },
  chipText: { fontSize: 11, fontVariant: ['tabular-nums'] },
});

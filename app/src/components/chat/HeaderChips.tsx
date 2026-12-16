/**
 * RD-A2 (wireframe pin 1): the chip bar under the chat's title: `model ▾`
 * (ModelSheet), `all tools ▾` / `<n> tools ▾` (this chat's sticky tool narrowing),
 * `ctx 38%` (ContextSheet; "ctx —" while unknown). It sits directly under the native
 * header (which keeps the title, back and the right-hand buttons) with the
 * wireframe's bottom divider. Each chip's touch area is the full 44 dp row height;
 * the model chip is the one that shrinks, so tools and ctx always stay whole.
 */
import { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { contextChip, shortModel, type ContextInfo } from '@/lib/chatSurface';
import { fonts, font, useTheme } from '../theme';

type Props = {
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

function HeaderChipsImpl({ model, onModel, toolsLabel, toolsNarrowed, onTools, context, onContext }: Props) {
  const theme = useTheme();
  const ctx = contextChip(context);
  const ctxColor = ctx.level === 'high' ? theme.danger : ctx.level === 'warn' ? theme.warnText : theme.textDim;
  return (
    <View style={[styles.bar, { borderBottomColor: theme.border }]} testID="chat-header">
      {onModel && (
        <Chip testID="chip-model" label={`${shortModel(model)} ▾`} a11y={`Model: ${model ?? 'default'}. Change`} onPress={onModel} shrink />
      )}
      {toolsLabel !== null && onTools && (
        <Chip
          testID="chip-tools"
          label={`${toolsLabel} ▾`}
          a11y={`Tools: ${toolsLabel}${toolsNarrowed ? ', narrowed for this chat' : ''}. Change`}
          onPress={onTools}
          color={toolsNarrowed ? theme.link : undefined}
        />
      )}
      <Chip testID="chip-context" label={ctx.label} a11y={ctx.a11y} onPress={onContext} color={ctxColor} />
    </View>
  );
}

function Chip({
  label,
  a11y,
  onPress,
  testID,
  color,
  shrink = false,
}: {
  label: string;
  a11y: string;
  onPress?: () => void;
  testID: string;
  color?: string;
  shrink?: boolean;
}) {
  const theme = useTheme();
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      disabled={!onPress}
      accessibilityRole="button"
      accessibilityLabel={a11y}
      style={({ pressed }) => [styles.touch, shrink ? styles.shrink : styles.fixed, { opacity: pressed ? 0.7 : 1 }]}
    >
      <View style={[styles.pill, { backgroundColor: theme.surface, borderColor: theme.chipBorder }]}>
        <Text style={[styles.chipText, font('500'), { color: color ?? theme.textDim }]} numberOfLines={1}>
          {label}
        </Text>
      </View>
    </Pressable>
  );
}

export const HeaderChips = memo(HeaderChipsImpl);

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, minHeight: 44, borderBottomWidth: StyleSheet.hairlineWidth },
  touch: { minHeight: 44, justifyContent: 'center' },
  shrink: { flexShrink: 1, minWidth: 0 },
  fixed: { flexShrink: 0 },
  pill: { borderRadius: 12, borderWidth: 1, paddingHorizontal: 10, paddingVertical: 4 },
  chipText: { fontSize: 12, fontVariant: ['tabular-nums'], fontFamily: fonts.regular },
});

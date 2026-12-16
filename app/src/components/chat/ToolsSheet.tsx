/**
 * RD-A2: the tools chip's sheet. Where the bridge supports per-message toolsets
 * (S4 tool_toggles), switches for the enabled toolsets, sticky for this chat on
 * this phone and sent with every message (moved out of the composer). Otherwise
 * the read-only platform list (ToolScopeSheet).
 */
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import type { Toolset as ScopeToolset } from '@/lib/chatSurface';
import { isOn, narrowed, type ToggleState, type Toolset } from '@/lib/toolToggles';
import { ToolScopeSheet } from '../ContextMeter';
import { Sheet } from '../Sheet';
import { fonts, useTheme } from '../theme';

type Props = {
  visible: boolean;
  onClose: () => void;
  /** Toggles work on this box. */
  togglable: boolean;
  /** Every toolset (for the read-only list). */
  scope: ScopeToolset[] | null;
  /** The enabled ones (switches). */
  toolsets: Toolset[];
  toggles: ToggleState;
  onFlip: (name: string) => void;
  onReset: () => void;
  /** F4: a restriction is stored but the list/capability isn't known yet. */
  pending?: boolean;
  /** R3: the stored choice leaves none of the box's current tools on: pick some, or use all. */
  conflict?: boolean;
};

const CONFLICT_HINT = 'The tools this chat was limited to aren’t on the box any more, so messages wait. Switch on the tools Hermes may use, or use all tools.';

export function ToolsSheet({ visible, onClose, togglable, scope, toolsets, toggles, onFlip, onReset, pending = false, conflict = false }: Props) {
  const theme = useTheme();
  if (pending && !(conflict && togglable && toolsets.length >= 2)) {
    return (
      <Sheet visible={visible} title="Tools for this chat" onClose={onClose}>
        <Text testID="tools-pending" style={[styles.hint, { color: theme.textDim }]}>
          {conflict
            ? CONFLICT_HINT
            : 'This chat uses fewer tools, and the box’s tool list isn’t loaded yet, so messages wait. Use all tools to send now without the restriction.'}
        </Text>
        <Pressable
          onPress={onReset}
          accessibilityRole="button"
          accessibilityLabel="Use all tools"
          testID="tools-reset"
          style={({ pressed }) => [styles.reset, { borderTopColor: theme.border, opacity: pressed ? 0.6 : 1 }]}
        >
          <Text style={{ color: theme.link, fontFamily: fonts.semibold }}>Use all tools</Text>
        </Pressable>
      </Sheet>
    );
  }
  if (!togglable || toolsets.length < 2) return <ToolScopeSheet visible={visible} onClose={onClose} toolsets={scope} />;
  const isNarrowed = narrowed(toggles, toolsets);
  const onCount = toolsets.filter((t) => isOn(toggles, t.name)).length;
  return (
    <Sheet visible={visible} title="Tools for this chat" onClose={onClose}>
      {conflict && (
        <Text testID="tools-conflict" style={[styles.hint, { color: theme.danger }]}>
          {CONFLICT_HINT}
        </Text>
      )}
      <Text style={[styles.hint, { color: theme.textDim }]}>
        Switch off tools Hermes shouldn’t use in this chat. It sticks to this chat on this phone and goes with every message. At least one tool stays on.
      </Text>
      <ScrollView style={styles.list} testID="tools-sheet">
        {toolsets.map((t) => (
          <View key={t.name} style={[styles.row, { borderTopColor: theme.border }]}>
            <View style={styles.flex}>
              <Text style={{ color: theme.text, fontSize: 16, fontFamily: fonts.regular }}>{t.label}</Text>
              {t.description && (
                <Text style={{ color: theme.textDim, fontSize: 13, fontFamily: fonts.regular }} numberOfLines={2}>
                  {t.description}
                </Text>
              )}
            </View>
            <Switch
              value={isOn(toggles, t.name)}
              onValueChange={() => onFlip(t.name)}
              // The last one on can't go off (an empty set is refused by the box).
              disabled={isOn(toggles, t.name) && onCount <= 1}
              accessibilityLabel={t.label}
              accessibilityHint={isOn(toggles, t.name) && onCount <= 1 ? 'At least one tool stays on' : undefined}
              testID={`tool-switch-${t.name}`}
            />
          </View>
        ))}
      </ScrollView>
      {(isNarrowed || conflict) && (
        <Pressable
          onPress={onReset}
          accessibilityRole="button"
          accessibilityLabel="Use all tools"
          testID="tools-reset"
          style={({ pressed }) => [styles.reset, { borderTopColor: theme.border, opacity: pressed ? 0.6 : 1 }]}
        >
          <Text style={{ color: theme.link, fontFamily: fonts.semibold }}>Use all tools</Text>
        </Pressable>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  hint: { fontSize: 13, lineHeight: 18, marginBottom: 8, fontFamily: fonts.regular },
  list: { maxHeight: 420 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, borderTopWidth: StyleSheet.hairlineWidth },
  reset: { minHeight: 44, justifyContent: 'center', borderTopWidth: StyleSheet.hairlineWidth },
});

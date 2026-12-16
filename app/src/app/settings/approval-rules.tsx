/**
 * Settings → Approval rules (W3-A). One set of rules for Telegram, cron and the app
 * (D8: they live in the box's Hermes config). Every change goes through a confirm
 * sheet that shows the exact diff, then a PUT with the etag (lib/approvalRules.ts).
 */
import { useCallback, useEffect, useMemo, useReducer, useState, type ReactNode } from 'react';
import { ActivityIndicator, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Sheet } from '@/components/Sheet';
import { GlassCard } from '@/components/glass';
import { font, radii, typography, useTheme, type Theme } from '@/components/theme';
import { SectionLabel, youText } from '@/components/you/kit';
import { RulesBanner } from '@/components/RulesBanner';
import { useApp } from '@/lib/AppContext';
import {
  COPY,
  diffText,
  globError,
  initialRulesState,
  loadRules,
  RULE_LABEL,
  RULES,
  RulesApi,
  rulesReducer,
  saveRules,
  suggestionText,
  visibleSuggestions,
  type CustomRow,
  type CustomRule,
  type Edit,
  type PatternRow,
  type Rule,
  type RulesState,
} from '@/lib/approvalRules';
import { cache } from '@/lib/cache';

export default function ApprovalRulesScreen() {
  const theme = useTheme();
  const { client, health, reportError } = useApp();
  // HARDEN R1: /health says whether Hermes enforces Block rules (a 501 here is the same cause).
  const rulesHealth = health && health !== 'error' ? health.rules : null;
  const api = useMemo(() => (client ? new RulesApi(client) : null), [client]);
  const [state, dispatch] = useReducer(rulesReducer, initialRulesState);
  const [refreshing, setRefreshing] = useState(false);
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set(cache.dismissedSuggestions()));
  const [editor, setEditor] = useState<{ from: string | null; glob: string; rule: CustomRule } | null>(null);

  const reload = useCallback(async () => {
    if (api) await loadRules(api, dispatch, null, reportError);
  }, [api, reportError]);
  useEffect(() => {
    void reload();
  }, [reload]);

  const propose = (edit: Edit) => dispatch({ type: 'propose', edit });
  const save = async () => {
    if (!api) return;
    await saveRules(api, state, dispatch, reportError);
  };
  const dismiss = (key: string) => {
    const next = new Set(dismissed).add(key);
    setDismissed(next);
    cache.setDismissedSuggestions([...next]);
  };

  if (state.phase === 'loading') {
    return (
      <Centered>
        <ActivityIndicator color={theme.textDim} />
        {state.notice ? <Text style={[styles.centerText, { color: theme.textDim }]}>{state.notice}</Text> : null}
      </Centered>
    );
  }
  if (state.phase === 'unavailable') {
    return (
      <Centered>
        <RulesBanner rules={rulesHealth} />
        <Text style={[styles.centerTitle, { color: theme.text }]} testID="rules-unavailable">
          {COPY.unavailable}
        </Text>
        <Text style={[styles.centerText, { color: theme.textDim }]}>{COPY.unavailableDetail}</Text>
      </Centered>
    );
  }
  if (state.phase === 'error') {
    return (
      <Centered>
        <Text style={[styles.centerTitle, { color: theme.text }]}>Couldn’t load the rules</Text>
        <Text style={[styles.centerText, { color: theme.textDim }]}>{state.message}</Text>
        <Pressable onPress={() => void reload()} accessibilityRole="button" style={styles.link}>
          <Text style={[youText.link, { color: theme.link }]}>Try again</Text>
        </Pressable>
      </Centered>
    );
  }

  const { doc, pending, saving, notice } = state;
  const locked = saving || pending !== null;
  const suggestions = visibleSuggestions(doc, dismissed);
  const hard = doc.patterns.filter((p) => p.hardline);
  const editable = doc.patterns.filter((p) => !p.hardline);

  return (
    <SafeAreaView edges={['bottom']} style={styles.flex}>
      <ScrollView
        contentContainerStyle={styles.body}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={async () => {
              setRefreshing(true);
              await reload();
              setRefreshing(false);
            }}
            tintColor={theme.textDim}
          />
        }
      >
        <RulesBanner rules={rulesHealth} />
        <Text style={[styles.intro, { color: theme.textDim }]}>
          These rules apply everywhere Hermes asks for approval: Telegram, scheduled jobs and this app. Auto runs the command
          without asking, Ask waits for you, Block refuses it.
        </Text>
        {notice ? (
          <Pressable
            onPress={() => dispatch({ type: 'dismiss_notice' })}
            accessibilityRole="alert"
            accessibilityHint="Tap to dismiss"
            testID="rules-notice"
            style={[styles.note, { backgroundColor: theme.warnBg }]}
          >
            <Text style={[youText.meta, { color: theme.warnText }]}>{notice}</Text>
          </Pressable>
        ) : null}

        <Section title="Mode">
          <Row label="Approval mode" value={doc.mode ?? 'Not set'} theme={theme} />
          {doc.mode === 'smart' ? (
            <View style={[styles.note, { backgroundColor: theme.warnBg }]} testID="smart-banner">
              <Text style={[youText.meta, { color: theme.warnText }]}>{COPY.smartBanner}</Text>
              <Pressable onPress={() => propose({ type: 'mode', mode: 'manual' })} disabled={locked} accessibilityRole="button" style={styles.link}>
                <Text style={[youText.link, { color: theme.link }]}>{COPY.switchToManual}</Text>
              </Pressable>
            </View>
          ) : null}
          <Row label="Scheduled jobs (cron_mode, read-only)" value={doc.cronMode ?? 'Not set'} theme={theme} testID="cron-mode" />
        </Section>

        {suggestions.length > 0 && (
          <Section title="Suggestions">
            {suggestions.map((s) => (
              <View key={s.key} style={styles.suggestion} testID={`suggestion-${s.key}`}>
                <Text style={[styles.suggestionText, { color: theme.text }]}>{suggestionText(s)}</Text>
                <View style={styles.buttons}>
                  <Pressable onPress={() => dismiss(s.key)} accessibilityRole="button" hitSlop={8}>
                    <Text style={[youText.link, font('500'), { color: theme.textDim }]}>Dismiss</Text>
                  </Pressable>
                  <Pressable onPress={() => propose({ type: 'pattern', key: s.key, rule: 'auto' })} disabled={locked} accessibilityRole="button" hitSlop={8}>
                    <Text style={[youText.link, { color: theme.link }]}>Accept</Text>
                  </Pressable>
                </View>
              </View>
            ))}
          </Section>
        )}

        <Section title="Command categories">
          {editable.map((p) => (
            <PatternItem key={p.key} p={p} theme={theme} disabled={locked} onPick={(rule) => propose({ type: 'pattern', key: p.key, rule })} />
          ))}
          {editable.length === 0 && <Text style={[styles.dim, { color: theme.textDim }]}>The box reported no categories.</Text>}
        </Section>

        {hard.length > 0 && (
          <Section title="Always blocked">
            <Text style={[styles.dim, { color: theme.textDim }]}>{COPY.hardline}</Text>
            {hard.map((p) => (
              <View key={p.key} style={styles.patternRow} testID={`hardline-${p.key}`} accessibilityLabel={`${p.description}, always blocked, locked`}>
                <Text style={[styles.patternLabel, { color: theme.text }]}>🔒 {p.description}</Text>
                <Text style={[styles.lockedTag, { color: theme.danger }]}>Block (locked)</Text>
              </View>
            ))}
          </Section>
        )}

        <Section title="Your command rules">
          {doc.custom.length === 0 && (
            <Text style={[styles.dim, { color: theme.textDim }]}>
              None yet. A rule matches a command pattern, e.g. <Text style={styles.mono}>git status*</Text>.
            </Text>
          )}
          {doc.custom.map((c) => (
            <CustomItem
              key={c.glob}
              c={c}
              theme={theme}
              disabled={locked}
              onEdit={() => setEditor({ from: c.glob, glob: c.glob, rule: c.rule })}
              onDelete={() => propose({ type: 'custom_delete', glob: c.glob })}
            />
          ))}
          <Pressable
            onPress={() => setEditor({ from: null, glob: '', rule: 'auto' })}
            disabled={locked}
            accessibilityRole="button"
            style={styles.link}
            testID="add-custom"
          >
            <Text style={[youText.link, { color: theme.link }]}>Add a rule…</Text>
          </Pressable>
        </Section>
      </ScrollView>

      <GlobEditor
        key={editor ? `${editor.from ?? 'new'}` : 'closed'}
        value={editor}
        existing={doc.custom}
        onClose={() => setEditor(null)}
        onDone={(glob, rule) => {
          const from = editor?.from ?? null;
          setEditor(null);
          propose(from === null ? { type: 'custom_add', glob, rule } : { type: 'custom_edit', from, glob, rule });
        }}
      />
      <ConfirmSheet state={state} onCancel={() => dispatch({ type: 'cancel' })} onSave={() => void save()} />
    </SafeAreaView>
  );
}

function ConfirmSheet({ state, onCancel, onSave }: { state: RulesState; onCancel: () => void; onSave: () => void }) {
  const theme = useTheme();
  const pending = state.phase === 'ready' ? state.pending : null;
  const saving = state.phase === 'ready' && state.saving;
  return (
    <Sheet visible={pending !== null} title="Save this change?" onClose={saving ? () => undefined : onCancel}>
      <View testID="confirm-sheet">
        <Text style={[styles.dim, { color: theme.textDim }]}>This changes the box’s Hermes config:</Text>
        {pending?.diff.map((d, i) => (
          <Text key={i} style={[styles.diffLine, { color: theme.text }]} testID="diff-line">
            • {diffText(d)}
          </Text>
        ))}
        <View style={[styles.buttons, styles.sheetButtons]}>
          <Pressable onPress={onCancel} disabled={saving} accessibilityRole="button" hitSlop={8}>
            <Text style={[youText.link, font('500'), { color: theme.textDim }]}>Cancel</Text>
          </Pressable>
          <Pressable onPress={onSave} disabled={saving} accessibilityRole="button" hitSlop={8} testID="confirm-save">
            {saving ? <ActivityIndicator color={theme.link} /> : <Text style={[youText.link, { color: theme.link }]}>Save</Text>}
          </Pressable>
        </View>
      </View>
    </Sheet>
  );
}

function GlobEditor({
  value,
  existing,
  onClose,
  onDone,
}: {
  value: { from: string | null; glob: string; rule: CustomRule } | null;
  existing: CustomRow[];
  onClose: () => void;
  onDone: (glob: string, rule: CustomRule) => void;
}) {
  const theme = useTheme();
  // Remounted per target via `key`, so the initial state is enough.
  const [glob, setGlob] = useState(value?.glob ?? '');
  const [rule, setRule] = useState<CustomRule>(value?.rule ?? 'auto');
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    const err = globError(glob, existing, value?.from ?? undefined);
    if (err) {
      setError(err);
      return;
    }
    onDone(glob.trim(), rule);
  };
  return (
    <Sheet visible={value !== null} title={value?.from ? 'Edit rule' : 'New rule'} onClose={onClose}>
      <Text style={[styles.dim, { color: theme.textDim }]}>Command pattern (* matches anything)</Text>
      <TextInput
        value={glob}
        onChangeText={(t) => {
          setGlob(t);
          setError(null);
        }}
        autoFocus
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="git status*"
        placeholderTextColor={theme.textDim}
        testID="glob-input"
        style={[styles.input, styles.mono, { color: theme.text, backgroundColor: theme.surface, borderColor: theme.chipBorder }]}
      />
      <Segmented options={['auto', 'block']} value={rule} onPick={(r) => setRule(r as CustomRule)} theme={theme} />
      {error ? <Text style={[youText.meta, styles.errorText, { color: theme.danger }]}>{error}</Text> : null}
      <View style={[styles.buttons, styles.sheetButtons]}>
        <Pressable onPress={onClose} accessibilityRole="button" hitSlop={8}>
          <Text style={[youText.link, font('500'), { color: theme.textDim }]}>Cancel</Text>
        </Pressable>
        <Pressable onPress={submit} accessibilityRole="button" hitSlop={8} testID="glob-done">
          <Text style={[youText.link, { color: theme.link }]}>Review</Text>
        </Pressable>
      </View>
    </Sheet>
  );
}

function PatternItem({ p, theme, disabled, onPick }: { p: PatternRow; theme: Theme; disabled: boolean; onPick: (r: Rule) => void }) {
  return (
    <View style={styles.patternRow} testID={`pattern-${p.key}`}>
      <Text style={[styles.patternLabel, { color: theme.text }]}>{p.description}</Text>
      <Segmented options={RULES} value={p.rule} onPick={(r) => onPick(r as Rule)} theme={theme} disabled={disabled} label={p.description} />
    </View>
  );
}

function CustomItem({ c, theme, disabled, onEdit, onDelete }: { c: CustomRow; theme: Theme; disabled: boolean; onEdit: () => void; onDelete: () => void }) {
  return (
    <View style={styles.customRow} testID={`custom-${c.glob}`}>
      <Text style={[styles.mono, styles.flex, styles.glob, { color: theme.text }]} numberOfLines={2}>
        {c.glob}
      </Text>
      <Text style={[youText.meta, { color: c.rule === 'block' ? theme.danger : theme.textDim }]}>{RULE_LABEL[c.rule]}</Text>
      <Pressable onPress={onEdit} disabled={disabled} accessibilityRole="button" accessibilityLabel={`Edit ${c.glob}`} hitSlop={8}>
        <Text style={[styles.inlineAction, { color: theme.link }]}>Edit</Text>
      </Pressable>
      <Pressable onPress={onDelete} disabled={disabled} accessibilityRole="button" accessibilityLabel={`Delete ${c.glob}`} hitSlop={8}>
        <Text style={[styles.inlineAction, { color: theme.danger }]}>Delete</Text>
      </Pressable>
    </View>
  );
}

function Segmented({
  options,
  value,
  onPick,
  theme,
  disabled,
  label,
}: {
  options: Rule[];
  value: Rule;
  onPick: (r: Rule) => void;
  theme: Theme;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <View style={[styles.segment, { borderColor: theme.chipBorder, backgroundColor: theme.surface }]} accessibilityRole="radiogroup">
      {options.map((o) => {
        const on = o === value;
        return (
          <Pressable
            key={o}
            onPress={() => !on && onPick(o)}
            disabled={disabled}
            accessibilityRole="radio"
            accessibilityState={{ selected: on, disabled }}
            accessibilityLabel={label ? `${label}: ${RULE_LABEL[o]}` : RULE_LABEL[o]}
            style={[styles.segmentItem, on && { backgroundColor: o === 'block' ? theme.danger : theme.accent }]}
          >
            <Text style={[styles.segmentText, on ? font('600') : font('500'), { color: on ? (o === 'block' && !theme.dark ? theme.onDanger : theme.accentText) : theme.text }]}>{RULE_LABEL[o]}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return <View style={styles.center}>{children}</View>;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={styles.section}>
      <SectionLabel>{title.toUpperCase()}</SectionLabel>
      <GlassCard style={styles.card}>{children}</GlassCard>
    </View>
  );
}

function Row({ label, value, theme, testID }: { label: string; value: string; theme: Theme; testID?: string }) {
  return (
    <View style={styles.row} testID={testID}>
      <Text style={[styles.rowLabel, { color: theme.textDim }]}>{label}</Text>
      <Text style={[youText.rowValue, { color: theme.text }]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { paddingHorizontal: 20, paddingTop: 16, paddingBottom: 40 },
  intro: { ...typography.meta, lineHeight: 19, marginBottom: 18, marginHorizontal: 4 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 10 },
  centerTitle: { fontSize: 17, ...font('600'), textAlign: 'center' },
  centerText: { fontSize: 14, lineHeight: 20, ...font('400'), textAlign: 'center' },
  section: { marginBottom: 22 },
  card: { paddingHorizontal: 16, paddingVertical: 8 },
  row: { paddingVertical: 8, gap: 4 },
  rowLabel: { ...typography.meta },
  note: { padding: 10, borderRadius: 12, marginVertical: 6 },
  link: { paddingVertical: 8 },
  dim: { ...typography.meta, lineHeight: 18, paddingVertical: 6 },
  mono: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' },
  glob: { fontSize: 14 },
  suggestion: { paddingVertical: 8, gap: 8 },
  suggestionText: { fontSize: 14, lineHeight: 20, ...font('400') },
  buttons: { flexDirection: 'row', justifyContent: 'flex-end', gap: 24 },
  sheetButtons: { marginTop: 16, marginBottom: 4 },
  patternRow: { paddingVertical: 10, gap: 8 },
  patternLabel: { fontSize: 15, ...font('500') },
  lockedTag: { fontSize: 13, ...font('600') },
  customRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8 },
  inlineAction: { fontSize: 14, ...font('600') },
  segment: { flexDirection: 'row', borderWidth: 1, borderRadius: radii.chip, padding: 3, gap: 3, overflow: 'hidden', alignSelf: 'flex-start' },
  segmentItem: { paddingHorizontal: 16, minHeight: 32, borderRadius: radii.chip - 3, justifyContent: 'center' },
  segmentText: { fontSize: 13 },
  diffLine: { fontSize: 14, lineHeight: 20, ...font('400'), paddingVertical: 3 },
  input: { borderWidth: 1, borderRadius: radii.input, minHeight: 48, paddingHorizontal: 14, paddingVertical: 10, fontSize: 15, marginVertical: 8 },
  errorText: { marginTop: 6 },
});

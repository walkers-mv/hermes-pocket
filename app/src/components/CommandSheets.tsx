/**
 * Sheets behind /model, /skills, /usage and saved prompts. Each loads from the
 * bridge when opened; errors are shown, never papered over.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { BridgeClient } from '@/lib/api';
import { commandErrorText, type SavedPrompt } from '@/lib/commands';
import { modelRows, pricingNote, type ModelRow as ModelRowVM } from '@/lib/modelPrices';
import type { ModelList, Skill, Usage } from '@/lib/protocol';
import { Sheet } from './Sheet';
import { fonts, useTheme } from './theme';

type Load<T> = { state: 'loading' } | { state: 'error'; error: string } | { state: 'ok'; value: T };

/** Loads once on mount. Sheet bodies mount only while open, so each opening reloads. */
function useLoad<T>(fn: () => Promise<T>, onError?: (e: unknown) => void): [Load<T>, (v: T) => void] {
  const [load, setLoad] = useState<Load<T>>({ state: 'loading' });
  useEffect(() => {
    let cancelled = false;
    fn().then(
      (value) => !cancelled && setLoad({ state: 'ok', value }),
      (e) => {
        onError?.(e);
        if (!cancelled) setLoad({ state: 'error', error: commandErrorText(e) });
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load on open only
  }, []);
  return [load, (value: T) => setLoad({ state: 'ok', value })];
}

function Status({ load }: { load: Load<unknown> }) {
  const theme = useTheme();
  if (load.state === 'loading') return <ActivityIndicator style={styles.pad} color={theme.textDim} />;
  if (load.state === 'error') return <Text style={[styles.pad, { color: theme.danger }]}>{load.error}</Text>;
  return null;
}

type Common = { visible: boolean; onClose: () => void; client: BridgeClient; onError?: (e: unknown) => void };
type Body = Omit<Common, 'visible' | 'onClose'>;

export function ModelSheet({ visible, onClose, ...rest }: Common & { sessionId: string }) {
  return (
    <Sheet visible={visible} title="Model for this chat" onClose={onClose}>
      {visible && <ModelBody {...rest} />}
    </Sheet>
  );
}

function ModelBody({ client, sessionId, onError }: Body & { sessionId: string }) {
  const theme = useTheme();
  const [saving, setSaving] = useState<string | null | undefined>(undefined);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [load, setValue] = useLoad<{ list: ModelList; current: string | null }>(
    async () => {
      const [list, current] = await Promise.all([client.models(), client.sessionModel(sessionId)]);
      return { list, current };
    },
    onError,
  );

  const choose = async (model: string | null) => {
    if (load.state !== 'ok' || saving !== undefined) return;
    setSaving(model);
    setSaveError(null);
    try {
      const current = await client.setSessionModel(sessionId, model);
      setValue({ ...load.value, current });
    } catch (e) {
      onError?.(e);
      setSaveError(commandErrorText(e));
    } finally {
      setSaving(undefined);
    }
  };

  const selectable = load.state === 'ok' ? load.value.list.selectable : null;
  const locked = selectable !== null && !selectable.available;
  const models = load.state === 'ok' ? load.value.list.models : null;
  const rows = useMemo(() => (models ? modelRows(models) : []), [models]);
  const current = load.state === 'ok' ? load.value.current : undefined;
  const busy = saving !== undefined;
  const chooseRef = useRef(choose);
  useEffect(() => {
    chooseRef.current = choose;
  });
  const onChoose = useCallback((id: string | null) => chooseRef.current(id), []);
  const renderItem = useCallback(
    ({ item }: { item: ModelRowVM }) => (
      <ModelRowView
        row={item}
        checked={current === item.id}
        saving={saving === item.id}
        locked={locked}
        disabled={locked || busy}
        onChoose={onChoose}
      />
    ),
    [current, saving, locked, busy, onChoose],
  );
  return (
    <>
      <Status load={load} />
      {locked && <Text style={[styles.note, { color: theme.textDim }]}>{selectable?.reason ?? 'Model choice isn’t available on this box.'}</Text>}
      {saveError && <Text style={[styles.note, { color: theme.danger }]}>{saveError}</Text>}
      {load.state === 'ok' && (
        <Text style={[styles.note, { color: theme.textDim }]} testID="model-pricing-note">
          {pricingNote(load.value.list.pricing)}
        </Text>
      )}
      <FlatList
        data={rows}
        keyExtractor={(r) => r.key}
        renderItem={renderItem}
        extraData={renderItem}
        initialNumToRender={16}
        maxToRenderPerBatch={16}
        windowSize={7}
      />
      {load.state === 'ok' && (
        <Text style={[styles.note, { color: theme.textDim }]}>Applies to the next message in this chat.</Text>
      )}
    </>
  );
}

const ModelRowView = memo(function ModelRowView({
  row,
  checked,
  saving,
  locked,
  disabled,
  onChoose,
}: {
  row: ModelRowVM;
  checked: boolean;
  saving: boolean;
  locked: boolean;
  disabled: boolean;
  onChoose: (id: string | null) => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      disabled={disabled}
      onPress={() => onChoose(row.id)}
      accessibilityRole="radio"
      accessibilityLabel={row.a11y}
      accessibilityState={{ checked, disabled: locked }}
      testID={`model-row-${row.key}`}
      style={({ pressed }) => [styles.row, styles.modelRow, { borderTopColor: theme.border, opacity: locked ? 0.45 : pressed ? 0.6 : 1 }]}
    >
      <View style={styles.flex}>
        {/* Full id, wrapped: checkpoint tags and vendor prefixes must stay visible. */}
        <Text style={[styles.rowTitle, { color: theme.text }]}>{row.title}</Text>
        {row.sub && <Text style={[styles.rowSub, { color: theme.textDim }]}>{row.sub}</Text>}
        {row.price !== '' && <Text style={[styles.rowSub, { color: theme.textDim }]}>{row.price}</Text>}
      </View>
      {saving ? <ActivityIndicator color={theme.textDim} /> : checked ? <Text style={[styles.check, { color: theme.link }]}>✓</Text> : null}
    </Pressable>
  );
});

export function SkillsSheet({ visible, onClose, ...rest }: Common) {
  return (
    <Sheet visible={visible} title="Skills" onClose={onClose}>
      {visible && <SkillsBody {...rest} />}
    </Sheet>
  );
}

function SkillsBody({ client, onError }: Body) {
  const theme = useTheme();
  const [load] = useLoad<Skill[]>(() => client.skills(), onError);
  const groups = useMemo(() => {
    if (load.state !== 'ok') return [];
    const m = new Map<string, Skill[]>();
    for (const s of load.value) {
      const k = s.category ?? 'Other';
      m.set(k, [...(m.get(k) ?? []), s]);
    }
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [load]);
  return (
    <>
      <Status load={load} />
      {load.state === 'ok' && (
        <Text style={[styles.note, { color: theme.textDim }]}>
          {load.value.length === 0 ? 'Hermes has no skills installed on this box.' : `${load.value.length} skills on this box.`}
        </Text>
      )}
      <ScrollView>
        {groups.map(([cat, skills]) => (
          <View key={cat}>
            <Text style={[styles.group, { color: theme.textDim }]}>{cat}</Text>
            {skills.map((s) => (
              <View key={s.name} style={[styles.row, { borderTopColor: theme.border }]}>
                <View style={styles.flex}>
                  <Text style={[styles.rowTitle, { color: theme.text }]}>{s.name}</Text>
                  {s.description && (
                    <Text style={[styles.rowSub, { color: theme.textDim }]} numberOfLines={3}>
                      {s.description}
                    </Text>
                  )}
                </View>
              </View>
            ))}
          </View>
        ))}
      </ScrollView>
    </>
  );
}

const USAGE_LABELS: Record<string, string> = {
  model: 'Model',
  message_count: 'Messages',
  tool_call_count: 'Tool calls',
  api_call_count: 'API calls',
  input_tokens: 'Input tokens',
  output_tokens: 'Output tokens',
  cache_read_tokens: 'Cache read tokens',
  cache_write_tokens: 'Cache write tokens',
  reasoning_tokens: 'Reasoning tokens',
  estimated_cost_usd: 'Estimated cost',
  actual_cost_usd: 'Actual cost',
};

export function formatUsageValue(key: string, v: number | string | null): string {
  if (v === null) return '—';
  if (typeof v === 'string') return v;
  if (key.endsWith('_usd')) return `$${v < 0.01 && v > 0 ? v.toFixed(4) : v.toFixed(2)}`;
  return Number.isInteger(v) ? v.toLocaleString('en-US') : String(v);
}

function Row({ k, v }: { k: string; v: number | string | null }) {
  const theme = useTheme();
  return (
    <View style={[styles.kv, { borderTopColor: theme.border }]}>
      <Text style={[styles.rowSub, { color: theme.textDim }]}>{USAGE_LABELS[k] ?? k.replace(/_/g, ' ')}</Text>
      <Text style={[styles.rowTitle, { color: theme.text }]}>{formatUsageValue(k, v)}</Text>
    </View>
  );
}

export function UsageSheet({ visible, onClose, ...rest }: Common & { sessionId: string }) {
  return (
    <Sheet visible={visible} title="Usage" onClose={onClose}>
      {visible && <UsageBody {...rest} />}
    </Sheet>
  );
}

function UsageBody({ client, sessionId, onError }: Body & { sessionId: string }) {
  const theme = useTheme();
  const [load] = useLoad<Usage>(() => client.usage(sessionId), onError);
  return (
    <>
      <Status load={load} />
      {load.state === 'ok' && (
        <ScrollView>
          <Text style={[styles.group, { color: theme.textDim }]}>This chat</Text>
          {Object.entries(load.value.session).map(([k, v]) => (
            <Row key={k} k={k} v={v} />
          ))}
          {load.value.modelChoice && <Row k="Chosen model (/model)" v={load.value.modelChoice} />}
          <Text style={[styles.group, { color: theme.textDim }]}>Last reply</Text>
          {load.value.lastRun === null ? (
            <Text style={[styles.note, { color: theme.textDim }]}>No recent reply on record (the bridge keeps this for 30 min).</Text>
          ) : (
            <>
              {load.value.lastRun.status && <Row k="Status" v={load.value.lastRun.status} />}
              {Object.entries(load.value.lastRun.usage).map(([k, v]) => (
                <Row key={`run:${k}`} k={k} v={v} />
              ))}
            </>
          )}
        </ScrollView>
      )}
    </>
  );
}

type PromptsProps = {
  prompts: SavedPrompt[];
  onAdd: (text: string) => void;
  onRemove: (id: string) => void;
  onUse: (p: SavedPrompt) => void;
  initialText: string;
};

export function PromptsSheet({ visible, onClose, ...rest }: PromptsProps & { visible: boolean; onClose: () => void }) {
  return (
    <Sheet visible={visible} title="Saved prompts" onClose={onClose}>
      {visible && <PromptsBody {...rest} />}
    </Sheet>
  );
}

function PromptsBody({ prompts, onAdd, onRemove, onUse, initialText }: PromptsProps) {
  const theme = useTheme();
  const [text, setText] = useState(initialText);
  return (
    <>
      <View style={styles.addRow}>

        <TextInput
          value={text}
          onChangeText={setText}
          placeholder="Write a prompt to keep on this phone"
          placeholderTextColor={theme.textDim}
          multiline
          style={[styles.input, { backgroundColor: theme.surface, color: theme.text }]}
          accessibilityLabel="New saved prompt"
        />
        <Pressable
          disabled={!text.trim()}
          onPress={() => {
            onAdd(text);
            setText('');
          }}
          accessibilityRole="button"
          style={({ pressed }) => [styles.save, { backgroundColor: theme.accent, opacity: !text.trim() ? 0.35 : pressed ? 0.7 : 1 }]}
        >
          <Text style={{ color: theme.accentText, fontFamily: fonts.semibold }}>Save</Text>
        </Pressable>
      </View>
      {prompts.length === 0 && <Text style={[styles.note, { color: theme.textDim }]}>No saved prompts yet.</Text>}
      <ScrollView keyboardShouldPersistTaps="handled">
        {prompts.map((p) => (
          <View key={p.id} style={[styles.row, { borderTopColor: theme.border }]}>
            <Pressable style={styles.flex} onPress={() => onUse(p)} accessibilityRole="button" accessibilityLabel={`Use ${p.title}`}>
              <Text style={[styles.rowTitle, { color: theme.text }]} numberOfLines={1}>
                {p.title}
              </Text>
              <Text style={[styles.rowSub, { color: theme.textDim }]} numberOfLines={2}>
                {p.text}
              </Text>
            </Pressable>
            <Pressable onPress={() => onRemove(p.id)} hitSlop={10} accessibilityRole="button" accessibilityLabel={`Delete ${p.title}`}>
              <Text style={{ color: theme.danger }}>Delete</Text>
            </Pressable>
          </View>
        ))}
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  pad: { padding: 16 },
  note: { fontSize: 13, lineHeight: 18, marginVertical: 8, fontFamily: fonts.regular },
  group: { fontSize: 12, fontFamily: fonts.semibold, textTransform: 'uppercase', marginTop: 14, marginBottom: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 11, borderTopWidth: StyleSheet.hairlineWidth },
  kv: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 9, borderTopWidth: StyleSheet.hairlineWidth },
  rowTitle: { fontSize: 15, fontFamily: fonts.regular },
  rowSub: { fontSize: 13, marginTop: 2, fontFamily: fonts.regular },
  check: { fontSize: 18, fontFamily: fonts.bold },
  modelRow: { minHeight: 44 },
  addRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, marginBottom: 8 },
  input: { flex: 1, maxHeight: 120, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 9, fontSize: 15, fontFamily: fonts.regular },
  save: { borderRadius: 18, paddingHorizontal: 16, paddingVertical: 10 },
});

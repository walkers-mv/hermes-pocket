/**
 * Create/edit form for a scheduled job: name, prompt, schedule (presets or a
 * typed cron / `every N m|h|d`) with a live bridge preview, skills, and (on
 * create) the app-delivery mode.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useApp } from '@/lib/AppContext';
import {
  APP_DELIVERY_MODES,
  formatWhen,
  MAX_PROMPT,
  PRESETS,
  presetFor,
  presetSchedule,
  SchedulePreviewer,
  validateJobForm,
  type AppDelivery,
  type JobForm as FormValues,
  type JobsApi,
  type PresetKey,
  type PreviewState,
} from '@/lib/jobs';
import type { Skill } from '@/lib/protocol';
import { Sheet } from './Sheet';
import { font, fonts, radii, sizes, type Theme, typography, useTheme } from './theme';

export type JobFormSubmit = FormValues & { appDelivery: AppDelivery };

type Props = {
  api: JobsApi;
  initial?: FormValues;
  /** Editing: the saved schedule (an unchanged schedule doesn't need a fresh preview). */
  originalSchedule?: string;
  /** Show the app-delivery selector (create only; the detail screen edits it later). */
  withAppDelivery?: boolean;
  submitLabel: string;
  onSubmit: (v: JobFormSubmit) => Promise<void>;
};

export const DELIVERY_LABELS: Record<AppDelivery, { label: string; hint: string }> = {
  off: { label: 'Off', hint: 'Nothing on the phone.' },
  brief: { label: 'Brief', hint: 'Each run lands in the Inbox as a brief.' },
  alert: { label: 'Alert', hint: 'Each run lands in the Inbox and notifies.' },
};

export function JobFormView({ api, initial, originalSchedule, withAppDelivery, submitLabel, onSubmit }: Props) {
  const theme = useTheme();
  const start = useMemo(() => presetFor(initial?.schedule ?? 'every 1h'), [initial?.schedule]);
  const [name, setName] = useState(initial?.name ?? '');
  const [prompt, setPrompt] = useState(initial?.prompt ?? '');
  const [skills, setSkills] = useState<string[]>(initial?.skills ?? []);
  const [preset, setPreset] = useState<PresetKey>(initial ? start.key : 'daily');
  const [dailyAt, setDailyAt] = useState(start.dailyAt);
  const [custom, setCustom] = useState(initial?.schedule ?? '');
  const [appDelivery, setAppDelivery] = useState<AppDelivery>('off');
  const [preview, setPreview] = useState<PreviewState>({ status: 'empty' });
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [skillsOpen, setSkillsOpen] = useState(false);

  const schedule = preset === 'custom' ? custom.trim() : (presetSchedule(preset, dailyAt) ?? '');

  const previewer = useRef<SchedulePreviewer | null>(null);
  useEffect(() => {
    const p = new SchedulePreviewer((s, signal) => api.preview(s, signal), setPreview);
    previewer.current = p;
    return () => p.dispose();
  }, [api]);
  useEffect(() => {
    previewer.current?.set(schedule);
  }, [schedule, api]);

  const form: FormValues = { name, prompt, schedule, skills };
  const errors = validateJobForm(form, preview, originalSchedule);
  const dailyBad = preset === 'daily' && !schedule;
  const blocking = Object.keys(errors).length > 0 || dailyBad;

  const submit = async () => {
    setTouched(true);
    if (blocking || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await onSubmit({ ...form, schedule: schedule.trim(), appDelivery });
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Couldn’t save the job');
    } finally {
      setSaving(false);
    }
  };

  const s = styles(theme);
  return (
    <ScrollView contentContainerStyle={s.pad} keyboardShouldPersistTaps="handled">
      <Text style={s.label}>Name</Text>
      <TextInput
        value={name}
        onChangeText={setName}
        placeholder="Morning brief"
        placeholderTextColor={theme.textDim}
        style={s.input}
        accessibilityLabel="Job name"
        maxLength={240}
      />
      {touched && errors.name ? <Text style={s.err}>{errors.name}</Text> : null}

      <Text style={s.label}>Prompt</Text>
      <TextInput
        value={prompt}
        onChangeText={setPrompt}
        placeholder="What should Hermes do each time?"
        placeholderTextColor={theme.textDim}
        style={[s.input, s.multiline]}
        multiline
        accessibilityLabel="Job prompt"
      />
      <Text style={[s.hint, prompt.length > MAX_PROMPT && { color: theme.danger }]}>
        {prompt.length}/{MAX_PROMPT}
      </Text>
      {(touched || prompt.length > MAX_PROMPT) && errors.prompt ? <Text style={s.err}>{errors.prompt}</Text> : null}

      <Text style={s.label}>Schedule</Text>
      <View style={s.chips}>
        {PRESETS.map((p) => (
          <Pressable
            key={p.key}
            onPress={() => {
              if (p.key === 'custom' && preset !== 'custom' && schedule) setCustom(schedule);
              setPreset(p.key);
            }}
            style={[s.chip, preset === p.key && s.chipOn]}
            accessibilityRole="button"
            accessibilityState={{ selected: preset === p.key }}
          >
            <Text style={[s.chipText, preset === p.key && s.chipTextOn]}>{p.label}</Text>
          </Pressable>
        ))}
      </View>
      {preset === 'daily' ? (
        <View>
          <TextInput
            value={dailyAt}
            onChangeText={setDailyAt}
            placeholder="08:00"
            placeholderTextColor={theme.textDim}
            style={[s.input, s.short]}
            accessibilityLabel="Daily time (24-hour HH:MM)"
            keyboardType="numbers-and-punctuation"
            maxLength={5}
          />
          {dailyBad ? <Text style={s.err}>Use 24-hour HH:MM, like 08:00 or 21:30.</Text> : null}
        </View>
      ) : null}
      {preset === 'custom' ? (
        <>
          <TextInput
            value={custom}
            onChangeText={setCustom}
            placeholder="0 8 * * 1-5   or   every 30m"
            placeholderTextColor={theme.textDim}
            style={[s.input, s.mono]}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel="Schedule (cron or every N m/h/d)"
          />
          <Text style={s.hint}>5-field cron (minute hour day month weekday) or “every N m / h / d”.</Text>
        </>
      ) : null}
      <PreviewBox preview={preview} theme={theme} />

      <Text style={s.label}>Skills</Text>
      <View style={s.chips}>
        {skills.map((k) => (
          <Pressable
            key={k}
            onPress={() => setSkills((cur) => cur.filter((x) => x !== k))}
            style={[s.chip, s.chipOn]}
            accessibilityRole="button"
            accessibilityLabel={`Remove skill ${k}`}
          >
            <Text style={s.chipTextOn}>{k} ✕</Text>
          </Pressable>
        ))}
        <Pressable onPress={() => setSkillsOpen(true)} style={s.chip} accessibilityRole="button">
          <Text style={s.chipText}>+ Add skill</Text>
        </Pressable>
      </View>

      {withAppDelivery ? (
        <>
          <Text style={s.label}>On the phone</Text>
          <DeliverySelector value={appDelivery} onChange={setAppDelivery} />
        </>
      ) : null}

      {saveError ? <Text style={[s.err, s.saveErr]}>{saveError}</Text> : null}
      <Pressable
        onPress={submit}
        disabled={saving}
        style={[s.submit, (blocking || saving) && s.submitOff]}
        accessibilityRole="button"
        accessibilityState={{ disabled: blocking || saving }}
      >
        {saving ? <ActivityIndicator color={theme.accentText} /> : <Text style={s.submitText}>{submitLabel}</Text>}
      </Pressable>
      {touched && errors.schedule && preview.status !== 'invalid' ? <Text style={s.err}>{errors.schedule}</Text> : null}

      <SkillPicker visible={skillsOpen} selected={skills} onChange={setSkills} onClose={() => setSkillsOpen(false)} />
    </ScrollView>
  );
}

function PreviewBox({ preview, theme }: { preview: PreviewState; theme: Theme }) {
  const s = styles(theme);
  if (preview.status === 'empty') return null;
  return (
    <View style={s.preview} accessibilityLiveRegion="polite" testID="schedule-preview">
      {preview.status === 'loading' ? (
        <View style={s.row}>
          <ActivityIndicator size="small" color={theme.textDim} />
          <Text style={[s.hint, s.ml]}>Checking…</Text>
        </View>
      ) : preview.status === 'invalid' ? (
        <Text style={[typography.body, { color: theme.danger }]}>{preview.reason}</Text>
      ) : preview.status === 'error' ? (
        <Text style={[typography.body, { color: theme.warnText }]}>Couldn’t check the schedule: {preview.message}</Text>
      ) : (
        <>
          <Text style={[s.previewHuman, { color: theme.text }]}>{preview.human || preview.schedule}</Text>
          {preview.nextRuns.length ? <Text style={s.hint}>Next runs:</Text> : null}
          {preview.nextRuns.map((t) => (
            <Text key={t} style={[s.hint, { color: theme.text }]}>
              • {formatWhen(t)}
            </Text>
          ))}
        </>
      )}
    </View>
  );
}

export function DeliverySelector({ value, onChange, disabled }: { value: AppDelivery; onChange: (m: AppDelivery) => void; disabled?: boolean }) {
  const theme = useTheme();
  const s = styles(theme);
  return (
    <View>
      <View style={s.segment} accessibilityRole="radiogroup">
        {APP_DELIVERY_MODES.map((m) => (
          <Pressable
            key={m}
            onPress={() => onChange(m)}
            disabled={disabled}
            style={[s.segItem, value === m && s.segOn]}
            accessibilityRole="radio"
            accessibilityState={{ checked: value === m, disabled }}
          >
            <Text style={[s.chipText, value === m && s.chipTextOn]}>{DELIVERY_LABELS[m].label}</Text>
          </Pressable>
        ))}
      </View>
      <Text style={s.hint}>{DELIVERY_LABELS[value].hint}</Text>
    </View>
  );
}

function SkillPicker({
  visible,
  selected,
  onChange,
  onClose,
}: {
  visible: boolean;
  selected: string[];
  onChange: (s: string[]) => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const s = styles(theme);
  const { client, reportError } = useApp();
  const [all, setAll] = useState<Skill[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  useEffect(() => {
    if (!visible || all || !client) return;
    let alive = true;
    client.skills().then(
      (list) => alive && setAll(list),
      (e: unknown) => {
        reportError(e);
        if (alive) setError(e instanceof Error ? e.message : 'Couldn’t load skills');
      },
    );
    return () => {
      alive = false;
    };
  }, [visible, all, client, reportError]);
  const shown = (all ?? []).filter((k) => !q || k.name.toLowerCase().includes(q.toLowerCase()));
  const toggle = (name: string) => onChange(selected.includes(name) ? selected.filter((x) => x !== name) : [...selected, name]);
  return (
    <Sheet visible={visible} title="Skills" onClose={onClose}>
      <TextInput
        value={q}
        onChangeText={setQ}
        placeholder="Filter"
        placeholderTextColor={theme.textDim}
        style={[s.input, s.sheetInput]}
        autoCapitalize="none"
        accessibilityLabel="Filter skills"
      />
      {error ? (
        <Text style={[s.err, s.pad]}>{error}</Text>
      ) : !all ? (
        <ActivityIndicator style={s.pad} color={theme.textDim} />
      ) : (
        <FlatList
          style={s.sheetList}
          data={shown}
          keyExtractor={(k) => k.name}
          keyboardShouldPersistTaps="handled"
          renderItem={({ item }) => {
            const on = selected.includes(item.name);
            return (
              <Pressable
                onPress={() => toggle(item.name)}
                style={s.skillRow}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
              >
                <Text style={[s.check, { color: on ? theme.link : theme.textDim }]}>{on ? '☑' : '☐'}</Text>
                <View style={s.flex}>
                  <Text style={[typography.body, { color: theme.text }]}>{item.name}</Text>
                  {item.description ? (
                    <Text style={s.hint} numberOfLines={1}>
                      {item.description}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            );
          }}
          ListEmptyComponent={<Text style={[s.hint, s.pad]}>No skills match.</Text>}
        />
      )}
    </Sheet>
  );
}

const styles = (t: Theme) =>
  StyleSheet.create({
    flex: { flex: 1 },
    pad: { padding: 20, paddingBottom: 48 },
    row: { flexDirection: 'row', alignItems: 'center' },
    ml: { marginLeft: 8 },
    label: { color: t.textDim, ...typography.sectionLabel, marginTop: 22, marginBottom: 8 },
    input: {
      borderWidth: 1,
      borderColor: t.border,
      backgroundColor: t.surface,
      color: t.text,
      borderRadius: radii.input,
      paddingHorizontal: 16,
      paddingVertical: 13,
      fontSize: 16,
      fontFamily: fonts.regular,
    },
    multiline: { minHeight: 120, textAlignVertical: 'top' },
    short: { width: 120, marginTop: 8 },
    mono: { fontFamily: 'monospace', marginTop: 8 },
    hint: { color: t.textDim, ...typography.meta, marginTop: 4 },
    err: { color: t.danger, ...typography.meta, marginTop: 4 },
    saveErr: { marginTop: 16 },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    chip: { paddingHorizontal: 16, height: sizes.chip, justifyContent: 'center', borderRadius: radii.chip, borderWidth: 1, borderColor: t.chipBorder, backgroundColor: t.surface },
    chipOn: { backgroundColor: t.accent, borderColor: t.accent },
    chipText: { color: t.text, fontSize: 15, ...font('500') },
    chipTextOn: { color: t.accentText, fontSize: 15, ...font('600') },
    preview: { marginTop: 10, padding: 14, borderRadius: radii.input, borderWidth: 1, borderColor: t.cardEdge, backgroundColor: t.card },
    previewHuman: { fontSize: 15, ...font('600') },
    segment: { flexDirection: 'row', borderRadius: radii.chip + 3, borderWidth: 1, borderColor: t.chipBorder, backgroundColor: t.surface, padding: 3 },
    segItem: { flex: 1, alignItems: 'center', justifyContent: 'center', height: sizes.chip, borderRadius: radii.chip },
    segOn: { backgroundColor: t.accent },
    submit: {
      marginTop: 28,
      backgroundColor: t.accent,
      borderRadius: radii.composer,
      height: sizes.composer,
      justifyContent: 'center',
      alignItems: 'center',
      ...(Platform.OS === 'ios' ? { shadowColor: t.accent, shadowOpacity: 0.45, shadowRadius: t.glow.radius / 2, shadowOffset: { width: 0, height: t.dark ? 0 : 6 } } : null),
    },
    submitOff: { opacity: 0.5 },
    submitText: { color: t.accentText, fontSize: 16, ...font('600') },
    sheetInput: { marginHorizontal: 16, marginBottom: 8 },
    sheetList: { maxHeight: 420 },
    skillRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12, minHeight: 52 },
    check: { fontSize: 20, marginRight: 12, ...font('400') },
  });

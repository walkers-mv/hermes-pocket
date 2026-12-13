/**
 * Settings → Voice check (V0, docs/SPIKE-voice.md §6). Reports whether this phone has an
 * on-device speech recognizer with an en-US model, so Wave 3c starts from facts.
 *
 * Never records audio and never starts recognition. The checks are read-only; the one
 * permission request (RECORD_AUDIO, D14) happens only when the locale query reported it
 * needs the microphone AND the user taps "Run check" and confirms the explanation.
 * Results are shown and copied, never logged, sent or stored.
 */
import * as Clipboard from 'expo-clipboard';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Alert, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTheme, type Theme } from '@/components/theme';
import {
  hasLocale,
  MIC_EXPLAIN,
  needsMicForCheck,
  reportText,
  VERDICT_TEXT,
  voiceVerdict,
  type VoiceFacts,
} from '@/voice/diagnostics';
import { checkFacts, requestMicPermission } from '@/voice/stt';

type State = { phase: 'checking' } | { phase: 'done'; facts: VoiceFacts; at: Date } | { phase: 'error' };

/** Read-only probe; never throws. */
async function check(): Promise<State> {
  try {
    return { phase: 'done', facts: await checkFacts(), at: new Date() };
  } catch {
    return { phase: 'error' };
  }
}

export default function VoiceDiagnosticsScreen() {
  const theme = useTheme();
  const [state, setState] = useState<State>({ phase: 'checking' });
  const [copied, setCopied] = useState(false);
  const mounted = useRef(true);

  const run = async () => {
    setState({ phase: 'checking' });
    setCopied(false);
    const next = await check();
    if (mounted.current) setState(next);
  };

  useEffect(() => {
    mounted.current = true;
    void check().then((next) => {
      if (mounted.current) setState(next);
    });
    return () => {
      mounted.current = false;
    };
  }, []);

  const facts = state.phase === 'done' ? state.facts : null;
  const askFirst = facts !== null && needsMicForCheck(facts) && facts.canAskMic;

  const onRunCheck = () => {
    if (!askFirst) {
      void run();
      return;
    }
    Alert.alert('Microphone permission', MIC_EXPLAIN, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Continue',
        onPress: () => {
          void (async () => {
            await requestMicPermission(); // explained just above; never throws
            await run();
          })();
        },
      },
    ]);
  };

  const onCopy = async () => {
    if (state.phase !== 'done') return;
    await Clipboard.setStringAsync(reportText(state.facts, state.at));
    if (mounted.current) setCopied(true);
  };

  return (
    <ScrollView style={{ backgroundColor: theme.bg }} contentContainerStyle={styles.container}>
      <Text style={[styles.intro, { color: theme.textDim }]}>
        Checks whether this phone can recognise speech on-device (no audio leaves the phone). Nothing is recorded.
      </Text>

      {state.phase === 'checking' ? (
        <View style={styles.center} testID="voice-checking">
          <ActivityIndicator color={theme.textDim} />
        </View>
      ) : state.phase === 'error' ? (
        <Text style={[styles.note, { color: theme.warnText, backgroundColor: theme.warnBg }]} testID="voice-error">
          The check failed to run. Tap Run check to try again.
        </Text>
      ) : (
        <Results facts={state.facts} theme={theme} />
      )}

      {askFirst ? (
        <Text style={[styles.note, { color: theme.warnText, backgroundColor: theme.warnBg }]} testID="voice-needs-mic">
          {MIC_EXPLAIN}
        </Text>
      ) : facts !== null && needsMicForCheck(facts) ? (
        <Text style={[styles.note, { color: theme.warnText, backgroundColor: theme.warnBg }]} testID="voice-mic-blocked">
          The model list needs the microphone permission, which is turned off for Hermes. You can allow it in Android
          settings → Apps → Hermes → Permissions, then run the check again.
        </Text>
      ) : null}

      <View style={styles.actions}>
        <Button
          label={askFirst ? 'Run check (asks for microphone)' : 'Run check'}
          onPress={onRunCheck}
          disabled={state.phase === 'checking'}
          theme={theme}
          testID="voice-run"
        />
        <Button
          label={copied ? 'Copied' : 'Copy report'}
          onPress={() => void onCopy()}
          disabled={state.phase !== 'done'}
          theme={theme}
          testID="voice-copy"
        />
      </View>
    </ScrollView>
  );
}

function Results({ facts, theme }: { facts: VoiceFacts; theme: Theme }) {
  const { verdict, reason } = voiceVerdict(facts);
  const ok = verdict === 'READY';
  const loc = facts.locales;
  const device =
    facts.os === 'android'
      ? `${facts.manufacturer ?? '?'} ${facts.model ?? '?'} · Android ${facts.release ?? '?'}`
      : facts.os;
  const yn = (v: boolean | null) => (v === null ? 'unknown' : v ? 'yes' : 'no');
  return (
    <View>
      <View style={[styles.verdict, { backgroundColor: ok ? theme.surface : theme.warnBg }]} testID="voice-verdict">
        <Text style={[styles.verdictCode, { color: ok ? theme.text : theme.warnText }]}>{verdict}</Text>
        <Text style={{ color: ok ? theme.text : theme.warnText, fontSize: 14 }}>{VERDICT_TEXT[verdict]}</Text>
        <Text style={[styles.mono, { color: theme.textDim }]}>{reason}</Text>
      </View>
      <Row label="Device" theme={theme}>{device}</Row>
      <Row label="API level" theme={theme}>{facts.apiLevel === null ? '—' : String(facts.apiLevel)}</Row>
      <Row label="Microphone permission" theme={theme}>{facts.mic}</Row>
      <Row label="On-device service" theme={theme}>{`${yn(facts.onDeviceService)} (config only)`}</Row>
      <Row label="Any recognizer" theme={theme}>{yn(facts.anyRecognizer)}</Row>
      <Row label="Default recognizer" theme={theme}>{facts.defaultService ?? 'none'}</Row>
      <Row label="Assistant" theme={theme}>{facts.assistantService ?? 'none'}</Row>
      <Row label="Services (may be incomplete)" theme={theme}>
        {facts.services === null ? 'unknown' : facts.services.length ? facts.services.join('\n') : 'none visible'}
      </Row>
      {loc.status === 'ok' ? (
        <>
          <Row label={`${facts.targetLocale} installed`} theme={theme}>
            {hasLocale(loc.installed, facts.targetLocale) ? 'yes' : 'no'}
          </Row>
          <Row label={`${facts.targetLocale} downloadable`} theme={theme}>
            {hasLocale(loc.supported, facts.targetLocale) ? 'yes' : 'no'}
          </Row>
          <Row label={`Installed locales (${loc.installed.length})`} theme={theme}>
            {loc.installed.length ? loc.installed.join(', ') : 'none'}
          </Row>
          <Row label="Supported locales" theme={theme}>{String(loc.supported.length)}</Row>
        </>
      ) : (
        <Row label="On-device locales" theme={theme}>
          {loc.status === 'failed' ? `query_failed:${loc.code}` : 'not queried'}
        </Row>
      )}
    </View>
  );
}

function Row({ label, theme, children }: { label: string; theme: Theme; children: ReactNode }) {
  return (
    <View style={[styles.row, { borderBottomColor: theme.border }]}>
      <Text style={[styles.rowLabel, { color: theme.textDim }]}>{label}</Text>
      <Text style={[styles.rowValue, { color: theme.text }]} selectable>
        {children}
      </Text>
    </View>
  );
}

function Button(props: { label: string; onPress: () => void; disabled: boolean; theme: Theme; testID: string }) {
  const { label, onPress, disabled, theme, testID } = props;
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      testID={testID}
      style={[styles.button, { backgroundColor: theme.accent, opacity: disabled ? 0.5 : 1 }]}
    >
      <Text style={{ color: theme.accentText, fontSize: 15, fontWeight: '600' }}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: { padding: 16, paddingBottom: 40 },
  intro: { fontSize: 14, lineHeight: 20, marginBottom: 16 },
  center: { paddingVertical: 32, alignItems: 'center' },
  verdict: { borderRadius: 10, padding: 14, marginBottom: 12, gap: 4 },
  verdictCode: { fontSize: 18, fontWeight: '700', letterSpacing: 0.4 },
  mono: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', fontSize: 12 },
  row: { paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, gap: 2 },
  rowLabel: { fontSize: 12, fontWeight: '600' },
  rowValue: { fontSize: 15 },
  note: { fontSize: 13, lineHeight: 18, padding: 10, borderRadius: 8, marginTop: 12 },
  actions: { marginTop: 20, gap: 10 },
  button: { borderRadius: 10, paddingVertical: 12, alignItems: 'center' },
});

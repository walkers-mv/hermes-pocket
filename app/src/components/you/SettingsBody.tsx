import Constants from 'expo-constants';
import { router, type Href } from 'expo-router';
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { GlassCard, RimEdge } from '@/components/glass';
import { font, radii, typography, useTheme, type Theme } from '../theme';
import { dotColor, noteStyle, SectionLabel, StatusDot, youText } from './kit';
import { validateBridgeUrl } from '@/lib/api';
import { useApp } from '@/lib/AppContext';
import { CONN_COPY } from '@/lib/connectivity';
import { push, PUSH_COPY, type PushState } from '@/lib/push';
import { relativeTime } from '@/lib/time';

const APP_VERSION = Constants.expoConfig?.version ?? 'unknown';

const ago = (ms: number) => {
  const r = relativeTime(ms / 1000);
  return r === 'now' ? 'just now' : `${r} ago`;
};

/**
 * The settings sections (box, push, approvals, dispatcher, voice, alarms, this device,
 * unpair). Rendered by /settings and by the You tab, which adds its own sections
 * through the slots: `afterBox` (agent & box status), `beforeDevice` (devices, the
 * start-screen setting). Moved from app/settings.tsx unchanged otherwise.
 */
export function SettingsBody({
  afterBox,
  beforeDevice,
  testID,
  inTabs = false,
}: {
  afterBox?: ReactNode;
  beforeDevice?: ReactNode;
  testID?: string;
  /** In the You tab the tab bar already pads the bottom safe area: no second inset. */
  inTabs?: boolean;
} = {}) {
  const theme = useTheme();
  const { creds, health, healthAt, conn, recheck, outbox, signOut, changeBridge } = useApp();
  const [editingUrl, setEditingUrl] = useState(false);

  if (!creds) return null; // unpairing: the router is about to move to /pair

  const h = health && health !== 'error' ? health : null;
  const bridgeStatus = health === null ? 'Checking…' : health === 'error' ? 'Unreachable' : 'Reachable';
  const hermesStatus = !h ? '—' : h.upstream === true ? 'Up' : h.upstream === false ? 'Down' : 'Unknown';
  const bridgeTone = health === null ? 'dim' : health === 'error' ? 'bad' : 'ok';
  const hermesTone = !h ? 'dim' : h.upstream === true ? 'ok' : h.upstream === false ? 'bad' : 'dim';

  const confirmUnpair = () => {
    const queued = outbox.size;
    const lines = [
      'You’ll need a new pairing code from the box (hermes-mobile pair) to use Hermes on this phone again.',
      'Cached chats on this phone will be deleted. Your chats on the box are not affected.',
    ];
    if (queued > 0) lines.push(`${queued} unsent message${queued === 1 ? '' : 's'} will be discarded.`);
    lines.push('Any reply that’s streaming now will be stopped.');
    lines.push('This phone’s access is revoked on the box if it can be reached. If it can’t, you’ll be told which device to revoke there (hermes-mobile devices revoke).');
    Alert.alert('Unpair this phone?', lines.join('\n\n'), [
      { text: 'Cancel', style: 'cancel' },
      // signOut revokes the token on the bridge (DELETE /devices/me, best-effort), then deletes it here.
      { text: 'Unpair', style: 'destructive', onPress: () => void signOut() },
    ]);
  };

  return (
    <SafeAreaView edges={inTabs ? [] : ['bottom']} style={styles.flex}>
      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled" testID={testID}>
        <Section title="Box" theme={theme} rim>
          {editingUrl ? (
            <UrlEditor current={creds.baseUrl} onCancel={() => setEditingUrl(false)} onSave={changeBridge} />
          ) : (
            <Row label="Bridge address" theme={theme} mono>
              {creds.baseUrl}
            </Row>
          )}
          {!editingUrl && (
            <Pressable onPress={() => setEditingUrl(true)} accessibilityRole="button" accessibilityLabel="Change address" style={styles.link}>
              <Text style={[youText.link, { color: theme.link }]}>Change address…</Text>
            </Pressable>
          )}
          <Row label="Bridge" theme={theme} dot={dotColor(theme, bridgeTone)}>
            {bridgeStatus}
            {h?.bridgeVersion ? ` · v${h.bridgeVersion}` : ''}
          </Row>
          <Row label="Hermes" theme={theme} dot={dotColor(theme, hermesTone)}>
            {hermesStatus}
            {h?.hermesVersion ? ` · v${h.hermesVersion}` : ''}
            {h?.upstreamLatencyMs != null ? ` · ${Math.round(h.upstreamLatencyMs)} ms` : ''}
          </Row>
          {CONN_COPY[conn] && (
            <Text style={[noteStyle(theme), styles.note]}>
              {CONN_COPY[conn]!.title}. {CONN_COPY[conn]!.detail}
            </Text>
          )}
          <Pressable
            onPress={recheck}
            accessibilityRole="button"
            accessibilityLabel={`Check now${healthAt ? `, last checked ${ago(healthAt)}` : ''}`}
            style={styles.link}
          >
            <Text style={[youText.body, { color: theme.textDim }]}>
              <Text style={[youText.strong, { color: theme.link }]}>Check now</Text>
              {healthAt ? `  ·  last checked ${ago(healthAt)}` : ''}
            </Text>
          </Pressable>
        </Section>

        {afterBox}

        <PushSection theme={theme} />

        <Section title="Approvals" theme={theme}>
          <SettingsLink
            label="Approval rules"
            detail="Which commands run without asking, which ask you, and which are blocked."
            href="/settings/approval-rules"
            testID="open-approval-rules"
          />
        </Section>

        {/* Owner decisions: hidden when /health says this device isn't admin (403 is the real control). */}
        {h?.admin !== false && <Section title="Kanban" theme={theme}>
          <SettingsLink
            label="Dispatcher"
            detail="The switch, what it’s working on, the allowlist and its credentials."
            href="/kanban/dispatcher"
            testID="open-dispatcher"
          />
        </Section>}

        <Section title="Voice" theme={theme}>
          <SettingsLink
            label="Voice check"
            detail="Whether this phone can recognise speech on-device. Nothing is recorded."
            href="/settings/voice-diagnostics"
            testID="open-voice-diagnostics"
          />
        </Section>

        <Section title="Alarms" theme={theme}>
          <SettingsLink
            label="Alarm check"
            detail="Arms a test reminder and alarm to check they fire on time, locked or after a reboot."
            href="/settings/alarm-check"
            testID="open-alarm-check"
          />
        </Section>

        {beforeDevice}

        <Section title="This device" theme={theme}>
          <Row label="User" theme={theme}>
            {creds.user ?? h?.user ?? '—'}
            {h?.profile ? ` (profile ${h.profile})` : ''}
          </Row>
          <Row label="Device name" theme={theme}>
            {creds.deviceName ?? Constants.deviceName ?? '—'}
          </Row>
          <Row label="Device id" theme={theme} mono>
            {creds.deviceId ?? 'Unknown (paired before 1.1.0)'}
          </Row>
          <Row label="Paired" theme={theme}>
            {creds.pairedAt ? new Date(creds.pairedAt).toLocaleString() : 'Unknown (paired before 1.1.0)'}
          </Row>
          <Row label="App version" theme={theme}>
            {APP_VERSION}
          </Row>
        </Section>

        <Pressable
          onPress={confirmUnpair}
          accessibilityRole="button"
          accessibilityLabel="Unpair this phone"
          style={({ pressed }) => [styles.danger, { borderColor: theme.danger, backgroundColor: theme.surface, opacity: pressed ? 0.7 : 1 }]}
        >
          <Text style={[youText.link, { color: theme.danger }]}>Unpair this phone</Text>
        </Pressable>
        <Text style={[styles.footnote, { color: theme.textDim }]}>
          Unpairing revokes this phone’s token on the box and removes it here. If the box can’t be reached or runs an older
          bridge, also run{' '}
          <Text style={styles.mono}>hermes-mobile devices revoke {creds.deviceId ?? '<id>'}</Text> there.
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

function pushDetail(st: PushState): string | null {
  switch (st.kind) {
    case 'unsupported':
      return 'Push needs the Android app built with the hermes-push module.';
    case 'no_distributor':
      return 'Install ntfy (F-Droid or Play), set its default server to the box’s ntfy address, then come back here.';
    case 'off':
      return 'Hermes won’t notify this phone. The Inbox still has everything.';
    case 'registered':
      return st.notificationsEnabled ? null : 'Notifications are blocked for Hermes in Android settings.';
    case 'error':
      return st.message;
    default:
      return null;
  }
}

function PushSection({ theme }: { theme: Theme }) {
  const st = useSyncExternalStore(push.subscribe, push.getSnapshot);
  const [busy, setBusy] = useState(false);
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    fn()
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };
  const detail = pushDetail(st);
  const action =
    st.kind === 'off' || st.kind === 'error'
      ? { label: st.kind === 'off' ? 'Turn on' : 'Retry', fn: () => push.register() }
      : st.kind === 'registered'
        ? { label: 'Turn off', fn: () => push.unregister() }
        : st.kind === 'no_distributor'
          ? { label: 'Check again', fn: async () => push.recheck() }
          : null;
  return (
    <Section title="Push notifications" theme={theme}>
      <Row label="Status" theme={theme} dot={dotColor(theme, st.kind === 'registered' ? 'ok' : st.kind === 'error' ? 'bad' : 'dim')}>
        {PUSH_COPY[st.kind]}
      </Row>
      {st.kind === 'registered' && st.origin ? (
        <Row label="Push server" theme={theme} mono>
          {st.origin}
        </Row>
      ) : null}
      {detail ? <Text style={[noteStyle(theme), styles.note]}>{detail}</Text> : null}
      {action ? (
        <Pressable onPress={() => run(action.fn)} accessibilityRole="button" accessibilityLabel={action.label} style={styles.link} disabled={busy}>
          {busy ? (
            <ActivityIndicator color={theme.link} />
          ) : (
            <Text style={[youText.link, { color: theme.link }]}>{action.label}</Text>
          )}
        </Pressable>
      ) : null}
    </Section>
  );
}

/**
 * APP-04: a new address means re-pairing. The device token is only ever sent to
 * the bridge it was paired with, so nothing here probes the new address with it:
 * Save confirms, unpairs (revoking the token on the current bridge) and opens the
 * pair screen with the new address filled in.
 */
function UrlEditor({
  current,
  onCancel,
  onSave,
}: {
  current: string;
  onCancel: () => void;
  onSave: (url: string) => Promise<void>;
}) {
  const theme = useTheme();
  const [value, setValue] = useState(current);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = () => {
    setError(null);
    const v = validateBridgeUrl(value);
    if (!v.ok) {
      setError(v.error);
      return;
    }
    if (v.url === current) {
      onCancel();
      return;
    }
    Alert.alert(
      'Pair with the new address?',
      `${v.url}\n\nThis phone will be unpaired from ${current} and you’ll need a new pairing code from the box (hermes-mobile pair). Cached chats on this phone will be deleted.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Unpair and continue',
          style: 'destructive',
          onPress: () => {
            setBusy(true);
            void onSave(v.url).catch(() => setBusy(false));
          },
        },
      ],
    );
  };

  return (
    <View style={styles.editor}>
      <Text style={[youText.rowLabel, styles.label, { color: theme.textDim }]}>Bridge address</Text>
      <TextInput
        value={value}
        onChangeText={setValue}
        autoFocus
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        textContentType="URL"
        onSubmitEditing={submit}
        placeholder="https://my-box.your-tailnet.ts.net:8443"
        placeholderTextColor={theme.textDim}
        style={[styles.input, styles.mono, { color: theme.text, backgroundColor: theme.surface, borderColor: theme.chipBorder }]}
      />
      {error && <Text style={[styles.error, { color: theme.danger }]}>{error}</Text>}
      <View style={styles.editorButtons}>
        <Pressable onPress={onCancel} accessibilityRole="button" disabled={busy} style={styles.editorButton}>
          <Text style={[youText.link, font('500'), { color: theme.textDim }]}>Cancel</Text>
        </Pressable>
        <Pressable onPress={submit} accessibilityRole="button" disabled={busy} style={styles.editorButton}>
          {busy ? <ActivityIndicator color={theme.link} /> : <Text style={[youText.link, { color: theme.link }]}>Save</Text>}
        </Pressable>
      </View>
    </View>
  );
}

/**
 * A titled settings group on a GlassCard. `rim` puts the group on the glowing RimEdge
 * instead (the Box card: the ONE rim on the screen).
 */
export function Section({ title, theme, rim, children }: { title: string; theme: Theme; rim?: boolean; children: ReactNode }) {
  return (
    <View style={styles.section}>
      <SectionLabel>{title.toUpperCase()}</SectionLabel>
      {rim ? (
        <RimEdge radius={radii.card} contentStyle={styles.card} testID="you-box-rim">
          {children}
        </RimEdge>
      ) : (
        <GlassCard style={styles.card}>{children}</GlassCard>
      )}
    </View>
  );
}

/** A row that opens a screen: 44dp+, pressed feedback, its description inside the target, a clean label. */
export function SettingsLink({ label, detail, href, testID }: { label: string; detail?: string; href: Href; testID: string }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => router.push(href)}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={detail}
      testID={testID}
      style={({ pressed }) => [styles.linkRow, pressed && { opacity: 0.6 }]}
    >
      <View style={styles.linkBody}>
        <Text style={[youText.title, { color: theme.text }]}>{label}</Text>
        {detail ? <Text style={[youText.meta, { color: theme.textDim }]}>{detail}</Text> : null}
      </View>
      <Text style={[styles.chev, { color: theme.link }]} accessibilityElementsHidden importantForAccessibility="no">
        ›
      </Text>
    </Pressable>
  );
}

export function Row({ label, theme, mono, dot, children }: { label: string; theme: Theme; mono?: boolean; dot?: string; children: ReactNode }) {
  return (
    <View style={styles.row}>
      <Text style={[youText.rowLabel, { color: theme.textDim }]}>{label}</Text>
      <View style={styles.rowValueLine}>
        {dot ? <StatusDot color={dot} glow={dot === theme.accent} /> : null}
        <Text style={[youText.rowValue, styles.rowValueText, { color: theme.text }, mono && [styles.mono, styles.monoValue]]} selectable>
          {children}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 40 },
  section: { marginBottom: 22 },
  card: { paddingHorizontal: 16, paddingVertical: 10 },
  row: { paddingVertical: 6, gap: 4 },
  rowValueLine: { flexDirection: 'row', alignItems: 'center' },
  rowValueText: { flexShrink: 1 },
  mono: youText.mono,
  monoValue: { fontSize: 15 },
  link: { minHeight: 44, justifyContent: 'center', paddingVertical: 4 },
  linkRow: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8 },
  linkBody: { flex: 1, gap: 3 },
  chev: { fontSize: 22, ...font('400') },
  editorButton: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
  note: { marginVertical: 6 },
  editor: { paddingVertical: 8 },
  label: { marginBottom: 6 },
  input: { borderWidth: 1, borderRadius: radii.input, minHeight: 48, paddingHorizontal: 14, paddingVertical: 10, fontSize: 15 },
  error: { marginTop: 8, ...typography.meta },
  editorButtons: { flexDirection: 'row', justifyContent: 'flex-end', gap: 24, marginTop: 12 },
  danger: { borderWidth: 1, borderRadius: radii.card, minHeight: 52, paddingVertical: 14, alignItems: 'center', justifyContent: 'center' },
  footnote: { ...typography.meta, lineHeight: 18, marginTop: 10, marginHorizontal: 4 },
});

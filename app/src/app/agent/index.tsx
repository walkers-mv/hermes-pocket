/**
 * W3b-A Agent tab (header entry on the chat list): what the box runs, read-only.
 * Patch status (red when any is off), bridge + gateway, Telegram (D11: status
 * only, no switch), model + fallbacks, jobs, paired devices (revoke behind a
 * confirm, never this phone), and links to the read-only Memory / About you /
 * Persona / Skills pages (D12). A failed part shows "Unavailable" on its own;
 * the rest of the screen still renders.
 */
import { router } from 'expo-router';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { RulesBanner } from '@/components/RulesBanner';
import { Sheet } from '@/components/Sheet';
import { GlassCard } from '@/components/glass';
import { font, typography, useTheme, type Theme } from '@/components/theme';
import { SectionLabel, youText } from '@/components/you/kit';
import {
  canRevoke,
  crashRow,
  DOC_TITLES,
  fetchAgentStatus,
  fetchCrashes,
  partLabel,
  patchSummary,
  rulesRow,
  revokeDevice,
  revokeErrorText,
  routeMissing,
  shortException,
  telegramText,
  type AgentStatus,
  type CrashItem,
  type CrashSummary,
  type Device,
  type DocKey,
} from '@/lib/agent';
import { useApp } from '@/lib/AppContext';
import { relativeTime } from '@/lib/time';

const when = (s: number | null) => {
  if (s === null) return 'never';
  const r = relativeTime(s);
  return r === 'now' ? 'just now' : `${r} ago`;
};

export default function AgentScreen() {
  const theme = useTheme();
  const { client, conn, reportError } = useApp();
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [pulling, setPulling] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  const online = conn === 'ok';

  useEffect(() => {
    if (!client || !online) return;
    let live = true;
    fetchAgentStatus(client)
      .then((s) => {
        if (!live) return;
        setStatus(s);
        setError(null);
      })
      .catch((e: unknown) => {
        if (!live) return;
        if (!routeMissing(e)) reportError(e);
        setError(routeMissing(e) ? 'Your bridge doesn’t have the Agent status yet. Update and restart it on the box.' : e instanceof Error ? e.message : 'Couldn’t load the status');
      })
      .finally(() => {
        if (live) setPulling(false);
      });
    return () => {
      live = false;
    };
  }, [client, online, attempt, reportError]);

  const refresh = useCallback(() => {
    setPulling(true);
    setAttempt((n) => n + 1);
  }, []);

  const confirmRevoke = (d: Device) => {
    if (!canRevoke(d)) return;
    Alert.alert('Revoke device?', `“${d.name}” will be disconnected from Hermes and has to pair again to get back in.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Revoke',
        style: 'destructive',
        onPress: async () => {
          if (!client) return;
          setRevoking(d.id);
          try {
            await revokeDevice(client, d.id);
            setStatus((s) => (s && s.devices ? { ...s, devices: s.devices.filter((x) => x.id !== d.id) } : s));
          } catch (e) {
            reportError(e);
            Alert.alert('Couldn’t revoke', revokeErrorText(e));
          } finally {
            setRevoking(null);
          }
        },
      },
    ]);
  };

  const failed = (part: string) => status?.errors.find((e) => e.part === part)?.message ?? null;

  return (
    <SafeAreaView edges={['bottom']} style={styles.flex}>
      <ConnectionBanner />
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={pulling} onRefresh={refresh} enabled={online} tintColor={theme.textDim} />}
      >
        {!status ? (
          error ? (
            <View style={styles.center}>
              <Text style={[styles.h, { color: theme.text }]}>Couldn’t load the Agent status</Text>
              <Text style={[styles.dim, { color: theme.textDim }]}>{error}</Text>
              <Pressable onPress={refresh} accessibilityRole="button" style={styles.button}>
                <Text style={[youText.link, { color: theme.link }]}>Try again</Text>
              </Pressable>
            </View>
          ) : online ? (
            <ActivityIndicator style={styles.center} color={theme.textDim} accessibilityLabel="Loading status" />
          ) : (
            <Text style={[styles.dim, styles.center, { color: theme.textDim }]}>The Agent status loads once you’re connected.</Text>
          )
        ) : (
          <StatusView status={status} theme={theme} failed={failed} onRevoke={confirmRevoke} revoking={revoking} refreshError={error} />
        )}
        <Section title="Read-only" theme={theme}>
          {(Object.keys(DOC_TITLES) as DocKey[]).map((k) => (
            <LinkRow key={k} label={DOC_TITLES[k]} theme={theme} onPress={() => router.push({ pathname: '/agent/doc', params: { which: k } })} />
          ))}
          <LinkRow label="Skills" theme={theme} onPress={() => router.push('/agent/skills')} />
        </Section>
      </ScrollView>
    </SafeAreaView>
  );
}

function StatusView({
  status,
  theme,
  failed,
  onRevoke,
  revoking,
  refreshError,
}: {
  status: AgentStatus;
  theme: Theme;
  failed: (part: string) => string | null;
  onRevoke: (d: Device) => void;
  revoking: string | null;
  refreshError: string | null;
}) {
  const patches = patchSummary(status.patches);
  const tg = telegramText(status.gateway);
  const toneColor = (t: 'ok' | 'bad' | 'dim' | 'unknown') => (t === 'ok' ? theme.text : t === 'bad' ? theme.danger : theme.textDim);
  const unavailable = (part: string) => (
    <Text style={[styles.dim, { color: theme.textDim }]} testID={`unavailable-${part}`}>
      Unavailable{failed(part) ? `: ${failed(part)}` : ''}
    </Text>
  );
  const b = status.bridge;
  const g = status.gateway;
  const m = status.model;
  return (
    <View>
      {refreshError && <Text style={[styles.notice, { backgroundColor: theme.warnBg, color: theme.warnText }]}>Couldn’t refresh ({refreshError}).</Text>}
      {status.errors.length > 0 && (
        <Text testID="partial-errors" style={[styles.notice, { backgroundColor: theme.warnBg, color: theme.warnText }]}>
          Some parts couldn’t be read: {[...new Set(status.errors.map((e) => partLabel(e.part) || 'unknown'))].join(', ')}.
        </Text>
      )}
      <RulesBanner rules={status.rules} />
      <View
        testID="patch-banner"
        accessibilityLabel={patches.text}
        style={[styles.banner, patches.tone === 'bad' ? { backgroundColor: theme.danger } : { backgroundColor: theme.card, borderColor: theme.cardEdge, boxShadow: theme.cardShadow, borderWidth: 1 }]}
      >
        <Text style={[styles.bannerText, { color: patches.tone === 'bad' ? theme.onDanger : toneColor(patches.tone) }]}>{patches.text}</Text>
        {patches.tone === 'bad' && (
          <Text style={[styles.bannerSub, { color: theme.onDanger }]}>Not applied: {patches.missing.join(', ')}</Text>
        )}
      </View>
      {status.patches && status.patches.length > 0 && (
        <Section title="Patches" theme={theme}>
          {status.patches.map((p) => (
            <Row key={p.name} label={p.name} value={p.applied ? 'applied' : 'NOT applied'} tone={p.applied ? 'ok' : 'bad'} sub={p.detail} theme={theme} />
          ))}
        </Section>
      )}
      {rulesRow(status.rules) && (
        <Section title="Approval rules" theme={theme}>
          <Row
            label="Block rules"
            value={rulesRow(status.rules)!.value}
            tone={rulesRow(status.rules)!.tone}
            sub={status.rules?.reason ?? null}
            theme={theme}
          />
        </Section>
      )}
      {status.crashes && <CrashesSection summary={status.crashes} theme={theme} />}
      <Section title="Bridge" theme={theme}>
        {b ? (
          <>
            <Row label="Version" value={[b.version, b.commit?.slice(0, 8)].filter(Boolean).join(' · ') || '—'} theme={theme} />
            <Row label="Started" value={when(b.startedAt)} theme={theme} />
            {b.chatPath && <Row label="Chat path" value={b.chatPath} theme={theme} />}
            {b.undeployed && <Row label="Update" value="New code on the box, not running yet (restart pending)" tone="bad" theme={theme} />}
          </>
        ) : (
          unavailable('bridge')
        )}
      </Section>
      <Section title="Gateway" theme={theme}>
        {g ? (
          <>
            <Row label="State" value={g.state ?? '—'} theme={theme} />
            {g.version && <Row label="Hermes" value={g.version} theme={theme} />}
            <Row label="Active agents" value={g.activeAgents === null ? '—' : String(g.activeAgents)} theme={theme} />
            {g.busy !== null && <Row label="Busy" value={g.busy ? 'yes' : 'no'} theme={theme} />}
            <Row label="Telegram" value={tg.text} tone={tg.tone} theme={theme} testID="telegram-status" />
          </>
        ) : (
          unavailable('gateway')
        )}
      </Section>
      <Section title="Model" theme={theme}>
        {m ? (
          <>
            <Row label="Default" value={m.default ?? '—'} theme={theme} />
            <Row label="Fallbacks" value={m.fallbacks.length ? m.fallbacks.join(', ') : 'none'} theme={theme} />
            {m.routes.length > 0 && <Row label="Routes" value={m.routes.join('\n')} theme={theme} />}
          </>
        ) : (
          unavailable('model')
        )}
      </Section>
      <Section title="Scheduled jobs" theme={theme}>
        {status.jobs ? (
          <Pressable onPress={() => router.push('/jobs')} accessibilityRole="button" accessibilityHint="Opens Scheduled">
            <Row label="Jobs" value={`${status.jobs.total} total${status.jobs.paused ? `, ${status.jobs.paused} paused` : ''}`} theme={theme} />
          </Pressable>
        ) : (
          unavailable('jobs')
        )}
      </Section>
      <Section title="Devices" theme={theme}>
        {status.devices ? (
          status.devices.length === 0 ? (
            <Text style={[styles.dim, { color: theme.textDim }]}>No devices.</Text>
          ) : (
            status.devices.map((d) => (
              <View key={d.id} style={styles.deviceRow} testID={`device-${d.id}`}>
                <View style={styles.flex}>
                  <Text style={[styles.label, { color: theme.text }]}>
                    {d.name}
                    {d.thisDevice ? ' (this phone)' : ''}
                  </Text>
                  <Text style={[styles.dim, { color: theme.textDim }]}>Last seen {when(d.lastSeen)}</Text>
                </View>
                {canRevoke(d) &&
                  (revoking === d.id ? (
                    <ActivityIndicator color={theme.textDim} />
                  ) : (
                    <Pressable
                      onPress={() => onRevoke(d)}
                      accessibilityRole="button"
                      accessibilityLabel={`Revoke ${d.name}`}
                      testID={`revoke-${d.id}`}
                      style={styles.revoke}
                    >
                      <Text style={[youText.link, { color: theme.danger }]}>Revoke</Text>
                    </Pressable>
                  ))}
              </View>
            ))
          )
        ) : (
          unavailable('devices')
        )}
      </Section>
    </View>
  );
}

/** A1: "Crashes (7 days): N" + the last one; tap for the recent list (no stacks on the phone). */
function CrashesSection({ summary, theme }: { summary: CrashSummary; theme: Theme }) {
  const { client, reportError } = useApp();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<CrashItem[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const row = crashRow(summary)!;
  const last = summary.last;
  const lastText = last
    ? `Last: ${shortException(last.exception)}${last.appVersion ? ` in ${last.appVersion}` : ''}, ${when(last.occurredAt)}`
    : null;
  const show = () => {
    setOpen(true);
    setItems(null);
    setFailed(null);
    if (!client) return;
    fetchCrashes(client)
      .then(setItems)
      .catch((e: unknown) => {
        if (!routeMissing(e)) reportError(e);
        setFailed(e instanceof Error ? e.message : 'Couldn’t load the crashes');
      });
  };
  return (
    <Section title="App" theme={theme}>
      <Pressable onPress={show} accessibilityRole="button" accessibilityHint="Lists recent crashes" testID="crash-row">
        <Row label={row.label} value={row.value} tone={row.tone} sub={lastText} theme={theme} />
      </Pressable>
      <Sheet visible={open} title="Recent crashes" onClose={() => setOpen(false)}>
        <ScrollView style={styles.sheetList}>
          {failed ? (
            <Text style={[styles.dim, { color: theme.textDim }]}>Couldn’t load the crashes ({failed}).</Text>
          ) : items === null ? (
            <ActivityIndicator color={theme.textDim} accessibilityLabel="Loading crashes" />
          ) : items.length === 0 ? (
            <Text style={[styles.dim, { color: theme.textDim }]}>No crashes reported.</Text>
          ) : (
            items.map((c) => (
              <View key={c.id} style={styles.crashItem} testID={`crash-${c.id}`}>
                <Text style={[styles.value, styles.left, { color: theme.text }]} selectable>
                  {shortException(c.exception)}
                </Text>
                <Text style={[styles.dim, { color: theme.textDim }]}>
                  {[c.kind === 'js' ? 'JS' : 'native', c.appVersion, when(c.occurredAt)].filter(Boolean).join(' · ')}
                </Text>
                {!!c.topFrame && (
                  <Text style={[styles.dim, styles.mono, { color: theme.textDim }]} numberOfLines={2} selectable>
                    {c.topFrame}
                  </Text>
                )}
              </View>
            ))
          )}
        </ScrollView>
      </Sheet>
    </Section>
  );
}

function Section({ title, theme, children }: { title: string; theme: Theme; children: ReactNode }) {
  return (
    <View style={styles.section}>
      <SectionLabel>{title.toUpperCase()}</SectionLabel>
      <GlassCard style={styles.card}>{children}</GlassCard>
    </View>
  );
}

function Row({
  label,
  value,
  sub,
  tone,
  theme,
  testID,
}: {
  label: string;
  value: string;
  sub?: string | null;
  tone?: 'ok' | 'bad' | 'dim';
  theme: Theme;
  testID?: string;
}) {
  const color = tone === 'bad' ? theme.danger : tone === 'dim' ? theme.textDim : theme.text;
  return (
    <View style={styles.row} testID={testID}>
      <Text style={[styles.label, { color: theme.textDim }]}>{label}</Text>
      <View style={styles.valueCol}>
        <Text style={[styles.value, { color }]} selectable>
          {value}
        </Text>
        {!!sub && <Text style={[styles.dim, { color: theme.textDim }]}>{sub}</Text>}
      </View>
    </View>
  );
}

function LinkRow({ label, theme, onPress }: { label: string; theme: Theme; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={({ pressed }) => [styles.link, pressed && { backgroundColor: theme.surfaceAlt }]}>
      <Text style={[styles.value, { color: theme.text }]}>{label}</Text>
      <Text style={[styles.chev, { color: theme.link }]}>›</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 12, paddingBottom: 32 },
  center: { alignItems: 'center', justifyContent: 'center', paddingVertical: 48, gap: 8 },
  h: { fontSize: 17, ...font('600'), textAlign: 'center' },
  dim: { ...typography.meta, lineHeight: 18 },
  button: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16 },
  notice: { ...typography.meta, lineHeight: 18, padding: 10, borderRadius: 12, overflow: 'hidden', marginBottom: 12 },
  banner: { padding: 16, borderRadius: 20, marginBottom: 8 },
  bannerText: { fontSize: 15, ...font('600') },
  bannerSub: { fontSize: 13, ...font('400'), marginTop: 4 },
  section: { marginTop: 20 },
  card: { paddingHorizontal: 16, paddingVertical: 6 },
  row: { flexDirection: 'row', paddingVertical: 9, gap: 12 },
  label: { fontSize: 15, ...font('400'), minWidth: 96 },
  valueCol: { flex: 1, alignItems: 'flex-end' },
  value: { fontSize: 15, ...font('500'), textAlign: 'right' },
  deviceRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 8, gap: 12 },
  revoke: { minHeight: 44, minWidth: 44, justifyContent: 'center', paddingHorizontal: 8 },
  sheetList: { maxHeight: 420, paddingHorizontal: 16 },
  crashItem: { paddingVertical: 10, gap: 2 },
  left: { textAlign: 'left' },
  mono: { ...youText.mono, fontSize: 12 },
  link: { minHeight: 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  chev: { fontSize: 20, ...font('400') },
});

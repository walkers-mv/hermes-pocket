/**
 * Dispatcher status (docs/design/kanban-dispatcher.md §6), from the board's menu and
 * Settings → Dispatcher. Everything is GET /kanban/dispatch as the bridge sent it:
 * the switch (PUT {enabled}), why dispatch is off, leader and picker last seen, the
 * active task, claims today / cap, the allowlist (read-only here: the owner edits the
 * file on the box) and the service credentials, each revocable after a confirm.
 */
import { Redirect, router, Stack, useFocusEffect } from 'expo-router';
import { useCallback, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { Sheet } from '@/components/Sheet';
import { cardStyle } from '@/components/glass';
import { font, radii, typography, useTheme } from '@/components/theme';
import { SectionLabel } from '@/components/you/kit';
import { useApp } from '@/lib/AppContext';
import { useKanbanApi, type DispatchCredential } from '@/lib/kanban';
import { claimedLine, errorCopy, heartbeatLine, reasonCopy, seenRecently, useDispatchStatus } from '@/lib/kanbanDispatch';
import { relativeTime } from '@/lib/time';

export default function DispatcherScreen() {
  const theme = useTheme();
  const k = theme.kanban;
  const { reportError } = useApp();
  const api = useKanbanApi();
  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  const d = useDispatchStatus(api, focused);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<DispatchCredential | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  if (!api) return <Redirect href="/pair" />;

  const flip = async (on: boolean) => {
    setBusy(true);
    setNotice(null);
    try {
      d.setStatus(await api.setDispatch(on));
    } catch (e) {
      reportError(e);
      setNotice(errorCopy(e, 'Couldn’t change the switch'));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (c: DispatchCredential) => {
    setRevoking(null);
    setNotice(null);
    try {
      await api.revokeCredential(c.id);
    } catch (e) {
      reportError(e);
      setNotice(errorCopy(e, 'Couldn’t revoke it'));
    }
    await d.reload();
  };

  const s = d.status;
  const now = d.loadedAt;
  const body = (() => {
    if (d.notHere) {
      return (
        <Text style={[styles.dim, { color: k.noteInfo }]} testID="dispatcher-not-here">
          The dispatcher works on the default profile only.
        </Text>
      );
    }
    if (!s) {
      return d.error ? (
        <Text style={[styles.text, { color: theme.danger, fontSize: 14 }]} testID="dispatcher-error">
          {errorCopy(d.error, 'Couldn’t load the dispatcher status')}
        </Text>
      ) : (
        <ActivityIndicator color={theme.textDim} />
      );
    }
    const leaderOk = seenRecently(s.leaderSeenAt, now);
    const hb = s.active ? heartbeatLine(s.active.lastAliveAt, now) : null;
    return (
      <>
        <View style={[cardStyle(theme), styles.card, { backgroundColor: k.card, borderColor: k.cardBorder }]}>
          <View style={styles.switchRow}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.big, { color: theme.text }]}>Dispatch</Text>
              <Text style={[styles.state, { color: s.enabled ? k.noteLive : k.noteWarn }]} testID="dispatcher-state">
                {s.enabled ? (leaderOk ? 'On' : 'On, but the leader is offline') : (reasonCopy(s.reason) ?? 'Off')}
              </Text>
            </View>
            <Switch value={s.switchedOn} disabled={busy} onValueChange={(v) => void flip(v)} trackColor={{ false: theme.chipBorder, true: theme.accent }} accessibilityLabel="Dispatch on" testID="dispatcher-switch" />
          </View>
          {s.reasons.length > 1 ? (
            <View style={{ gap: 2 }} testID="dispatcher-reasons">
              {s.reasons.map((r) => (
                <Text key={r} style={[styles.dim, { color: k.noteInfo }]}>
                  · {reasonCopy(r)}
                </Text>
              ))}
            </View>
          ) : null}
          <Text style={[styles.dim, { color: k.noteInfo }]}>Turning it off also asks the running lane to stop.</Text>
        </View>

        <Section label="Activity">
          <Row label="Leader last seen" value={s.leaderSeenAt ? relativeTime(s.leaderSeenAt, now) : 'never'} warn={!leaderOk} testID="leader-seen" />
          <Row label="Picker last seen" value={s.pickerSeenAt ? relativeTime(s.pickerSeenAt, now) : 'never'} testID="picker-seen" />
          <Row label="Claims today" value={`${s.claimsToday} of ${s.dailyClaimCap ?? '?'}`} testID="claims-today" />
          {s.active ? (
            <Pressable
              onPress={() => router.push({ pathname: '/kanban/[id]', params: { id: s.active!.taskId } })}
              style={[styles.row, { backgroundColor: k.row, borderColor: k.cardBorder }]}
              accessibilityRole="button"
              testID="dispatcher-active"
            >
              <View style={{ flex: 1 }}>
                <Text style={[styles.text, { color: theme.text, fontSize: 15 }]}>Active task {s.active.taskId}</Text>
                <Text style={[styles.text, { color: hb?.stale ? k.noteWarn : k.noteInfo, fontSize: 13, marginTop: 2 }]}>
                  {[claimedLine(s.active.holder, s.active.laneName), hb?.text, s.active.cancelRequested ? 'stop requested' : null]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
              </View>
              <Text style={[styles.text, { color: k.link, fontSize: 16 }]}>›</Text>
            </Pressable>
          ) : (
            <Row label="Active task" value="none" testID="dispatcher-active-none" />
          )}
        </Section>

        <Section label="Allowlist">
          {s.allowlist.error ? (
            <Text style={[styles.text, { color: k.noteWarn, fontSize: 14 }]} testID="allowlist-error">
              {s.allowlist.error}
            </Text>
          ) : null}
          {s.allowlist.repos.length === 0 && !s.allowlist.error ? <Text style={[styles.dim, { color: k.noteInfo }]}>No repos.</Text> : null}
          {s.allowlist.repos.map((r) => (
            <View key={r.name} style={[styles.row, { backgroundColor: k.row }]} testID={`allow-${r.name}`}>
              <Text style={[styles.text, { color: theme.text, fontSize: 15, flex: 1 }]}>{r.name}</Text>
              <Text style={[styles.text, { color: k.noteInfo, fontSize: 13 }]}>{r.merge === 'approve' ? 'merges after you approve' : 'never merges'}</Text>
            </View>
          ))}
          {s.allowlist.sha ? (
            <Text style={[styles.dim, { color: k.noteInfo }]} testID="allowlist-sha">
              sha {s.allowlist.sha.slice(0, 12)}
            </Text>
          ) : null}
          <Text style={[styles.dim, { color: k.noteInfo }]}>Edited on the box only (~/.config/hermes-mobile/dispatch.toml).</Text>
        </Section>

        <Section label="Service credentials">
          {s.credentials.length === 0 ? <Text style={[styles.dim, { color: k.noteInfo }]}>None.</Text> : null}
          {s.credentials.map((c) => (
            <View key={c.id} style={[styles.row, { backgroundColor: k.row }]} testID={`cred-${c.id}`}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.text, { color: theme.text, fontSize: 15 }]}>{c.name}</Text>
                <Text style={[styles.text, { color: k.noteInfo, fontSize: 13, marginTop: 2 }]}>
                  {[c.scope, c.revokedAt ? `revoked ${relativeTime(c.revokedAt, now)}` : c.lastUsedAt ? `used ${relativeTime(c.lastUsedAt, now)}` : 'never used'].join(' · ')}
                </Text>
              </View>
              {c.revokedAt ? null : (
                <Pressable onPress={() => setRevoking(c)} style={[styles.revoke, { borderColor: theme.danger, backgroundColor: theme.surface }]} accessibilityRole="button" testID={`revoke-${c.id}`}>
                  <Text style={[styles.revokeText, { color: theme.danger }]}>Revoke</Text>
                </Pressable>
              )}
            </View>
          ))}
        </Section>
      </>
    );
  })();

  return (
    <View style={styles.flex}>
      <Stack.Screen options={{ title: 'Dispatcher' }} />
      <ScrollView
        contentContainerStyle={styles.body}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={async () => {
              setRefreshing(true);
              await d.reload();
              setRefreshing(false);
            }}
          />
        }
        testID="dispatcher"
      >
        {notice ? (
          <Text style={[styles.text, { color: k.noteWarn, fontSize: 13 }]} testID="dispatcher-notice">
            {notice}
          </Text>
        ) : null}
        {body}
      </ScrollView>
      <Sheet visible={revoking !== null} title={`Revoke ${revoking?.name ?? ''}?`} onClose={() => setRevoking(null)}>
        <View style={styles.sheetBody}>
          <Text style={[styles.text, { color: theme.text, fontSize: 15, lineHeight: 21 }]}>
            It stops working at once. A new one has to be made on the box (hermes-mobile service-token).
          </Text>
          <Pressable
            onPress={() => revoking && void revoke(revoking)}
            style={[styles.confirm, { backgroundColor: theme.danger }]}
            accessibilityRole="button"
            testID="revoke-confirm"
          >
            <Text style={[styles.confirmText, { color: theme.onDanger }]}>Revoke</Text>
          </Pressable>
        </View>
      </Sheet>
    </View>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.section}>
      <SectionLabel style={styles.sectionLabel}>{label}</SectionLabel>
      {children}
    </View>
  );
}

function Row({ label, value, warn, testID }: { label: string; value: string; warn?: boolean; testID?: string }) {
  const theme = useTheme();
  const k = theme.kanban;
  return (
    <View style={[styles.row, { backgroundColor: k.row, borderColor: k.cardBorder }]} testID={testID}>
      <Text style={[styles.text, { color: theme.text, fontSize: 15, flex: 1 }]}>{label}</Text>
      <Text style={[styles.text, { color: warn ? k.noteWarn : k.noteInfo, fontSize: 14 }]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  text: { ...font('400') },
  body: { paddingHorizontal: 20, paddingTop: 16, paddingBottom: 32, gap: 18 },
  card: { padding: 16, gap: 8 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  big: { ...typography.rowTitle, fontSize: 17 },
  state: { fontSize: 14, ...font('500'), marginTop: 2 },
  dim: { ...typography.meta, lineHeight: 18 },
  section: { gap: 8 },
  sectionLabel: { marginBottom: 2 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 12, paddingHorizontal: 14, borderRadius: radii.input, borderWidth: 1 },
  revoke: { height: 34, paddingHorizontal: 14, borderRadius: 17, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  revokeText: { fontSize: 14, ...font('600') },
  sheetBody: { paddingHorizontal: 16, paddingTop: 4, gap: 10 },
  confirm: { height: 44, borderRadius: radii.iconButton, alignItems: 'center', justifyContent: 'center' },
  confirmText: { fontSize: 15, ...font('600') },
});

/**
 * You tab → Devices: the paired devices from GET /agent/status (`devices`) and Revoke
 * (DELETE /devices/{id}). This phone is never revocable here: that's Unpair.
 */
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { useApp } from '@/lib/AppContext';
import { canRevoke, fetchAgentStatus, revokeDevice, revokeErrorText, routeMissing, type Device } from '@/lib/agent';
import { relativeTime } from '@/lib/time';
import { font, useTheme } from '../theme';
import { youText } from './kit';
import { Section } from './SettingsBody';

const when = (s: number | null) => {
  if (s === null) return 'never';
  const r = relativeTime(s);
  return r === 'now' ? 'just now' : `${r} ago`;
};

export function DevicesSection() {
  const theme = useTheme();
  const { client, conn, reportError } = useApp();
  const online = conn === 'ok';
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!client || !online) return;
    let live = true;
    fetchAgentStatus(client)
      .then((s) => {
        if (!live) return;
        setDevices(s.devices);
        setError(s.devices ? null : (s.errors.find((e) => e.part === 'devices')?.message ?? 'Unavailable'));
      })
      .catch((e: unknown) => {
        if (!live) return;
        if (!routeMissing(e)) reportError(e);
        setError(routeMissing(e) ? 'Your bridge can’t list devices yet. Update it on the box.' : e instanceof Error ? e.message : 'Couldn’t load the devices');
      });
    return () => {
      live = false;
    };
  }, [client, online, attempt, reportError]);

  const retry = useCallback(() => {
    setError(null);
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
            setDevices((list) => (list ? list.filter((x) => x.id !== d.id) : list));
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

  return (
    <Section title="Devices" theme={theme}>
      {devices === null ? (
        error && online ? (
          <View style={styles.row}>
            <Text style={[styles.dim, { color: theme.textDim, flex: 1 }]} testID="devices-error">
              {error}
            </Text>
            <Pressable onPress={retry} accessibilityRole="button" accessibilityLabel="Load devices again" style={styles.action} testID="devices-retry">
              <Text style={[youText.link, { color: theme.link }]}>Retry</Text>
            </Pressable>
          </View>
        ) : online ? (
          <ActivityIndicator style={styles.loading} color={theme.textDim} accessibilityLabel="Loading devices" />
        ) : (
          <Text style={[styles.dim, styles.loading, { color: theme.textDim }]}>Devices load once you’re connected.</Text>
        )
      ) : devices.length === 0 ? (
        <Text style={[styles.dim, styles.loading, { color: theme.textDim }]}>No devices.</Text>
      ) : (
        devices.map((d, i) => (
          <View
            key={d.id}
            style={[styles.row, i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.border }]}
            testID={`you-device-${d.id}`}
          >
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
                  onPress={() => confirmRevoke(d)}
                  accessibilityRole="button"
                  accessibilityLabel={`Revoke ${d.name}`}
                  testID={`you-revoke-${d.id}`}
                  style={styles.action}
                >
                  <Text style={[youText.link, { color: theme.danger }]}>Revoke</Text>
                </Pressable>
              ))}
          </View>
        ))
      )}
    </Section>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8, minHeight: 52 },
  label: { fontSize: 16, ...font('500') },
  dim: { ...youText.meta },
  loading: { paddingVertical: 12 },
  action: { minHeight: 44, minWidth: 64, alignItems: 'center', justifyContent: 'center' },
});

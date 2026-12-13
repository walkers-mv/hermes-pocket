/**
 * One Inbox item: the target of hermes://inbox/{event_id} (push taps, via
 * +native-intent → /inbox/{id}) and of approval cards in the list. Marks the item
 * read on open, answers approvals, links on to the chat or job it is about, and
 * dismisses. Replaces n3's minimal screen.
 */
import { router, Stack, useLocalSearchParams, type Href } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { InboxCard, useNow } from '@/components/inbox/InboxCard';
import { useApprovals, useInboxClient } from '@/components/inbox/useInboxClient';
import { useTheme } from '@/components/theme';
import { ApiError } from '@/lib/api';
import { useApp } from '@/lib/AppContext';
import { inboxPath, targetFor, type InboxItem } from '@/lib/inbox';

const OPEN_LABEL: Record<InboxItem['kind'], string> = {
  approval: 'Open chat',
  job_failed: 'Open job',
  alert: 'Open run',
  brief: 'Open run',
  run_finished: 'Open chat',
};

export default function InboxItemScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { conn, reportError } = useApp();
  const client = useInboxClient();
  const theme = useTheme();
  const [item, setItem] = useState<InboxItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { locals, answer } = useApprovals(client, setItem);

  useEffect(() => {
    if (!client || !id) return;
    let alive = true;
    client.get(id).then(
      (it) => {
        if (!alive) return;
        if (!it) {
          setError('This notification couldn’t be read.');
          return;
        }
        setItem(it);
        if (it.readAt === null) client.markRead(id).catch(() => {});
      },
      (e: unknown) => {
        reportError(e);
        if (!alive) return;
        setError(
          e instanceof ApiError && e.code === 'not_found'
            ? 'This notification is gone: it was dismissed or expired.'
            : e instanceof Error
              ? e.message
              : 'Couldn’t load this notification',
        );
      },
    );
    return () => {
      alive = false;
    };
  }, [client, id, reportError]);

  const pending = item?.kind === 'approval' && item.approvalState !== 'resolved' && item.approvalState !== 'expired';
  const now = useNow(!!pending);

  const dismiss = useCallback(async () => {
    if (!client || !item) return;
    try {
      await client.dismiss(item.eventId);
      if (router.canGoBack()) router.back();
      else router.replace('/inbox');
    } catch (e) {
      reportError(e);
    }
  }, [client, item, reportError]);

  // Approvals link to their chat; everything else to wherever its card leads.
  const target = item
    ? item.kind === 'approval'
      ? item.sessionId
        ? `/session/${encodeURIComponent(item.sessionId)}`
        : null
      : targetFor(item)
    : null;

  return (
    <View style={[styles.flex, { backgroundColor: theme.bg }]}>
      <Stack.Screen options={{ title: 'Notification' }} />
      <ConnectionBanner />
      {error ? (
        <View style={styles.pad}>
          <Text style={{ color: theme.danger, fontSize: 15 }}>{error}</Text>
          <Pressable accessibilityRole="button" onPress={() => router.replace('/inbox')} style={styles.link}>
            <Text style={[styles.linkText, { color: theme.accent }]}>Go to Inbox</Text>
          </Pressable>
        </View>
      ) : !item ? (
        <ActivityIndicator testID="inbox-item-loading" style={styles.pad} color={theme.textDim} />
      ) : (
        <ScrollView contentContainerStyle={styles.pad}>
          <InboxCard
            item={item}
            now={now}
            local={locals[item.eventId]}
            online={conn === 'ok'}
            expanded
            onAnswer={(choice) => void answer(item, choice)}
          />
          {target && target !== inboxPath(item.eventId) ? (
            <Pressable accessibilityRole="button" onPress={() => router.push(target as Href)} style={styles.link}>
              <Text style={[styles.linkText, { color: theme.accent }]}>{OPEN_LABEL[item.kind]}</Text>
            </Pressable>
          ) : null}
          <Pressable accessibilityRole="button" onPress={() => void dismiss()} style={styles.link}>
            <Text style={[styles.linkText, { color: theme.textDim }]}>Dismiss</Text>
          </Pressable>
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  pad: { padding: 16 },
  link: { paddingVertical: 14 },
  linkText: { fontSize: 16, fontWeight: '600' },
});

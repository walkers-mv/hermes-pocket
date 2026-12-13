/** A job run's log: the cron session's messages, read-only. */
import { Redirect, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, FlatList, StyleSheet, Text, View } from 'react-native';
import { MessageBubble } from '@/components/MessageBubble';
import { useTheme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import { chatReducer, initialChat, type ChatItem } from '@/lib/chat';

export default function RunLogScreen() {
  const { sid, title } = useLocalSearchParams<{ id: string; sid: string; title?: string }>();
  const theme = useTheme();
  const { client, conn, reportError } = useApp();
  const [items, setItems] = useState<ChatItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!client || !sid) return;
    let alive = true;
    client.messages(sid).then(
      (messages) => alive && setItems(chatReducer(initialChat, { type: 'history', messages }).items),
      (e: unknown) => {
        reportError(e);
        if (alive) setError(e instanceof Error ? e.message : 'Couldn’t load this run');
      },
    );
    return () => {
      alive = false;
    };
  }, [client, sid, reportError]);

  if (!client) return <Redirect href="/pair" />;

  return (
    <View style={[styles.flex, { backgroundColor: theme.bg }]}>
      <Stack.Screen options={{ title: title || 'Run log' }} />
      {error ? (
        <Text style={[styles.pad, { color: theme.danger }]}>{error}</Text>
      ) : !items ? (
        <ActivityIndicator style={styles.pad} color={theme.textDim} />
      ) : (
        <FlatList
          data={items}
          keyExtractor={(it) => it.id}
          renderItem={({ item }) => <MessageBubble item={item} baseUrl={client.baseUrl} online={conn === 'ok' || conn === 'degraded'} />}
          contentContainerStyle={styles.list}
          ListEmptyComponent={<Text style={[styles.pad, { color: theme.textDim }]}>This run has no messages.</Text>}
          ListFooterComponent={<Text style={[styles.foot, { color: theme.textDim }]}>Read-only run log</Text>}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  pad: { padding: 16 },
  list: { padding: 12 },
  foot: { textAlign: 'center', fontSize: 12, paddingVertical: 16 },
});

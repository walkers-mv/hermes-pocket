/**
 * W3b-A share target (C4): "Hermes" in the Android share sheet lands here.
 * Pick "New chat" or "Continue <last chat>"; the shared text goes into that
 * chat's composer and files are uploaded by the composer (W2 path). Nothing is
 * sent until the user taps Send. Inside the paired guard (_layout.tsx).
 */
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTheme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import { cache } from '@/lib/cache';
import { chatParamsForShare, dropShare, lastChat, openChatFromEntry, peekShare, shareSummary, type ShareChoice } from '@/lib/share';

export default function ShareScreen() {
  const { key } = useLocalSearchParams<{ key?: string }>();
  const theme = useTheme();
  const { client, reportError } = useApp();
  const [payload] = useState(() => peekShare(key));
  const [last] = useState(() => lastChat(cache.sessions()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const go = async (choice: ShareChoice) => {
    if (!payload || !key || busy) return;
    setError(null);
    if (choice === 'continue') {
      if (!last) return;
      openChatFromEntry(router, chatParamsForShare(last, key));
      return;
    }
    if (!client) {
      setError('Not connected. Connect to the box to start a new chat, or continue your last one.');
      return;
    }
    setBusy(true);
    try {
      const s = await client.createSession();
      openChatFromEntry(router, chatParamsForShare(s, key));
    } catch (e) {
      reportError(e);
      setError(e instanceof Error ? `Couldn’t start a chat (${e.message}).` : 'Couldn’t start a chat.');
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => {
    dropShare(key);
    if (router.canGoBack()) router.back();
    else router.replace('/');
  };

  if (!payload) {
    return (
      <SafeAreaView style={[styles.flex, styles.center, { backgroundColor: theme.bg }]}>
        <Text style={[styles.title, { color: theme.text }]}>Nothing to share</Text>
        <Text style={[styles.body, { color: theme.textDim }]}>The shared item is gone. Share it again from the other app.</Text>
        <Pressable onPress={cancel} accessibilityRole="button" style={styles.button}>
          <Text style={{ color: theme.accent, fontWeight: '600', fontSize: 15 }}>Back to chats</Text>
        </Pressable>
      </SafeAreaView>
    );
  }

  const lastTitle = last ? last.title || last.preview || 'your last chat' : null;
  return (
    <SafeAreaView edges={['bottom']} style={[styles.flex, { backgroundColor: theme.bg }]}>
      <View style={styles.pad}>
        <Text style={[styles.title, { color: theme.text }]} testID="share-summary">
          {shareSummary(payload)} to send to Hermes
        </Text>
        <Text style={[styles.body, { color: theme.textDim }]}>
          {payload.files.length
            ? 'The files upload in the chat you pick. Nothing is sent until you tap Send.'
            : 'It goes into the message box of the chat you pick. Nothing is sent until you tap Send.'}
        </Text>
        <Pressable
          testID="share-new"
          onPress={() => void go('new')}
          disabled={busy}
          accessibilityRole="button"
          style={({ pressed }) => [styles.choice, { backgroundColor: pressed ? theme.surfaceAlt : theme.surface }]}
        >
          <Text style={[styles.choiceText, { color: theme.text }]}>New chat</Text>
          {busy && <ActivityIndicator color={theme.textDim} />}
        </Pressable>
        {last && (
          <Pressable
            testID="share-continue"
            onPress={() => void go('continue')}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel={`Continue ${lastTitle}`}
            style={({ pressed }) => [styles.choice, { backgroundColor: pressed ? theme.surfaceAlt : theme.surface }]}
          >
            <Text style={[styles.choiceText, { color: theme.text }]} numberOfLines={1}>
              Continue “{lastTitle}”
            </Text>
          </Pressable>
        )}
        {error && <Text style={[styles.error, { color: theme.danger }]}>{error}</Text>}
        <Pressable onPress={cancel} accessibilityRole="button" style={styles.button}>
          <Text style={{ color: theme.textDim, fontSize: 15 }}>Cancel</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { alignItems: 'center', justifyContent: 'center', padding: 32 },
  pad: { padding: 20, gap: 12 },
  title: { fontSize: 18, fontWeight: '600' },
  body: { fontSize: 14, lineHeight: 20, marginBottom: 8 },
  choice: { minHeight: 56, borderRadius: 12, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  choiceText: { fontSize: 16, fontWeight: '600', flexShrink: 1 },
  error: { fontSize: 14, lineHeight: 20 },
  button: { minHeight: 44, justifyContent: 'center', alignItems: 'center', marginTop: 8 },
});

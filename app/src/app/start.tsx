/**
 * W3b-A icon shortcuts "New chat" / "Temporary chat" land here
 * (hermes://shortcut/new|temporary → /start?kind=…, see lib/share.ts). Inside
 * the paired guard.
 *
 * APP-03: any app or web page can send the same hermes://shortcut/… link as the
 * launcher, so nothing is created until the user taps Start here. Then the chat
 * is created and replaces this screen.
 */
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import { openChatFromEntry } from '@/lib/share';
import { createErrorText, createTemporaryChat } from '@/lib/temporary';

export default function StartScreen() {
  const { kind } = useLocalSearchParams<{ kind?: string }>();
  const theme = useTheme();
  const { client, conn, reportError } = useApp();
  const [error, setError] = useState<string | null>(null);
  // 0 = waiting for the user's tap; each tap (first start or retry) bumps it.
  const [attempt, setAttempt] = useState(0);
  const started = useRef(0);
  const temporary = kind === 'temporary';

  useEffect(() => {
    if (attempt === 0 || !client || conn !== 'ok' || started.current === attempt) return;
    started.current = attempt;
    (async () => {
      try {
        if (temporary) {
          const s = await createTemporaryChat(client);
          openChatFromEntry(router, {
            id: s.id,
            title: s.title ?? '',
            temporary: '1',
            ...(s.expiresAt != null ? { expiresAt: String(s.expiresAt) } : {}),
          });
        } else {
          const s = await client.createSession();
          openChatFromEntry(router, { id: s.id, title: s.title ?? '' });
        }
      } catch (e) {
        reportError(e);
        setError(temporary ? createErrorText(e) : e instanceof Error ? e.message : 'Try again when connected.');
      }
    })();
  }, [client, conn, attempt, temporary, reportError]);

  return (
    <View style={[styles.flex, styles.center, { backgroundColor: theme.bg }]}>
      {error ? (
        <>
          <Text style={[styles.msg, { color: theme.text }]}>Couldn’t start a {temporary ? 'temporary ' : ''}chat</Text>
          <Text style={[styles.sub, { color: theme.textDim }]}>{error}</Text>
          <Pressable
            onPress={() => {
              setError(null);
              setAttempt((n) => n + 1);
            }}
            accessibilityRole="button"
            style={styles.button}
          >
            <Text style={{ color: theme.accent, fontWeight: '600' }}>Try again</Text>
          </Pressable>
        </>
      ) : attempt === 0 ? (
        <>
          <Text style={[styles.msg, { color: theme.text }]}>Start a {temporary ? 'temporary ' : 'new '}chat?</Text>
          <Pressable
            testID="start-confirm"
            onPress={() => setAttempt(1)}
            accessibilityRole="button"
            style={[styles.button, styles.primary, { backgroundColor: theme.accent }]}
          >
            <Text style={{ color: theme.accentText, fontWeight: '600' }}>Start {temporary ? 'temporary chat' : 'chat'}</Text>
          </Pressable>
          <Pressable
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
            accessibilityRole="button"
            style={styles.button}
          >
            <Text style={{ color: theme.textDim, fontWeight: '600' }}>Cancel</Text>
          </Pressable>
        </>
      ) : (
        <>
          <ActivityIndicator color={theme.textDim} />
          <Text style={[styles.sub, { color: theme.textDim }]}>
            {conn === 'ok' ? 'Starting a chat…' : 'Waiting for the connection to the box…'}
          </Text>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { alignItems: 'center', justifyContent: 'center', padding: 32, gap: 10 },
  msg: { fontSize: 17, fontWeight: '600' },
  sub: { fontSize: 14, textAlign: 'center', lineHeight: 20 },
  button: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16 },
  primary: { borderRadius: 10, paddingHorizontal: 24 },
});

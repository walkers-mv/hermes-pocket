/**
 * Full-screen artifact viewer (PRD A1/A3). Gets a short-lived signed URL from the
 * bridge and shows it locked down: same rules as CardView (only the artifact's own
 * signed root loads, no injected JS, no onMessage, no new windows, no file access).
 *
 * Action channel (docs/design/artifact-actions-and-state.md §1): the page may
 * navigate to `hermes-action:<reply|prefill|copy>#<base64url>`. Nothing from the
 * page runs here; the navigation is refused and mapped to one of three verbs.
 * Every verb asks first (the page is agent-written and can navigate without a tap,
 * APP-05). reply then hands the text back to the chat that opened this artifact
 * (`?session=`); prefill hands it back unsent; copy stays on the page. Without a
 * session (Library tab) reply/prefill show a hint.
 */
import * as Clipboard from 'expo-clipboard';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { font, useTheme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import {
  confirmSheet,
  NO_SESSION_HINT,
  planArtifactAction,
  putArtifactHandoff,
  sessionFromParam,
  type ArtifactHandoff,
} from '@/lib/artifactActions';
import { navDecision, type ArtifactVerb } from '@/lib/cards';

const TOAST_MS = 1800;

/** Back to the chat that opened this artifact (it's the screen below), carrying `h`. */
function returnToChat(session: string, h: ArtifactHandoff) {
  putArtifactHandoff(session, h);
  if (router.canGoBack()) router.back();
  else router.replace({ pathname: '/session/[id]', params: { id: session } });
}

export default function ArtifactScreen() {
  const { id, session: sessionParam } = useLocalSearchParams<{ id: string; session?: string }>();
  const session = sessionFromParam(sessionParam);
  const { client, reportError } = useApp();
  const theme = useTheme();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0); // bump to fetch a fresh signed link
  const refreshed = useRef(false);

  useEffect(() => {
    if (!client || !id) return;
    let alive = true;
    client.artifactUrl(id).then(
      (u) => {
        if (alive) setUrl(u);
      },
      (e: unknown) => {
        reportError(e);
        if (alive) setError(e instanceof Error ? e.message : 'Could not open this artifact');
      },
    );
    return () => {
      alive = false;
    };
  }, [client, id, attempt, reportError]);

  const retry = () => {
    setError(null);
    setAttempt((n) => n + 1);
  };

  // Transient one-line message: "Copied", or the no-session hint after a tap.
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = (msg: string) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast(msg);
    toastTimer.current = setTimeout(() => setToast(null), TOAST_MS);
  };
  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
  }, []);

  // One confirm at a time: a page that fires action links in a loop can't stack sheets.
  const confirming = useRef(false);
  const onArtifactAction = (verb: ArtifactVerb, payload: string) => {
    const plan = planArtifactAction(verb, payload, session);
    if (plan.kind === 'ignore') return;
    if (plan.kind === 'disabled') {
      showToast(plan.hint);
      return;
    }
    const sheet = confirmSheet(plan);
    if (!sheet || confirming.current) return;
    confirming.current = true;
    const done = () => {
      confirming.current = false;
    };
    const run = () => {
      done();
      switch (plan.kind) {
        case 'confirm_copy':
          Clipboard.setStringAsync(plan.text).then(
            () => showToast('Copied'),
            () => showToast('Couldn’t copy'),
          );
          return;
        case 'confirm_prefill':
          returnToChat(plan.session, { verb: 'prefill', text: plan.text });
          return;
        case 'confirm_reply':
          returnToChat(plan.session, { verb: 'reply', text: plan.text });
          return;
      }
    };
    Alert.alert(
      sheet.title,
      sheet.message,
      [
        { text: 'Cancel', style: 'cancel', onPress: done },
        { text: sheet.ok, onPress: run },
      ],
      { cancelable: true, onDismiss: done },
    );
  };

  return (
    <View style={styles.flex}>
      <Stack.Screen options={{ title: id?.replace(/\.html?$/, '') ?? 'Artifact' }} />
      {error ? (
        <View style={styles.center}>
          <Text style={[styles.msg, { color: theme.textDim }]}>{error}</Text>
          <Pressable
            onPress={retry}
            accessibilityRole="button"
            style={styles.retry}
          >
            <Text style={{ color: theme.link, ...font('600') }}>Try again</Text>
          </Pressable>
        </View>
      ) : !url ? (
        <ActivityIndicator style={styles.center} color={theme.textDim} />
      ) : (
        <WebView
          source={{ uri: url }}
          originWhitelist={['*']} // see CardView: the real allowlist is the hook below
          onShouldStartLoadWithRequest={(req) => {
            const d = navDecision(req.url, url);
            if (d.kind === 'artifact_action') {
              onArtifactAction(d.verb, d.payload);
              return false;
            }
            return d.kind === 'allow'; // bare hermes-action:<id> is a card button: nothing to run here
          }}
          // An expired link (bridge restart, >1 h): fetch a fresh one.
          onHttpError={(e) => {
            if (e.nativeEvent.statusCode === 403 && !refreshed.current) {
              refreshed.current = true; // once: a second 403 is a real error, not an old link
              setUrl(null);
              setAttempt((n) => n + 1);
            } else setError('This artifact failed to load.');
          }}
          onError={() => setError('This artifact failed to load. Are you connected?')}
          javaScriptEnabled
          domStorageEnabled={false}
          setSupportMultipleWindows={false}
          javaScriptCanOpenWindowsAutomatically={false}
          allowFileAccess={false}
          allowsLinkPreview={false}
          mixedContentMode="never"
          style={{ backgroundColor: theme.bg }}
        />
      )}
      {!session && !error && (
        <Text style={[styles.hint, { color: theme.textDim, borderTopColor: theme.border }]} numberOfLines={1}>
          {NO_SESSION_HINT}
        </Text>
      )}
      {toast && (
        <View pointerEvents="none" style={styles.toastWrap}>
          <Text
            style={[styles.toast, { backgroundColor: theme.text, color: theme.bg }]}
            accessibilityLiveRegion="polite"
            numberOfLines={2}
          >
            {toast}
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  msg: { fontSize: 15, textAlign: 'center', ...font('400') },
  retry: { marginTop: 12, padding: 8 },
  hint: { fontSize: 12, paddingHorizontal: 16, paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth, opacity: 0.8, ...font('400') },
  toastWrap: { position: 'absolute', left: 16, right: 16, bottom: 48, alignItems: 'center' },
  toast: { fontSize: 14, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 18, overflow: 'hidden', ...font('400') },
});

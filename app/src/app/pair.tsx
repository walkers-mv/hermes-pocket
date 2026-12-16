import Constants from 'expo-constants';
import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Platform, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { font, radii, typography, useTheme } from '@/components/theme';
import { PrimaryButton, youText } from '@/components/you/kit';
import { ApiError, BridgeClient, validateBridgeUrl } from '@/lib/api';
import { useApp } from '@/lib/AppContext';
import { lastBridgeUrl } from '@/lib/auth';

export default function PairScreen() {
  const theme = useTheme();
  const { signIn, authNotice, pairUrl } = useApp();
  // After "Change address" in Settings the new address is offered (APP-04).
  const [url, setUrl] = useState(pairUrl ?? '');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!pairUrl) lastBridgeUrl().then((u) => u && setUrl(u));
  }, [pairUrl]);

  const submit = async () => {
    setError(null);
    if (!url.trim() || !code.trim()) {
      setError('Enter the bridge address and the pairing code.');
      return;
    }
    const v = validateBridgeUrl(url);
    if (!v.ok) {
      setError(v.error);
      return;
    }
    const baseUrl = v.url;
    setBusy(true);
    try {
      const client = new BridgeClient(baseUrl, null);
      const deviceName = Constants.deviceName ?? `${Platform.OS} device`;
      const { token, user, deviceId } = await client.pair(code, deviceName);
      await signIn({ baseUrl, token, user, deviceId, deviceName, pairedAt: Date.now() });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'network') {
        setError('Can’t reach that address. Is Tailscale connected on this phone?');
      } else if (e instanceof ApiError && (e.isAuth || e.status === 400 || e.status === 410)) {
        setError('That code is wrong or expired. Run `hermes-mobile pair` on the box for a new one.');
      } else {
        setError(e instanceof Error ? e.message : 'Pairing failed');
      }
    } finally {
      setBusy(false);
    }
  };

  const input = [styles.input, { color: theme.text, backgroundColor: theme.surface, borderColor: theme.chipBorder }];
  return (
    <SafeAreaView style={styles.flex}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.flex}>
        <View style={styles.body}>
          <Text style={[styles.h1, { color: theme.text }]}>Connect to Hermes</Text>
          <Text style={[styles.p, { color: theme.textDim }]}>
            On your box, run <Text style={styles.mono}>hermes-mobile pair --user &lt;you&gt;</Text> and enter the code it prints. Codes
            expire after 10 minutes.
          </Text>

          {authNotice && (
            <Text style={[styles.notice, { color: theme.warnText, backgroundColor: theme.warnBg }]} accessibilityLiveRegion="polite">
              {authNotice}
            </Text>
          )}

          <Text style={[styles.label, { color: theme.textDim }]}>Bridge address</Text>
          <TextInput
            style={input}
            value={url}
            onChangeText={setUrl}
            placeholder="my-box.your-tailnet.ts.net:8443"
            placeholderTextColor={theme.textDim}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            textContentType="URL"
          />

          <Text style={[styles.label, { color: theme.textDim }]}>Pairing code</Text>
          <TextInput
            style={[input, styles.code]}
            value={code}
            onChangeText={setCode}
            placeholder="123456"
            placeholderTextColor={theme.textDim}
            autoCapitalize="characters"
            autoCorrect={false}
            textContentType="oneTimeCode"
            onSubmitEditing={submit}
          />

          {error && <Text style={[styles.error, { color: theme.danger }]}>{error}</Text>}

          <PrimaryButton label="Pair this phone" onPress={submit} disabled={busy} busy={busy} size={52} style={styles.button} />
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { padding: 24, paddingTop: 48 },
  h1: { ...typography.title, marginBottom: 8 },
  p: { fontSize: 15, lineHeight: 21, ...font('400'), marginBottom: 24 },
  mono: youText.mono,
  label: { ...typography.meta, marginBottom: 6, marginTop: 12 },
  input: { borderWidth: 1, borderRadius: radii.input, minHeight: 48, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16, ...font('400') },
  code: { ...youText.mono, letterSpacing: 4, fontSize: 20 },
  notice: { fontSize: 14, lineHeight: 20, ...font('400'), padding: 12, borderRadius: 12, overflow: 'hidden', marginBottom: 12 },
  error: { marginTop: 14, fontSize: 14, lineHeight: 20, ...font('400') },
  button: { marginTop: 24 },
});

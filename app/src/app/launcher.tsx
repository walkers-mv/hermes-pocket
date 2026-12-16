/**
 * RD lane `launcher`: B1 Composer-first Launcher screen (stack route `/launcher` outside `(tabs)`).
 *
 * - Status pill (`usePulse()`): needs-you + running counts; tap → `/work`; hidden when `unsupported`.
 * - Pinned prompts (`useSavedPrompts()`): 2-column grid; tap → C4 send, long-press → prefill input.
 * - Recent chats (2–4 resumable chips from `ChatListApi` + `cache`); "≡ All chats" → `/`.
 * - Text field above a primary ≥ 72dp hold-to-talk mic (hold → dictate via `src/voice/stt.ts`,
 *   release → send if there is text; tap → full `VoiceMode` via `LauncherVoiceHost`).
 * - `?voice=1` (from `hermes://shortcut/voice` / Android Quick Settings tile): enters voice mode
 *   once and clears the param; never auto-sends.
 */
import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { PromptsSheet } from '@/components/CommandSheets';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { MenuIcon, YouIcon } from '@/components/DrawerIcons';
import { HoldMicDock } from '@/components/launcher/HoldMicDock';
import { LauncherVoiceHost } from '@/components/launcher/LauncherVoiceHost';
import { PromptGrid } from '@/components/launcher/PromptGrid';
import { RecentChips } from '@/components/launcher/RecentChips';
import { StatusPill } from '@/components/launcher/StatusPill';
import { GlowButton } from '@/components/glass';
import { font, radii, sizes, typography, useTheme, type Theme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import { cache } from '@/lib/cache';
import { asChatSession, ChatListApi, visibleChats, type ChatSession } from '@/lib/chatlist';
import type { ConnState } from '@/lib/connectivity';
import { sendFromHome } from '@/lib/launch';
import { usePulse } from '@/lib/pulse';
import { useSavedPrompts } from '@/lib/savedPrompts';

function connLabel(conn: ConnState): string {
  switch (conn) {
    case 'ok':
      return 'Hermes · box online';
    case 'checking':
      return 'Hermes · checking…';
    case 'offline':
      return 'Hermes · offline';
    case 'unreachable':
      return 'Hermes · box unreachable';
    case 'degraded':
      return 'Hermes · degraded';
    case 'outdated':
      return 'Hermes · update needed';
  }
}

/** The unpaired screen's Pair button (GlowButton needs a fixed width). */
const PAIR_BTN_WIDTH = 200;

function connDotColor(conn: ConnState, theme: Theme): string {
  if (conn === 'ok') return theme.accent;
  if (conn === 'checking') return theme.textDim;
  return theme.badge;
}

export default function LauncherScreen() {
  const { voice } = useLocalSearchParams<{ voice?: string }>();
  const theme = useTheme();
  const { creds, client, conn, reportError } = useApp();
  const api = useMemo(() => (client ? new ChatListApi(client) : null), [client]);
  const { prompts, add: addPrompt, remove: removePrompt } = useSavedPrompts();

  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [promptsOpen, setPromptsOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [sessions, setSessions] = useState<ChatSession[]>(() => cache.sessions().map(asChatSession));
  const [focused, setFocused] = useState(true);

  const sendingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );

  const bridgeReachable = conn === 'ok' || conn === 'degraded';
  const live = bridgeReachable && focused && creds !== null;
  const { pulse, unsupported, refresh: refreshPulse } = usePulse(live);

  // `?voice=1` (from Quick Settings tile / shortcut): open voice mode once per incoming param,
  // clear param, never auto-send. Reset the guard once cleared so a second tile tap while
  // `/launcher` is already focused reopens voice mode.
  const voiceHandledRef = useRef(false);
  useEffect(() => {
    if (voice !== '1') {
      voiceHandledRef.current = false;
      return;
    }
    if (voiceHandledRef.current || !creds) return;
    voiceHandledRef.current = true;
    setVoiceOpen(true);
    try {
      router.setParams({ voice: undefined });
    } catch {
      // ignore if router stub omits setParams
    }
  }, [voice, creds]);

  const loadRecent = useCallback(async () => {
    if (!api) return;
    const { sessions: list } = await api.list('all', 12);
    if (!mountedRef.current) return;
    setSessions(list);
  }, [api]);

  useEffect(() => {
    if (!live) return;
    let cancelled = false;
    loadRecent().catch((e) => {
      if (!cancelled) reportError(e);
    });
    return () => {
      cancelled = true;
    };
  }, [live, loadRecent, reportError]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([loadRecent(), refreshPulse()]);
    } catch (e) {
      reportError(e);
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }, [loadRecent, refreshPulse, reportError]);

  const recentChats = useMemo(() => visibleChats(sessions, 'all'), [sessions]);

  const handleSend = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || sendingRef.current) return;
      if (!client || !bridgeReachable) {
        setSendError('Connect to your box before starting a new chat.');
        return;
      }
      sendingRef.current = true;
      setSending(true);
      setSendError(null);
      try {
        await sendFromHome(trimmed, { client });
        if (mountedRef.current) setDraft('');
      } catch (e) {
        reportError(e);
        if (mountedRef.current) {
          setSendError(e instanceof Error ? e.message : 'Couldn’t start a chat. Try again.');
        }
      } finally {
        sendingRef.current = false;
        if (mountedRef.current) setSending(false);
      }
    },
    [client, bridgeReachable, reportError],
  );

  const openAllChats = useCallback(() => {
    if (router.canGoBack()) {
      router.dismissTo('/');
    } else {
      router.replace('/');
    }
  }, []);

  const openRecentChat = useCallback((s: ChatSession) => {
    router.push({
      pathname: '/session/[id]',
      params: {
        id: s.id,
        title: s.title || s.displayTitle || '',
        ...(s.temporary ? { temporary: '1', ...(s.expiresAt != null ? { expiresAt: String(s.expiresAt) } : {}) } : {}),
      },
    });
  }, []);

  if (!creds) {
    return (
      <SafeAreaView style={styles.flex} testID="launcher-unpaired">
        <Stack.Screen options={{ headerShown: false }} />
        <View style={styles.unpaired}>
          <Text style={[styles.unpairedTitle, { color: theme.text }]}>Connect to Hermes</Text>
          <Text style={[styles.unpairedSub, { color: theme.textDim }]}>
            Pair this phone with your Hermes box to start chats and use voice mode.
          </Text>
          <GlowButton
            size={sizes.input}
            width={PAIR_BTN_WIDTH}
            onPress={() => router.replace('/pair')}
            accessibilityRole="button"
            accessibilityLabel="Pair this phone"
            testID="launcher-pair-btn"
            style={styles.pairBtn}
          >
            Pair device
          </GlowButton>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.flex} testID="launcher-screen">
      <Stack.Screen options={{ headerShown: false }} />

      <View style={styles.topBar}>
        <Pressable
          onPress={openAllChats}
          accessibilityRole="button"
          accessibilityLabel="All chats"
          testID="launcher-all-chats"
          style={({ pressed }) => [
            styles.allChatsBtn,
            { backgroundColor: pressed ? theme.surfaceAlt : theme.surface, borderColor: theme.border },
          ]}
        >
          <MenuIcon color={theme.text} size={20} />
          <Text style={[styles.allChatsText, { color: theme.text }]}>All chats</Text>
        </Pressable>

        <View
          style={[styles.connRow, { backgroundColor: theme.surface, borderColor: theme.border }]}
          testID="launcher-conn-status"
          accessible
          accessibilityLabel={connLabel(conn)}
        >
          <View style={[styles.connDot, { backgroundColor: connDotColor(conn, theme) }]} />
          <Text style={[styles.connText, { color: theme.textDim }]} numberOfLines={1}>
            {connLabel(conn)}
          </Text>
        </View>

        <Pressable
          onPress={() => router.push('/you')}
          accessibilityRole="button"
          accessibilityLabel="Settings"
          testID="launcher-settings"
          style={({ pressed }) => [
            styles.iconBtn,
            { backgroundColor: pressed ? theme.surfaceAlt : theme.surface, borderColor: theme.border },
          ]}
        >
          <YouIcon color={theme.text} size={22} />
        </Pressable>
      </View>

      <ConnectionBanner />

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <ScrollView
          style={styles.flex}
          contentContainerStyle={styles.scrollBody}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void onRefresh()}
              tintColor={theme.textDim}
            />
          }
        >
          <View style={styles.hero}>
            <Text style={[styles.title, { color: theme.text }]} accessibilityRole="header">
              What should Hermes do?
            </Text>
            <StatusPill
              pulse={pulse}
              unsupported={unsupported}
              online={bridgeReachable}
              onPress={() => router.push('/work')}
            />
          </View>

          <PromptGrid
            prompts={prompts}
            offline={!bridgeReachable}
            sending={sending}
            onSendPrompt={(p) => void handleSend(p.text)}
            onPrefillPrompt={(p) => setDraft(p.text)}
            onManage={() => setPromptsOpen(true)}
          />

          <RecentChips sessions={recentChats} onOpenChat={openRecentChat} />
        </ScrollView>

        <HoldMicDock
          draft={draft}
          onChangeDraft={setDraft}
          onSend={handleSend}
          onEnterVoiceMode={() => setVoiceOpen(true)}
          sending={sending}
          sendDisabled={!bridgeReachable || !client}
          errorNotice={sendError}
          onDismissError={() => setSendError(null)}
        />
      </KeyboardAvoidingView>

      <PromptsSheet
        visible={promptsOpen}
        onClose={() => setPromptsOpen(false)}
        prompts={prompts}
        onAdd={addPrompt}
        onRemove={removePrompt}
        onUse={(p) => {
          setPromptsOpen(false);
          setDraft(p.text);
        }}
        initialText={draft}
      />

      {voiceOpen && (
        <LauncherVoiceHost
          online={bridgeReachable}
          onClose={(createdId) => {
            setVoiceOpen(false);
            if (createdId) {
              router.push({ pathname: '/session/[id]', params: { id: createdId, title: '' } });
            }
          }}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 6,
    gap: 8,
  },
  allChatsBtn: {
    minHeight: sizes.iconButton,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    borderRadius: radii.iconButton,
    borderWidth: 1,
  },
  allChatsText: {
    fontSize: 14,
    ...font('600'),
  },
  connRow: {
    flexShrink: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 5,
  },
  connDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  connText: {
    ...typography.meta,
    flexShrink: 1,
  },
  iconBtn: {
    width: sizes.iconButton,
    height: sizes.iconButton,
    borderRadius: radii.iconButton,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scrollBody: {
    paddingHorizontal: 20,
    paddingTop: 14,
    paddingBottom: 20,
    gap: 24,
  },
  hero: {
    gap: 14,
  },
  title: {
    ...typography.title,
    lineHeight: 36,
  },
  unpaired: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    gap: 12,
  },
  unpairedTitle: {
    ...typography.heading,
    fontSize: 22,
  },
  unpairedSub: {
    ...typography.body,
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
  },
  pairBtn: {
    marginTop: 8,
  },
});

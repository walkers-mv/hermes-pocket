import * as Clipboard from 'expo-clipboard';
import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, FlatList, KeyboardAvoidingView, Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Composer } from '@/components/Composer';
import { ModelSheet, PromptsSheet, SkillsSheet, UsageSheet } from '@/components/CommandSheets';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { ContextMeter, ContextSheet, ToolScopeBadges, ToolScopeSheet } from '@/components/ContextMeter';
import {
  EditSheet,
  MessageActionSheet,
  RegenerateSheet,
  SelectTextSheet,
  SkillNameSheet,
  TraceSheet,
  useSpeech,
} from '@/components/MessageActions';
import { MessageBubble, type ApprovalContext } from '@/components/MessageBubble';
import { MenuSheet } from '@/components/Sheet';
import { SlashPalette } from '@/components/SlashPalette';
import { SteerChips } from '@/components/SteerChips';
import { StreamKeepAwake } from '@/components/StreamKeepAwake';
import { TemporaryBanner } from '@/components/TemporaryBanner';
import { VoiceMode, VoiceModeIcon } from '@/components/VoiceMode';
import { useTheme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import { cache } from '@/lib/cache';
import { ApiError } from '@/lib/api';
import { takeArtifactHandoff } from '@/lib/artifactActions';
import type { Card, CardAction } from '@/lib/cards';
import type { ChatItem } from '@/lib/chat';
import {
  fetchContext,
  fetchToolsets,
  instructionLabel,
  lastAssistantId,
  messageActions as actionsForItem,
  postApproval,
  type ContextInfo,
  type MessageActionKey,
  type Toolset,
} from '@/lib/chatSurface';
import { approvalOutcome, type ApprovalLocal } from '@/lib/inbox';
import {
  commandErrorText,
  commandStatus,
  exactCommand,
  paletteEntries,
  paletteQuery,
  rotatedTo,
  serverMessageId,
  showsAction,
  type PaletteEntry,
} from '@/lib/commands';
import type { CommandName, ReactionKind, ReactionMap } from '@/lib/protocol';
import {
  answersFromReplies,
  onChip,
  quoteFor,
  reactionsOn,
  replyLines,
  replyOn,
  useMessageMeta,
  usePendingAnswers,
  useQuote,
} from '@/lib/reactions';
import { useSavedPrompts } from '@/lib/savedPrompts';
import { takeShare } from '@/lib/share';
import { useChat } from '@/lib/useChat';
import { temporaryFromParams, useTemporaryLeave } from '@/lib/temporary';

type SheetName = 'model' | 'skills' | 'usage' | 'prompts' | 'menu' | 'context' | 'tools' | 'regenerate' | null;

/** An older bridge without the W2 route: hide the feature quietly instead of reporting an error. */
const missingRoute = (e: unknown) => e instanceof ApiError && (e.status === 404 || e.status === 405 || e.status === 501);

const openChat = (id: string, title: string | null, how: 'push' | 'replace', draft?: string | null) => {
  const params = { id, title: title ?? '', ...(draft ? { draft } : {}) };
  if (how === 'replace') router.replace({ pathname: '/session/[id]', params });
  else router.push({ pathname: '/session/[id]', params });
};

export default function ChatScreen() {
  const {
    id,
    title,
    draft: initialDraft,
    runId: hintRunId,
    after: hintAfter,
    temporary: tempParam,
    expiresAt: expiresParam,
    share: shareKey,
  } = useLocalSearchParams<{
    id: string;
    title?: string;
    draft?: string;
    runId?: string;
    after?: string;
    temporary?: string;
    expiresAt?: string;
    /** W3b share target: one-time key for text (→ draft) and files (→ composer uploads). */
    share?: string;
  }>();
  const theme = useTheme();
  const [shared] = useState(() => takeShare(shareKey));
  const [draft, setDraft] = useState(() => shared?.text ?? initialDraft ?? '');
  const { client, conn, health, reportError, outbox } = useApp();
  // W3 temporary chat: banner + confirm-and-delete on leaving.
  const temp = useMemo(() => temporaryFromParams(id, tempParam, expiresParam), [id, tempParam, expiresParam]);
  const { requestClose } = useTemporaryLeave({
    active: temp.temporary,
    client,
    sessionId: id,
    forget: () => {
      cache.forgetSession(id);
      outbox.dropSession(id);
    },
    onError: (m) => Alert.alert('Chat not deleted', m),
  });

  // /compress moved this chat to a new session: say so, then continue there.
  const followRotation = useCallback(
    (newId: string) => {
      Alert.alert('Chat compressed', 'This chat now continues in a new, compressed session. Opening it.');
      openChat(newId, title ?? null, 'replace');
    },
    [title],
  );
  const [notice, setNotice] = useState<string | null>(null);
  const { state, send, sendWith, stop, retry, retryStream, refresh, retryLast, regenerate, editResend, instruct } = useChat(id, {
    onRotated: followRotation,
    // Text handed back (a refused /retry, a failed steer) goes in front of anything typed since.
    onRestoreDraft: (t) => setDraft((cur) => (cur.trim() ? `${t}\n${cur}` : t)),
    onCommandError: (e) => setNotice(commandErrorText(e)),
    onNotice: setNotice,
    // From the chat list's background strip: skips the active-run lookup.
    attachHint: hintRunId ? { runId: hintRunId, after: Number(hintAfter) >= 0 ? Number(hintAfter) : 0 } : null,
  });
  const [sheet, setSheet] = useState<SheetName>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [actionsFor, setActionsFor] = useState<ChatItem | null>(null);
  const [selectText, setSelectText] = useState<string | null>(null);
  const [editing, setEditing] = useState<ChatItem | null>(null);
  const [skillFor, setSkillFor] = useState<ChatItem | null>(null);
  const [traceFor, setTraceFor] = useState<ChatItem | null>(null);
  const speech = useSpeech();
  const [voiceOpen, setVoiceOpen] = useState(false);

  // W2-A1 header data: context meter (refreshed after each reply) and tool scope.
  const [context, setContext] = useState<ContextInfo | null>(null);
  const [toolsets, setToolsets] = useState<Toolset[] | null>(null);
  useEffect(() => {
    if (!client || state.busy) return;
    let cancelled = false;
    fetchContext(client, id).then(
      (c) => !cancelled && setContext(c),
      (e) => {
        if (!missingRoute(e)) reportError(e);
        if (!cancelled) setContext(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, id, state.busy, reportError]);
  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    fetchToolsets(client).then(
      (t) => !cancelled && setToolsets(t),
      (e) => {
        if (!missingRoute(e)) reportError(e);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, reportError]);
  const { prompts, add: addPrompt, remove: removePrompt } = useSavedPrompts();

  const query = paletteQuery(draft);
  const entries = useMemo(() => (query === null ? [] : paletteEntries(query, health, prompts)), [query, health, prompts]);

  /** Run a bridge command with a status line; follows a rotation; never shows message text. */
  const command = useCallback(
    async <T,>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
      if (working) return undefined;
      setWorking(label);
      setNotice(null);
      try {
        return await fn();
      } catch (e) {
        reportError(e);
        const newId = rotatedTo(e);
        if (newId) followRotation(newId);
        else setNotice(commandErrorText(e));
        return undefined;
      } finally {
        setWorking(null);
      }
    },
    [working, reportError, followRotation],
  );

  const runCommand = useCallback(
    (name: CommandName) => {
      const st = commandStatus(health, name);
      if (!st.available) {
        setNotice(`/${name} isn’t available: ${st.reason}`);
        return;
      }
      setDraft('');
      if (!client) return;
      switch (name) {
        case 'new':
          void command('Starting a new chat…', async () => {
            const s = await client.createSession();
            openChat(s.id, s.title, 'replace');
          });
          return;
        case 'retry':
          if (state.busy) setNotice('Hermes is still replying. Try again when it’s done.');
          else if (!retryLast()) setNotice('There’s no message to retry yet.');
          return;
        case 'undo':
          void command('Undoing…', async () => {
            const r = await client.undo(id);
            await refresh();
            setNotice(r.rewoundCount ? `Removed your last message and its reply (${r.rewoundCount} rows).` : 'Removed your last message.');
          });
          return;
        case 'compress':
          Alert.alert(
            'Compress this chat?',
            'Hermes summarises older messages to free up context. It can take a minute, and may continue the chat in a new session.',
            [
              { text: 'Cancel', style: 'cancel' },
              {
                text: 'Compress',
                onPress: () =>
                  void command('Compressing…', async () => {
                    const r = await client.compress(id);
                    const counts =
                      r.messagesBefore !== null && r.messagesAfter !== null ? ` (${r.messagesBefore} → ${r.messagesAfter} messages)` : '';
                    if (r.rotated && r.sessionId && r.sessionId !== id) {
                      Alert.alert('Chat compressed', `Compressed${counts}. The chat continues in a new session; opening it.`);
                      openChat(r.sessionId, title ?? null, 'replace');
                      return;
                    }
                    await refresh();
                    setNotice(r.compressed ? `Compressed${counts}.` : 'Nothing to compress yet.');
                  }),
              },
            ],
          );
          return;
        case 'model':
        case 'skills':
        case 'usage':
          setSheet(name);
          return;
        case 'cancel':
          // STEER: the Stop button's old job, through the same stop() (no second cancel path).
          if (!state.busy) setNotice('Nothing is running');
          else stop();
          return;
        case 'steer':
          return; // not a typed command: sending while busy steers
      }
    },
    [health, client, command, id, refresh, retryLast, stop, state.busy, title],
  );

  const pick = (e: PaletteEntry) => {
    if (e.kind === 'command') runCommand(e.command.name);
    else if (e.kind === 'prompt') setDraft(e.prompt.text);
    else {
      setDraft('');
      setSheet('prompts');
    }
  };

  const forkChat = () =>
    void command('Forking…', async () => {
      if (!client) return;
      const s = await client.fork(id);
      openChat(s.id, s.title, 'push');
    });

  const branchFrom = (item: ChatItem) => {
    const mid = serverMessageId(item.id);
    if (mid === null || !client) return;
    void command('Branching…', async () => {
      const { session, cutText } = await client.branch(id, mid);
      // The new chat holds everything before this message; offer it back in the composer.
      openChat(session.id, session.title, 'push', cutText);
    });
  };

  const canFork = showsAction(health, 'fork');
  const canBranch = showsAction(health, 'branch');
  const canRetry = commandStatus(health, 'retry').available;

  // RX: reaction chips and reply-to-message, only when the bridge advertises them.
  const canReact = reactionsOn(health);
  const canReply = replyOn(health);
  const metaCaps = useMemo(() => ({ reactions: canReact, reply: canReply }), [canReact, canReply]);
  const meta = useMessageMeta(client, id, metaCaps, state.busy ? null : state.items.length, reportError);
  const pendingAnswers = usePendingAnswers(state.items);
  const quoteBar = useQuote(state.items);
  const shownReactions: ReactionMap = useMemo(
    () => ({ ...answersFromReplies(state.items, meta.replies), ...meta.reactions, ...pendingAnswers.answers }),
    [state.items, meta.replies, meta.reactions, pendingAnswers.answers],
  );
  const reactionFor = (item: ChatItem): ReactionKind | null => {
    const sid = serverMessageId(item.id);
    return sid === null ? null : (shownReactions[sid] ?? null);
  };
  const replyLineFor = useMemo(() => replyLines(state.items, meta.replies), [state.items, meta.replies]);
  // FlatList cells re-render on `data`; chip and ↩ state live outside it.
  const rxExtra = useMemo(() => ({ shownReactions, replyLineFor, canReact }), [shownReactions, replyLineFor, canReact]);
  const { react: postReaction } = meta;
  const { add: addPendingAnswer } = pendingAnswers;
  const onReact = useCallback(
    (item: ChatItem, kind: ReactionKind) =>
      onChip(item, kind, { sendWith, react: postReaction, addPendingAnswer, notice: setNotice }),
    [sendWith, postReaction, addPendingAnswer],
  );

  const lastReplyId = useMemo(() => lastAssistantId(state.items), [state.items]);
  const sheetActions = actionsFor
    ? actionsForItem(actionsFor, {
        busy: state.busy,
        isLastAssistant: actionsFor.id === lastReplyId,
        canBranch,
        canRetry,
        canReply,
      })
    : [];
  const busyNotice = () => setNotice('Hermes is still replying. Try again when it’s done.');

  const onMessageAction = (key: MessageActionKey, item: ChatItem) => {
    const mid = serverMessageId(item.id);
    switch (key) {
      case 'reply':
        quoteBar.setQuote(quoteFor(item));
        return;
      case 'copy':
        void Clipboard.setStringAsync(item.content);
        return;
      case 'select':
        setSelectText(item.content);
        return;
      case 'share':
        Share.share({ message: item.content }).catch(() => setNotice('Couldn’t open the share sheet.'));
        return;
      case 'speak':
        speech.toggle(item.id, item.content);
        return;
      case 'regenerate':
        setSheet('regenerate');
        return;
      case 'edit':
        setEditing(item);
        return;
      case 'branch':
        branchFrom(item);
        return;
      case 'remember':
        if (mid !== null && !instruct('remember', mid, instructionLabel('remember'))) busyNotice();
        return;
      case 'save_skill':
        setSkillFor(item);
        return;
      case 'trace':
        setTraceFor(item);
        return;
    }
  };

  // Approval cards: this phone's answers per card; Hermes's approval.responded is in state.
  const [approvalLocals, setApprovalLocals] = useState<Record<string, ApprovalLocal>>({});
  const answerApproval = useCallback(
    async (card: Card, choice: 'once' | 'deny') => {
      const runId = card.approval?.runId;
      const approvalId = card.approval?.approvalId;
      if (!client || !runId || !approvalId) return;
      const cur = approvalLocals[card.id];
      if (cur && (cur.phase === 'sending' || cur.phase === 'answered')) return;
      setApprovalLocals((m) => ({ ...m, [card.id]: { phase: 'sending', choice } }));
      let err: unknown = null;
      try {
        await postApproval(client, id, runId, approvalId, choice);
      } catch (e) {
        err = e;
        reportError(e);
      }
      setApprovalLocals((m) => ({ ...m, [card.id]: approvalOutcome(choice, err) }));
    },
    [client, id, approvalLocals, reportError],
  );
  const allCards = useMemo(() => state.items.flatMap((it) => it.cards ?? []), [state.items]);
  const approvals: ApprovalContext = useMemo(
    () => ({
      locals: approvalLocals,
      answers: state.approvalAnswers,
      answersById: state.approvalAnswersById,
      runId: state.runId,
      busy: state.busy,
      allCards,
      onAnswer: (card, choice) => void answerApproval(card, choice),
    }),
    [approvalLocals, state.approvalAnswers, state.approvalAnswersById, state.busy, state.runId, allCards, answerApproval],
  );

  // Card buttons: a closed set of data-only actions (no code from the card runs).
  const onCardAction = useCallback(
    (a: CardAction) => {
      switch (a.type) {
        case 'reply':
          if (a.confirm) {
            Alert.alert('Send this?', a.text, [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Send', onPress: () => send(a.text) },
            ]);
          } else send(a.text); // the button label shows what it sends
          return;
        case 'prefill':
          setDraft(a.text);
          return;
        case 'copy':
          void Clipboard.setStringAsync(a.text);
          return;
        case 'open_artifact':
          // `session` lets the artifact's reply/prefill buttons answer into this chat.
          router.push({ pathname: '/artifact/[id]', params: { id: a.artifact, session: id } });
          return;
      }
    },
    [send, id],
  );

  // Back from an artifact this chat opened: a reply the user confirmed there is sent
  // through the same path as a card reply; a prefill lands in the composer, unsent.
  useFocusEffect(
    useCallback(() => {
      const h = takeArtifactHandoff(id);
      if (!h) return;
      if (h.verb === 'reply') send(h.text);
      else setDraft(h.text);
    }, [id, send]),
  );

  // Inverted list keeps the newest message pinned to the bottom while streaming.
  const data = useMemo(() => state.items.slice().reverse(), [state.items]);
  /** A command in progress, or a /cancel waiting for the bridge to confirm. */
  const status = working ?? (state.stopping ? 'Cancelling…' : null);

  const submit = () => {
    if (!draft.trim()) return;
    const cmd = exactCommand(draft);
    if (cmd) {
      runCommand(cmd);
      return;
    }
    send(draft);
    setDraft('');
    setNotice(null);
  };

  return (
    <SafeAreaView edges={['bottom']} style={[styles.flex, { backgroundColor: theme.bg }]}>
      <Stack.Screen
        options={{
          title: title || 'Chat',
          headerRight: () => (
            <View style={styles.headerRight}>
              <ContextMeter context={context} onPress={() => setSheet('context')} />
              <Pressable
                onPress={() => {
                  speech.stop();
                  setVoiceOpen(true);
                }}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Voice mode"
                testID="voice-mode-open"
              >
                <VoiceModeIcon color={theme.text} />
              </Pressable>
              {temp.temporary && (
                <Pressable onPress={requestClose} hitSlop={10} accessibilityRole="button" accessibilityLabel="Close temporary chat" testID="temporary-close">
                  <Text style={[styles.closeText, { color: theme.danger }]}>Close</Text>
                </Pressable>
              )}
              {canFork && (
                <Pressable onPress={() => setSheet('menu')} hitSlop={12} accessibilityRole="button" accessibilityLabel="Chat menu">
                  <Text style={[styles.menuDots, { color: theme.text }]}>⋯</Text>
                </Pressable>
              )}
            </View>
          ),
        }}
      />
      <ConnectionBanner />
      {temp.temporary && <TemporaryBanner expiresAt={temp.expiresAt} />}
      <ToolScopeBadges toolsets={toolsets} onPress={() => setSheet('tools')} />
      {state.busy && <StreamKeepAwake />}
      <KeyboardAvoidingView behavior="padding" style={styles.flex} keyboardVerticalOffset={90}>
        <FlatList
          inverted
          data={data}
          extraData={rxExtra}
          keyExtractor={(it) => it.id}
          renderItem={({ item }) => (
            <MessageBubble
              item={item}
              onRetry={retry}
              onRetryStream={retryStream}
              baseUrl={client?.baseUrl ?? null}
              online={conn === 'ok' || conn === 'degraded'}
              onCardAction={onCardAction}
              onLongPress={
                (item.role === 'user' && item.status === 'sent') ||
                (item.role === 'assistant' && (item.status === 'done' || item.status === 'stopped'))
                  ? setActionsFor
                  : undefined
              }
              approvals={approvals}
              onReact={canReact ? onReact : undefined}
              reaction={reactionFor(item)}
              replyLine={replyLineFor[item.id] ?? null}
            />
          )}
          // STEER: the inverted list's header sits below the newest item, i.e. after the live reply.
          ListHeaderComponent={state.steers?.length ? <SteerChips steers={state.steers} /> : undefined}
          contentContainerStyle={styles.list}
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            <Text style={[styles.empty, { color: theme.textDim, transform: [{ scaleY: -1 }] }]}>Ask Hermes anything.</Text>
          }
        />
        {(status || notice) && (
          <View style={styles.noticeRow} accessibilityLiveRegion="polite">
            {status && <ActivityIndicator size="small" color={theme.textDim} />}
            <Text style={[styles.notice, { color: theme.textDim }]} numberOfLines={3}>
              {status ?? notice}
            </Text>
            {!status && (
              <Pressable onPress={() => setNotice(null)} hitSlop={10} accessibilityRole="button" accessibilityLabel="Dismiss">
                <Text style={{ color: theme.textDim }}>✕</Text>
              </Pressable>
            )}
          </View>
        )}
        {query !== null && <SlashPalette entries={entries} onPick={pick} />}
        <Composer
          sessionId={id}
          draft={draft}
          onChangeDraft={setDraft}
          busy={state.busy}
          onSubmit={submit}
          sendWith={sendWith}
          initialFiles={shared?.files}
          quote={canReply ? quoteBar.quote : null}
          onCancelQuote={quoteBar.cancel}
          onQuoteSent={quoteBar.sent}
        />
      </KeyboardAvoidingView>
      {client && (
        <>
          <ModelSheet visible={sheet === 'model'} onClose={() => setSheet(null)} client={client} sessionId={id} onError={reportError} />
          <SkillsSheet visible={sheet === 'skills'} onClose={() => setSheet(null)} client={client} onError={reportError} />
          <UsageSheet visible={sheet === 'usage'} onClose={() => setSheet(null)} client={client} sessionId={id} onError={reportError} />
        </>
      )}
      <PromptsSheet
        visible={sheet === 'prompts'}
        onClose={() => setSheet(null)}
        prompts={prompts}
        onAdd={addPrompt}
        onRemove={removePrompt}
        onUse={(p) => {
          setDraft(p.text);
          setSheet(null);
        }}
        initialText=""
      />
      <MenuSheet
        visible={sheet === 'menu'}
        title="This chat"
        onClose={() => setSheet(null)}
        items={canFork ? [{ label: 'Fork chat (copy it into a new chat)', onPress: forkChat }] : []}
      />
      <MessageActionSheet
        item={actionsFor}
        actions={sheetActions}
        speaking={actionsFor !== null && speech.speakingId === actionsFor.id}
        onPick={onMessageAction}
        onClose={() => setActionsFor(null)}
        onReact={canReact ? onReact : undefined}
        reaction={actionsFor ? reactionFor(actionsFor) : null}
      />
      <SelectTextSheet text={selectText} onClose={() => setSelectText(null)} />
      <RegenerateSheet
        visible={sheet === 'regenerate'}
        client={client}
        onClose={() => setSheet(null)}
        onError={reportError}
        onPick={(model) => {
          if (!regenerate(model)) busyNotice();
        }}
      />
      <EditSheet
        item={editing}
        onClose={() => setEditing(null)}
        onSend={(item, text) => {
          const mid = serverMessageId(item.id);
          if (mid === null || !editResend(item.id, mid, text)) busyNotice();
        }}
      />
      <SkillNameSheet
        item={skillFor}
        onClose={() => setSkillFor(null)}
        onSave={(item, name) => {
          const mid = serverMessageId(item.id);
          if (mid === null || !instruct('save-skill', mid, instructionLabel('save-skill', name || undefined), name || undefined)) busyNotice();
        }}
      />
      <TraceSheet target={traceFor} client={client} sessionId={id} onClose={() => setTraceFor(null)} onError={reportError} />
      <ContextSheet
        visible={sheet === 'context'}
        onClose={() => setSheet(null)}
        context={context}
        onCompress={commandStatus(health, 'compress').available ? () => runCommand('compress') : undefined}
      />
      <ToolScopeSheet visible={sheet === 'tools'} onClose={() => setSheet(null)} toolsets={toolsets} />
      {voiceOpen && (
        <VoiceMode
          items={state.items}
          busy={state.busy}
          send={send}
          approvals={approvals}
          online={conn === 'ok' || conn === 'degraded'}
          onClose={() => setVoiceOpen(false)}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  list: { paddingHorizontal: 16, paddingVertical: 12, flexGrow: 1 },
  empty: { textAlign: 'center', marginTop: 48, fontSize: 15 },
  closeText: { fontSize: 15, fontWeight: '600' },
  menuDots: { fontSize: 24, fontWeight: '700', paddingHorizontal: 4 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  noticeRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 6 },
  notice: { flex: 1, fontSize: 13, lineHeight: 18 },
});

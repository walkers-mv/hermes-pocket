import * as Clipboard from 'expo-clipboard';
import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, FlatList, KeyboardAvoidingView, Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Composer, TOOLS_CONFLICT_NOTICE, TOOLS_LOADING_NOTICE } from '@/components/Composer';
import { ModelSheet, PromptsSheet, SkillsSheet, UsageSheet } from '@/components/CommandSheets';
import { ConnectionBanner } from '@/components/ConnectionBanner';
import { ApprovalCard } from '@/components/ApprovalCard';
import { APPROVAL_ACTION_COPY, approvalActions, approvalFromCard } from '@/lib/approvals';
import { ApprovalDock, dockMaxHeight, useDockedApproval } from '@/components/chat/ApprovalDock';
import { HeaderChips } from '@/components/chat/HeaderChips';
import { ToolsSheet } from '@/components/chat/ToolsSheet';
import { ContextSheet } from '@/components/ContextMeter';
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
import { fonts, useTheme } from '@/components/theme';
import { useApp } from '@/lib/AppContext';
import { cache } from '@/lib/cache';
import { ApiError, type SendExtras } from '@/lib/api';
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
import { clearHandoffs, consumeHandoff, handoffKey, handoffSeen } from '@/lib/handoff';
import { fetchRuns, runDurations } from '@/lib/runs';
import { useSavedPrompts } from '@/lib/savedPrompts';
import { takeShare } from '@/lib/share';
import { forgetToolToggles, parseToolsetsParam, toolTogglesVisible, useToolToggles } from '@/lib/toolToggles';
import { NARROWED_NOT_QUEUED_NOTICE, useChat } from '@/lib/useChat';
import { temporaryFromParams, useTemporaryLeave } from '@/lib/temporary';
import { useKeyboardOffset } from '@/components/glass';

type SheetName = 'model' | 'skills' | 'usage' | 'prompts' | 'menu' | 'context' | 'tools' | 'regenerate' | null;

/** An older bridge without the W2 route: hide the feature quietly instead of reporting an error. */
const missingRoute = (e: unknown) => e instanceof ApiError && (e.status === 404 || e.status === 405 || e.status === 501);

/** Tests only (F6: the handoff ids live in lib/handoff.ts, never message text). */
export const __resetSentOnOpen = () => clearHandoffs();

const openChat = (id: string, title: string | null, how: 'push' | 'replace', draft?: string | null) => {
  const params = { id, title: title ?? '', ...(draft ? { draft } : {}) };
  if (how === 'replace') router.replace({ pathname: '/session/[id]', params });
  else router.push({ pathname: '/session/[id]', params });
};

export default function ChatScreen() {
  // Glass fix #2: the KAV's parent starts at the measured header bottom (ScreenCanvas).
  const keyboardOffset = useKeyboardOffset();
  const {
    id,
    title,
    draft: initialDraft,
    runId: hintRunId,
    after: hintAfter,
    temporary: tempParam,
    expiresAt: expiresParam,
    share: shareKey,
    send: sendParam,
    toolsets: toolsetsParam,
    handoff: handoffParam,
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
    /** C4: '1' = send `draft` once on open (the Chats tab's composer), instead of prefilling it. */
    send?: string;
    /** C4: comma-separated toolsets that are on (this chat's sticky narrowing). */
    toolsets?: string;
    /** C4/F6: the sender's opaque id for this send=1 handoff (dedupe key). */
    handoff?: string;
  }>();
  const theme = useTheme();
  const [shared] = useState(() => takeShare(shareKey));
  // C4: a draft to send on open is not prefilled; it goes out once the chat is ready.
  const [autoSend] = useState(() => {
    const text = sendParam === '1' && typeof initialDraft === 'string' ? initialDraft.trim() : '';
    // F6: keyed by the sender's opaque handoff id (or the session id), never by the text.
    const key = handoffKey(handoffParam, id);
    if (!text || handoffSeen(key)) return null;
    return { key, text, toolsets: parseToolsetsParam(toolsetsParam) };
  });
  const [draft, setDraft] = useState(() => shared?.text ?? (sendParam === '1' ? '' : initialDraft) ?? '');
  const { client, conn, health, reportError, outbox } = useApp();
  // W3 temporary chat: banner + confirm-and-delete on leaving.
  const temp = useMemo(() => temporaryFromParams(id, tempParam, expiresParam), [id, tempParam, expiresParam]);
  const { requestClose } = useTemporaryLeave({
    active: temp.temporary,
    client,
    sessionId: id,
    forget: () => {
      cache.forgetSession(id);
      forgetToolToggles(id);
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
  const { state, send, sendWith, stop, retry, retryStream, refresh, retryLast, regenerate, editResend, instruct, opened } = useChat(id, {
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
  // Glass fix #5: the chat column's height above the keyboard; the approval dock takes at most DOCK_SHARE of it.
  const [columnHeight, setColumnHeight] = useState(0);

  // W2-A1 header data: context meter (refreshed after each reply) and tool scope.
  const [context, setContext] = useState<ContextInfo | null>(null);
  const [toolsets, setToolsets] = useState<Toolset[] | null>(null);
  const online = conn === 'ok' || conn === 'degraded';
  /** Bumped when the model sheet closes, so the model chip shows the new model. */
  const [ctxNonce, setCtxNonce] = useState(0);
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
  }, [client, id, state.busy, reportError, ctxNonce, online]);
  const haveToolsets = toolsets !== null;
  useEffect(() => {
    // Again after a reconnect when the first try failed (opened offline).
    if (!client || haveToolsets || !online) return;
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
  }, [client, reportError, haveToolsets, online]);
  const { prompts, add: addPrompt, remove: removePrompt } = useSavedPrompts();

  // RD-A2 tools chip: this chat's sticky narrowing (D4), sent with every new turn.
  const togglable = toolTogglesVisible(health);
  const tools = useToolToggles(id, toolsets, togglable, autoSend?.toolsets ?? null);
  const narrowTo = tools.narrowTo;
  const toolStatus = tools.status;
  /**
   * F4: sends that don't come from the composer (card reply buttons, an artifact's reply,
   * reaction answers) keep this chat's tool scope too: unresolved → nothing goes out;
   * narrowed → the toolsets ride along (and such a send is never queued: if it can't go
   * now, the text lands in the composer with a notice).
   */
  const keepInComposer = useCallback((text: string) => setDraft((cur) => (cur.trim() ? `${text}\n${cur}` : text)), []);
  const pendingNotice = tools.conflict ? TOOLS_CONFLICT_NOTICE : TOOLS_LOADING_NOTICE;
  /** Returns whether the text was taken (sent, steered or queued); false = kept in the composer with a notice. */
  const sendScoped = useCallback(
    (text: string): boolean => {
      if (!text.trim()) return false;
      if (toolStatus === 'unresolved') {
        keepInComposer(text);
        setNotice(pendingNotice);
        return false;
      }
      if (!narrowTo) return send(text) !== 'refused';
      if (!sendWith(text, { toolsets: narrowTo })) {
        keepInComposer(text);
        setNotice(NARROWED_NOT_QUEUED_NOTICE);
        return false;
      }
      return true;
    },
    [toolStatus, pendingNotice, narrowTo, send, sendWith, keepInComposer],
  );
  /**
   * R2: voice mode's sender. Same scope rules as every other send (sendScoped). A refused
   * turn returns false: the dictated text goes to the composer with the notice, and voice
   * mode says so in place ("Not sent: kept in the chat's message box") and stays open.
   */
  const voiceSend = useCallback(
    (text: string): boolean => sendScoped(text),
    [sendScoped],
  );
  const sendWithScoped = useCallback(
    (text: string, extra: SendExtras): string | null =>
      toolStatus === 'unresolved' ? null : sendWith(text, narrowTo ? { ...extra, toolsets: narrowTo } : extra),
    [toolStatus, narrowTo, sendWith],
  );

  // RD-B6 (optional): whole-run durations for reloaded replies; quietly off on an older bridge.
  const [durations, setDurations] = useState<Record<string, number>>({});
  const runsSupported = useRef(true);
  const settledCount = state.busy ? null : state.items.length;
  const itemsRef = useRef(state.items);
  useEffect(() => {
    itemsRef.current = state.items;
  }, [state.items]);
  useEffect(() => {
    if (!client || settledCount === null || !runsSupported.current) return;
    if (!itemsRef.current.some((it) => it.role === 'assistant' && it.tools.length > 0 && it.tools[0].startedAt === null)) return;
    let live = true;
    fetchRuns(client, id).then(
      (runs) => {
        if (!live) return;
        if (runs === 'unsupported') runsSupported.current = false;
        else setDurations(runDurations(itemsRef.current, runs));
      },
      () => {}, // optional decoration: no error surface
    );
    return () => {
      live = false;
    };
  }, [client, id, settledCount]);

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
          // The composer's Stop and /cancel share one path: stop().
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
      onChip(item, kind, { sendWith: sendWithScoped, react: postReaction, addPendingAnswer, notice: setNotice }),
    [sendWithScoped, postReaction, addPendingAnswer],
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
  /**
   * The chat's own answer path (voice mode's card). F1/R4: it asks the same shared rule
   * every approval surface uses (approvalActions): `once` needs the complete, exact
   * command (a description, a fallback-text reconstruction or a cut command is not
   * enough); `deny` needs only a bound approval. A refusal is shown on the card, and
   * nothing is posted. The bridge refuses an incomplete `once` too (409 approval_incomplete).
   */
  const answerApproval = useCallback(
    async (card: Card, choice: 'once' | 'deny') => {
      const runId = card.approval?.runId;
      const approvalId = card.approval?.approvalId;
      if (!client || !runId || !approvalId) return;
      const cur = approvalLocals[card.id];
      if (cur && (cur.phase === 'sending' || cur.phase === 'answered')) return;
      const model = approvalFromCard(card, id, title || null);
      const acts = model ? approvalActions(model, { canAnswer: true, health }) : null;
      if (!acts || (choice === 'once' ? !acts.once : !acts.deny)) {
        const message = acts?.reason ?? APPROVAL_ACTION_COPY.incomplete;
        setApprovalLocals((m) => ({ ...m, [card.id]: { phase: 'error', message } }));
        return;
      }
      setApprovalLocals((m) => ({ ...m, [card.id]: { phase: 'sending', choice } }));
      let err: unknown = null;
      try {
        await postApproval(client, id, runId, approvalId, choice);
      } catch (e) {
        err = e;
        reportError(e);
      }
      const incomplete = err instanceof ApiError && err.serverCode === 'approval_incomplete';
      setApprovalLocals((m) => ({
        ...m,
        [card.id]: incomplete ? { phase: 'error', message: APPROVAL_ACTION_COPY.incomplete } : approvalOutcome(choice, err),
      }));
    },
    [client, id, title, health, approvalLocals, reportError],
  );
  const allCards = useMemo(() => state.items.flatMap((it) => it.cards ?? []), [state.items]);
  // Voice mode and the dock read this; the list gets `listApprovals` (adds the dock).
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
  // RD-A2 dock: the newest waiting approval sits above the composer, out of the list.
  const docked = useDockedApproval(state.items, approvals);
  const [alwaysIds, setAlwaysIds] = useState<Record<string, true>>({});
  const onDockAnswered = useCallback((card: Card, choice: 'once' | 'deny' | 'always') => {
    // The shared card already posted; record it so the card leaves the dock for a record line.
    setApprovalLocals((m) => ({ ...m, [card.id]: { phase: 'answered', choice: choice === 'deny' ? 'deny' : 'once' } }));
    if (choice === 'always') setAlwaysIds((m) => ({ ...m, [card.id]: true }));
  }, []);
  const listApprovals: ApprovalContext = useMemo(
    () => ({
      ...approvals,
      list: {
        sessionId: id,
        sessionTitle: title || null,
        dockedId: docked?.card.id ?? null,
        always: alwaysIds,
        onAnswered: onDockAnswered,
        renderWaiting: (card, model) => (
          <ApprovalCard model={model} variant="full" testID={`approval-inline-${card.id}`} onAnswered={(c) => onDockAnswered(card, c)} />
        ),
      },
    }),
    [approvals, id, title, docked, alwaysIds, onDockAnswered],
  );
  // FlatList cells repaint on `data` or this: reactions/replies, the dock (answered → record), B6 durations.
  const cellExtra = useMemo(() => ({ rxExtra, listApprovals, durations }), [rxExtra, listApprovals, durations]);

  // Card buttons: a closed set of data-only actions (no code from the card runs).
  const onCardAction = useCallback(
    (a: CardAction) => {
      switch (a.type) {
        case 'reply':
          if (a.confirm) {
            Alert.alert('Send this?', a.text, [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Send', onPress: () => sendScoped(a.text) },
            ]);
          } else sendScoped(a.text); // the button label shows what it sends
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
    [sendScoped, id],
  );

  // Back from an artifact this chat opened: a reply the user confirmed there is sent
  // through the same path as a card reply; a prefill lands in the composer, unsent.
  useFocusEffect(
    useCallback(() => {
      const h = takeArtifactHandoff(id);
      if (!h) return;
      if (h.verb === 'reply') sendScoped(h.text);
      else setDraft(h.text);
    }, [id, sendScoped]),
  );

  // Inverted list keeps the newest message pinned to the bottom while streaming.
  const data = useMemo(() => state.items.slice().reverse(), [state.items]);
  /** A command in progress, or a /cancel waiting for the bridge to confirm. */
  // One "Stopping…" while a Stop waits: the reply's own line (MessageBubble) and the Stop button's spinner.
  const status = working;

  const submit = () => {
    if (!draft.trim()) return;
    const cmd = exactCommand(draft);
    if (cmd) {
      runCommand(cmd);
      return;
    }
    // A narrowed chat's text is never queued (the outbox can't keep the narrowing).
    // F4: a stored tool restriction that isn't resolved yet: nothing may start a new turn.
    if (tools.status === 'unresolved' && !state.busy) {
      setNotice(pendingNotice);
      return;
    }
    // A restricted chat's text is never queued (the outbox can't keep the restriction).
    // F5: clear the composer only when the text was taken; a refusal keeps it and its notice.
    setNotice(null);
    const done = send(draft, narrowTo || tools.status === 'unresolved' ? { noQueue: true } : undefined);
    if (done !== 'refused') setDraft('');
  };

  // C4: send the Chats tab's draft once, when the open-time run check is done
  // (before that a send would be taken for a steer). Offline: the outbox has it.
  const autoSent = useRef(false);
  useEffect(() => {
    if (!autoSend || autoSent.current) return;
    if (!opened && conn === 'ok') return;
    autoSent.current = true;
    router.setParams({ send: undefined, draft: undefined, toolsets: undefined, handoff: undefined });
    if (!consumeHandoff(autoSend.key)) return; // another mount took it first
    if (autoSend.toolsets) {
      if (!sendWith(autoSend.text, { toolsets: autoSend.toolsets })) {
        // One-time fallback for a send the chat refused (offline): hand the text to the composer.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setDraft(autoSend.text);
        setNotice('Not sent yet: it’s in the composer. Send it when you’re back online.');
      }
    } else send(autoSend.text);
  }, [autoSend, opened, conn, send, sendWith]);

  // Glass: transparent over the stack screen's canvas (orbs).
  return (
    <SafeAreaView edges={['bottom']} style={styles.flex}>
      <Stack.Screen
        options={{
          title: title || 'Chat',
          headerRight: () => (
            <View style={styles.headerRight}>
              <Pressable
                onPress={() => {
                  speech.stop();
                  setVoiceOpen(true);
                }}
                accessibilityRole="button"
                accessibilityLabel="Voice mode"
                testID="voice-mode-open"
                style={styles.headerButton}
              >
                <VoiceModeIcon color={theme.text} />
              </Pressable>
              {temp.temporary && (
                <Pressable onPress={requestClose} accessibilityRole="button" accessibilityLabel="Close temporary chat" testID="temporary-close" style={styles.headerButton}>
                  <Text style={[styles.closeText, { color: theme.danger }]}>Close</Text>
                </Pressable>
              )}
              {canFork && (
                <Pressable onPress={() => setSheet('menu')} accessibilityRole="button" accessibilityLabel="Chat menu" testID="chat-menu" style={styles.headerButton}>
                  <Text style={[styles.menuDots, { color: theme.text }]}>⋯</Text>
                </Pressable>
              )}
            </View>
          ),
        }}
      />
      <HeaderChips
        model={context?.model ?? null}
        onModel={client && commandStatus(health, 'model').available ? () => setSheet('model') : undefined}
        toolsLabel={tools.chipLabel}
        toolsNarrowed={tools.status !== 'all'}
        onTools={() => setSheet('tools')}
        context={context}
        onContext={() => setSheet('context')}
      />
      <ConnectionBanner />
      {temp.temporary && <TemporaryBanner expiresAt={temp.expiresAt} />}
      {state.busy && <StreamKeepAwake />}
      <KeyboardAvoidingView behavior="padding" style={styles.flex} keyboardVerticalOffset={keyboardOffset}>
        {/* The space the KAV leaves above the keyboard (its padding excluded): list, notices, dock, composer. */}
        <View style={styles.flex} testID="chat-column" onLayout={(e) => setColumnHeight(e.nativeEvent.layout.height)}>
          <FlatList
            inverted
            data={data}
            extraData={cellExtra}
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
                approvals={listApprovals}
                onReact={canReact ? onReact : undefined}
                reaction={reactionFor(item)}
                replyLine={replyLineFor[item.id] ?? null}
                runDurationMs={durations[item.id] ?? null}
                onTrace={setTraceFor}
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
                  <Text style={[styles.noticeX, { color: theme.textDim }]}>✕</Text>
                </Pressable>
              )}
            </View>
          )}
          <ApprovalDock
            docked={docked}
            sessionId={id}
            sessionTitle={title || null}
            onAnswered={onDockAnswered}
            maxHeight={dockMaxHeight(columnHeight)}
          />
          {query !== null && <SlashPalette entries={entries} onPick={pick} />}
          <Composer
            sessionId={id}
            draft={draft}
            onChangeDraft={setDraft}
            busy={state.busy}
            onStop={stop}
            stopping={!!state.stopping}
            toolsets={narrowTo}
            toolsPending={tools.status === 'unresolved'}
            toolsPendingNotice={pendingNotice}
            onSubmit={submit}
            sendWith={sendWith}
            initialFiles={shared?.files}
            quote={canReply ? quoteBar.quote : null}
            onCancelQuote={quoteBar.cancel}
            onQuoteSent={quoteBar.sent}
          />
        </View>
      </KeyboardAvoidingView>
      {client && (
        <>
          <ModelSheet
            visible={sheet === 'model'}
            onClose={() => {
              setSheet(null);
              setCtxNonce((n) => n + 1);
            }}
            client={client}
            sessionId={id}
            onError={reportError}
          />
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
      <ToolsSheet
        visible={sheet === 'tools'}
        onClose={() => setSheet(null)}
        togglable={togglable}
        scope={toolsets}
        toolsets={tools.toolsets}
        toggles={tools.toggles}
        onFlip={tools.flip}
        pending={tools.status === 'unresolved'}
        conflict={tools.conflict}
        onReset={tools.reset}
      />
      {voiceOpen && (
        <VoiceMode
          items={state.items}
          busy={state.busy}
          send={voiceSend}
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
  empty: { textAlign: 'center', marginTop: 48, fontSize: 15, fontFamily: fonts.regular },
  closeText: { fontSize: 15, fontFamily: fonts.semibold },
  menuDots: { fontSize: 24, fontFamily: fonts.bold, paddingHorizontal: 4 },
  headerRight: { flexDirection: 'row', alignItems: 'center' },
  headerButton: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  noticeRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 6 },
  notice: { flex: 1, fontSize: 13, lineHeight: 18, fontFamily: fonts.regular },
  noticeX: { fontFamily: fonts.regular },
});

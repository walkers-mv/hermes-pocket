/**
 * The chat composer (W2-A2): text input, send, the + menu (Photo, Camera,
 * File), attachment chips with upload progress / retry / remove. The S4 tool
 * narrowing moved to the chat header's tools chip (RD-A2); this composer only
 * carries it: `toolsets` goes with every new turn it sends.
 *
 * Privacy: Photo uses the system photo picker (Android 13+ PickVisualMedia, no
 * storage permission); Camera asks for CAMERA only, when tapped; File uses the
 * system document picker (no permission). No location. Nothing here logs file
 * names, paths or message text.
 *
 * Wave 3c V2: the mic button (Android) dictates into the draft through src/voice
 * (on-device only). It never sends; RECORD_AUDIO is asked on the first tap only, after
 * an explanation (D14).
 *
 * RD-A2 (wireframe pin 5): while a run is live the input says "Steer the run, or /
 * for commands" and the main button is Stop (onStop: the screen's stop(), POST
 * /sessions/{id}/cancel, no confirm; "Stopping…" until the bridge confirms). With
 * text typed a Steer button appears next to Stop: the screen's submit steers the
 * turn. A steer never carries reply_to (RX-FWD: a quoted send is queued, never
 * steered, by useChat) and never the toolsets (the run already has them).
 */
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { Alert, ActivityIndicator, Image, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useApp } from '@/lib/AppContext';
import { ApiError, type SendExtras } from '@/lib/api';
import { exactCommand } from '@/lib/commands';
import { replyToOf, type Quote } from '@/lib/reactions';
import {
  attachReducer,
  checkFile,
  deleteUpload,
  MAX_ATTACHMENTS,
  mimeFor,
  PICKER_QUALITY,
  pickedImage,
  retryableUploadStatus,
  planSend,
  rememberSent,
  setThumbClient,
  uploadAttachment,
  uploadLimit,
  type Attachment,
  type PickedFile,
  type Uploader,
} from '@/lib/attachments';
import { runNoticeAction, usePushToTalk } from '@/voice/ptt';
import { BlurBar, GlowButton, RimEdge } from './glass';
import { MicIcon } from './MicIcon';
import { MenuSheet, type MenuItem } from './Sheet';
import { fonts, radii, sizes, typography, useTheme } from './theme';

type Props = {
  sessionId: string;
  draft: string;
  onChangeDraft: (text: string) => void;
  /** A turn is running: submitting steers it (the screen's onSubmit decides); the main button is Stop. */
  busy: boolean;
  /** RD-A2: stop the running turn (shown while busy). */
  onStop?: () => void;
  /** Stop was tapped and the bridge hasn't confirmed yet. */
  stopping?: boolean;
  /** RD-A2: this chat's sticky tool narrowing (toolsetsForSend); sent with every new turn, never with a steer. */
  toolsets?: string[];
  /** F4: this chat has a tool restriction that isn't resolved yet: no new turn may go out (it would run unrestricted). */
  toolsPending?: boolean;
  /** Why (R3: a conflict reads differently from loading). Default TOOLS_LOADING_NOTICE. */
  toolsPendingNotice?: string;
  /** The screen's normal submit (slash commands, outbox, steer): used when there are no attachments or narrowed tools (or while busy). */
  onSubmit: () => void;
  /** useChat().sendWith: returns the local id, or null if it can't send now. */
  sendWith: (text: string, extra: SendExtras) => string | null;
  /** Tests inject a fake transport. */
  uploader?: Uploader;
  /** W3b share target: files shared into this chat, added (and uploaded) once on mount. */
  initialFiles?: PickedFile[];
  /** RX: the message the next send replies to (the quote bar). */
  quote?: Quote | null;
  onCancelQuote?: () => void;
  /** RX: the quoted send was handed to the chat (local id); the screen clears the bar. */
  onQuoteSent?: (localId: string) => void;
};

/** RX: what the next message replies to; × drops the binding. */
export function QuoteBar({ quote, onCancel }: { quote: Quote; onCancel: () => void }) {
  const theme = useTheme();
  const who = quote.role === 'assistant' ? 'Hermes' : 'yourself';
  return (
    <View testID="quote-bar" style={[styles.quote, { borderLeftColor: theme.accent, backgroundColor: theme.surface, borderColor: theme.chipBorder }]}>
      <View style={styles.quoteBody}>
        <Text style={[styles.quoteRole, { color: theme.link }]}>Replying to {who}</Text>
        <Text numberOfLines={2} style={[styles.quoteText, { color: theme.textDim }]}>
          {quote.snippet || '(no text)'}
        </Text>
      </View>
      <Pressable
        testID="quote-cancel"
        onPress={onCancel}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel="Cancel reply"
        style={styles.quoteCancel}
      >
        <Text style={[styles.quoteX, { color: theme.textDim }]}>×</Text>
      </Pressable>
    </View>
  );
}

/** F4: shown (draft kept) while a stored tool restriction isn't resolved. */
export const TOOLS_LOADING_NOTICE = 'Tool settings are loading. Your message is kept: send it when they’re ready, or use all tools from the tools chip.';
/** R3: the stored tool choice leaves none of the box's current tools on. */
export const TOOLS_CONFLICT_NOTICE = 'The tools this chat was limited to aren’t on the box any more. Your message is kept: pick tools from the tools chip, or use all tools.';
export const NARROWED_REPLY_NOTICE = 'This chat uses fewer tools, so a reply can’t wait in the queue. It’s kept here: send it when Hermes is done.';

let keyCounter = 0;
const newKey = () => `att_${Date.now().toString(36)}_${(keyCounter++).toString(36)}`;

/** Lets the + menu's sheet finish closing before a system picker opens. */
const afterSheet = (fn: () => void) => setTimeout(fn, 300);

/** U1: the picker re-encodes at PICKER_QUALITY; pickedImage() takes the type from what it wrote. */
function fromImageAssets(assets: ImagePicker.ImagePickerAsset[], source: 'photo' | 'camera'): PickedFile[] {
  return assets.map((a, i) => pickedImage(a, source, `${source}-${Date.now().toString(36)}-${i}`, PICKER_QUALITY));
}

export function Composer({
  sessionId,
  draft,
  onChangeDraft,
  busy,
  onStop,
  stopping = false,
  toolsets: narrowing,
  toolsPending = false,
  toolsPendingNotice = TOOLS_LOADING_NOTICE,
  onSubmit,
  sendWith,
  uploader,
  initialFiles,
  quote = null,
  onCancelQuote,
  onQuoteSent,
}: Props) {
  const theme = useTheme();
  const { client, health, reportError } = useApp();
  // ANYFILE: the upload cap comes from /health; a ref so addFiles (and the effects keyed on it) stay stable.
  const healthRef = useRef(health);
  useEffect(() => {
    healthRef.current = health;
  }, [health]);
  const [list, dispatch] = useReducer(attachReducer, []);
  const listRef = useRef<Attachment[]>(list);
  useEffect(() => {
    listRef.current = list;
  }, [list]);
  const aborts = useRef(new Map<string, AbortController>());
  const [menu, setMenu] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const ptt = usePushToTalk(draft, onChangeDraft);
  const listening = ptt.phase === 'listening';

  // Bubble thumbnails fetch signed URLs with this client (see MessageAttachments).
  useEffect(() => {
    setThumbClient(client ?? null);
  }, [client]);

  // ---- uploads
  const upload = useCallback(
    (a: Pick<Attachment, 'key' | 'uri' | 'name' | 'mime'>) => {
      if (!client) {
        dispatch({ type: 'start', key: a.key });
        dispatch({ type: 'failed', key: a.key, error: 'Not connected' });
        return;
      }
      const ctrl = new AbortController();
      aborts.current.set(a.key, ctrl);
      dispatch({ type: 'start', key: a.key });
      uploadAttachment(client, sessionId, { uri: a.uri, name: a.name, mime: a.mime }, (p) => dispatch({ type: 'progress', key: a.key, progress: p }), ctrl.signal, uploader)
        .then((r) => {
          if (ctrl.signal.aborted) {
            // Removed while the last bytes went up: don't leave it on the box.
            deleteUpload(client, r.uploadId).catch(() => {});
            return;
          }
          dispatch({ type: 'ready', key: a.key, uploadId: r.uploadId, size: r.size });
        })
        .catch((e) => {
          if (ctrl.signal.aborted) return;
          reportError(e);
          const status = e instanceof ApiError ? e.status : null;
          dispatch({
            type: 'failed',
            key: a.key,
            error: e instanceof Error ? e.message : 'Upload failed',
            retryable: retryableUploadStatus(status),
          });
        })
        .finally(() => {
          if (aborts.current.get(a.key) === ctrl) aborts.current.delete(a.key);
        });
    },
    [client, sessionId, uploader, reportError],
  );

  const addFiles = useCallback(
    (files: PickedFile[]) => {
      const refused: string[] = [];
      let room = MAX_ATTACHMENTS - listRef.current.length;
      for (const f of files) {
        const why = checkFile(f, uploadLimit(healthRef.current));
        if (why) {
          refused.push(`${f.name}: ${why}`);
          continue;
        }
        if (room <= 0) {
          refused.push(`Up to ${MAX_ATTACHMENTS} attachments per message.`);
          break;
        }
        room--;
        const key = newKey();
        dispatch({ type: 'add', key, file: f });
        upload({ key, uri: f.uri, name: f.name, mime: mimeFor(f.name, f.mime) });
      }
      setNotice(refused.length ? refused.join('\n') : null);
    },
    [upload],
  );

  const remove = (a: Attachment) => {
    aborts.current.get(a.key)?.abort();
    aborts.current.delete(a.key);
    dispatch({ type: 'remove', key: a.key });
    if (a.uploadId && client) deleteUpload(client, a.uploadId).catch(() => {}); // best effort
  };

  // Abort in-flight uploads when the chat closes.
  useEffect(() => {
    const map = aborts.current;
    return () => {
      for (const c of map.values()) c.abort();
      map.clear();
    };
  }, []);

  // W3b share target: files shared into the app go through the same checks and upload path as picked ones.
  const sharedRef = useRef(initialFiles);
  useEffect(() => {
    const files = sharedRef.current;
    sharedRef.current = undefined;
    if (files?.length) addFiles(files);
  }, [addFiles]);

  // Android can destroy the activity while the camera is open: pick the result up on return.
  useEffect(() => {
    ImagePicker.getPendingResultAsync()
      .then((r) => {
        if (r && 'assets' in r && !r.canceled && r.assets?.length) addFiles(fromImageAssets(r.assets, 'camera'));
      })
      .catch(() => {});
  }, [addFiles]);

  // ---- pickers
  const room = MAX_ATTACHMENTS - list.length;
  const pickPhoto = async () => {
    try {
      // Library mode: the system photo picker; no media permission is requested.
      const r = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        selectionLimit: Math.max(1, room),
        quality: PICKER_QUALITY,
      });
      if (!r.canceled && r.assets?.length) addFiles(fromImageAssets(r.assets, 'photo'));
    } catch (e) {
      reportError(e);
      setNotice('Couldn’t open the photo picker.');
    }
  };

  const pickCamera = async () => {
    try {
      let perm = await ImagePicker.getCameraPermissionsAsync();
      if (!perm.granted && perm.canAskAgain) perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('Camera access is off', 'To take a photo for Hermes, allow camera access in Settings.', [
          { text: 'Not now', style: 'cancel' },
          ...(perm.canAskAgain ? [] : [{ text: 'Open Settings', onPress: () => void Linking.openSettings() }]),
        ]);
        return;
      }
      const r = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: PICKER_QUALITY });
      if (!r.canceled && r.assets?.length) addFiles(fromImageAssets(r.assets, 'camera'));
    } catch (e) {
      reportError(e);
      setNotice('Couldn’t open the camera.');
    }
  };

  const pickFile = async () => {
    try {
      const r = await DocumentPicker.getDocumentAsync({
        type: ['*/*'], // ANYFILE: every file; the bridge sniffs and stores any type
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (r.canceled || !r.assets?.length) return;
      addFiles(r.assets.map((a) => ({ uri: a.uri, name: a.name, mime: a.mimeType ?? null, size: typeof a.size === 'number' ? a.size : null, source: 'file' as const })));
    } catch (e) {
      reportError(e);
      setNotice('Couldn’t open the file picker.');
    }
  };

  const hasMenu = room > 0;
  const menuItems: MenuItem[] = [
    { label: 'Photo', onPress: () => afterSheet(() => void pickPhoto()) },
    { label: 'Camera', onPress: () => afterSheet(() => void pickCamera()) },
    { label: 'File', onPress: () => afterSheet(() => void pickFile()) },
  ];

  // ---- send
  // A steer joins the running turn, which already has its tools: the narrowing goes with new turns only.
  const plan = planSend(list, draft, busy ? undefined : narrowing);
  const canSend = plan.kind !== 'blocked';
  const hasInput = draft.trim().length > 0 || list.length > 0;

  const submit = () => {
    ptt.cancel(); // a send ends dictation; no late partial lands in the cleared box
    if (plan.kind === 'blocked') {
      if (plan.reason) setNotice(plan.reason);
      return;
    }
    const isCommand = !!exactCommand(draft);
    // F4: a stored restriction that can't be honoured yet: keep everything, send nothing.
    if (!isCommand && !busy && toolsPending) {
      setNotice(toolsPendingNotice);
      return;
    }
    // A reply while busy is queued (RX-FWD), and the outbox can't keep a tool restriction.
    if (!isCommand && busy && quote && (toolsPending || !!narrowing?.length)) {
      setNotice(NARROWED_REPLY_NOTICE);
      return;
    }
    // A slash command is the screen's business; attachments (and a quote) stay for the next message.
    if (isCommand || (plan.kind === 'plain' && !quote)) {
      if (!draft.trim()) return;
      onSubmit();
      return;
    }
    // RX: a reply always carries reply_to, so it takes sendWith. RX-FWD: while busy or behind
    // queued sends, sendWith queues it in the outbox WITH its reply_to (a reply is never steered).
    const text = plan.kind === 'plain' ? draft.trim() : plan.text;
    const extra: SendExtras = plan.kind === 'plain' ? {} : { ...plan.extra };
    if (quote) extra.replyTo = replyToOf(quote);
    if (!text && !extra.attachments?.length) return;
    const localId = sendWith(text, extra);
    if (!localId) {
      setNotice(
        extra.attachments?.length
          ? 'Can’t send attachments while offline or while Hermes is replying. They’re kept here.'
          : quote
            ? 'Can’t send a reply while offline or while Hermes is replying. It’s kept here.'
            : // Only the chat's tool narrowing made this an extras send.
              'Can’t send while offline: this chat uses fewer tools, and a queued message can’t keep that. It’s kept here.',
      );
      return;
    }
    if (quote) onQuoteSent?.(localId);
    rememberSent(localId, list);
    dispatch({ type: 'clear' });
    onChangeDraft(''); // RD-A2: the tool narrowing stays (sticky per chat)
    setNotice(null);
  };

  return (
    // Glass: the composer dock is a fixed part, so it gets real blur under the `dock` fill.
    <BlurBar fade="above" style={[styles.wrap, { borderTopColor: theme.border }]}>
      {notice && (
        <Pressable onPress={() => setNotice(null)} accessibilityRole="button" accessibilityHint="Dismiss" style={styles.noticeRow}>
          <Text style={[styles.notice, { color: theme.danger }]} numberOfLines={4} accessibilityLiveRegion="polite">
            {notice}
          </Text>
        </Pressable>
      )}
      {ptt.notice && (
        <View style={styles.noticeRow}>
          <Text style={[styles.notice, { color: theme.danger }]} numberOfLines={3} accessibilityLiveRegion="polite" testID="voice-notice">
            {ptt.notice.text}
          </Text>
          <View style={styles.voiceActions}>
            {ptt.notice.action && (
              <Pressable
                onPress={() => {
                  const n = ptt.notice;
                  ptt.dismissNotice();
                  if (n) runNoticeAction(n);
                }}
                hitSlop={8}
                accessibilityRole="button"
              >
                <Text style={[styles.toolsText, { color: theme.link }]}>{ptt.notice.action.label}</Text>
              </Pressable>
            )}
            <Pressable onPress={ptt.dismissNotice} hitSlop={8} accessibilityRole="button" accessibilityLabel="Dismiss voice message">
              <Text style={[styles.toolsText, { color: theme.textDim }]}>Dismiss</Text>
            </Pressable>
          </View>
        </View>
      )}
      {quote && <QuoteBar quote={quote} onCancel={() => onCancelQuote?.()} />}
      {list.length > 0 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips} keyboardShouldPersistTaps="handled">
          {list.map((a) => (
            <Chip key={a.key} a={a} onRemove={() => remove(a)} onRetry={() => upload({ ...a, mime: mimeFor(a.name, a.mime) })} />
          ))}
        </ScrollView>
      )}
      {/* Glass dock (board G1): the secondary controls ride a chip row above the input, so the
          input row is just the 52px pill and its action and the idle placeholder stays one line. */}
      {(hasMenu || Platform.OS === 'android' && (!(busy && hasInput) || listening)) && (
        <View style={styles.tools}>
          {hasMenu && (
            <Pressable
              onPress={() => setMenu(true)}
              accessibilityRole="button"
              accessibilityLabel="Add attachment"
              hitSlop={3}
              style={({ pressed }) => [styles.tool, { backgroundColor: theme.surface, borderColor: theme.chipBorder, opacity: pressed ? 0.7 : 1 }]}
            >
              <Text style={[styles.plus, { color: theme.text }]}>+</Text>
            </Pressable>
          )}
          {/* Busy with text the mic steps aside unless it's listening (same rule as before the glass dock). */}
          {Platform.OS === 'android' && (!(busy && hasInput) || listening) && (
            <Pressable
              onPress={ptt.toggle}
              testID="composer-mic"
              accessibilityRole="button"
              accessibilityLabel={listening ? 'Stop dictation' : 'Dictate'}
              hitSlop={3}
              accessibilityState={{ busy: ptt.phase === 'starting', selected: listening }}
              style={({ pressed }) => [
                styles.tool,
                listening ? { backgroundColor: theme.danger, borderColor: theme.danger } : { backgroundColor: theme.surface, borderColor: theme.chipBorder },
                { opacity: pressed || ptt.phase === 'starting' ? 0.7 : 1 },
              ]}
            >
              {listening ? <View style={[styles.stopSquare, { backgroundColor: theme.onDanger }]} /> : <MicIcon color={theme.text} />}
            </Pressable>
          )}
        </View>
      )}
      <View style={styles.row}>
        {/* The screen's ONE glowing edge (glass PLAN.md): around the message input. */}
        <RimEdge radius={radii.composer} style={styles.inputRim} testID="composer-rim">
          <TextInput
            value={draft}
            onChangeText={onChangeDraft}
            placeholder={listening ? 'Listening…' : busy ? 'Steer the run, or / for commands' : 'Message Hermes, or / for commands'}
            placeholderTextColor={theme.textDim}
            multiline
            editable={!listening}
            style={[styles.input, { color: theme.text }]}
            accessibilityLabel="Message"
          />
        </RimEdge>
        {(!busy || hasInput) &&
          (busy ? (
            // Steer: a secondary, outlined button (the accent fill + glow is Send's alone).
            <Pressable
              onPress={submit}
              disabled={!canSend || stopping}
              testID="composer-send"
              accessibilityRole="button"
              accessibilityLabel="Steer (sends into the running turn)"
              accessibilityState={{ disabled: !canSend || stopping }}
              style={({ pressed }) => [
                styles.button,
                { backgroundColor: theme.surface, borderWidth: 1.5, borderColor: theme.link },
                { opacity: !canSend || stopping ? 0.35 : pressed ? 0.7 : 1 },
              ]}
            >
              <Text style={[styles.sendArrow, { color: theme.link }]}>↑</Text>
            </Pressable>
          ) : (
            <GlowButton
              onPress={submit}
              disabled={!canSend}
              size={sizes.composer}
              testID="composer-send"
              accessibilityRole="button"
              accessibilityLabel="Send"
              accessibilityState={{ disabled: !canSend }}
            >
              <Text style={[styles.sendArrow, { color: theme.accentText }]}>↑</Text>
            </GlowButton>
          ))}
        {busy && onStop && (
          <Pressable
            onPress={() => {
              if (!stopping) onStop();
            }}
            disabled={stopping}
            testID="composer-stop"
            accessibilityRole="button"
            accessibilityLabel={stopping ? 'Stopping…' : 'Stop run'}
            accessibilityState={{ disabled: stopping, busy: stopping }}
            // Glass: a frosted card-tone button with a high-contrast square (not a solid disc).
            style={({ pressed }) => [styles.button, { backgroundColor: theme.card, borderColor: theme.cardEdge, boxShadow: theme.cardShadow, opacity: pressed ? 0.7 : 1 }]}
          >
            {stopping ? <ActivityIndicator size="small" color={theme.text} /> : <View style={[styles.stopSquare, { backgroundColor: theme.text }]} />}
          </Pressable>
        )}
      </View>
      <MenuSheet visible={menu} title="Add" onClose={() => setMenu(false)} items={menuItems} />
    </BlurBar>
  );
}

function Chip({ a, onRemove, onRetry }: { a: Attachment; onRemove: () => void; onRetry: () => void }) {
  const theme = useTheme();
  const failed = a.status === 'failed';
  const label =
    a.status === 'uploading'
      ? `Uploading ${a.name}, ${Math.round((a.progress ?? 0) * 100)} percent`
      : failed
        ? `${a.name}, upload failed${a.error ? `: ${a.error}` : ''}`
        : a.name;
  return (
    <View
      style={[styles.chip, { backgroundColor: theme.surface, borderColor: failed ? theme.danger : theme.border }]}
      accessibilityLabel={label}
    >
      {a.kind === 'image' ? (
        <Image source={{ uri: a.uri }} style={styles.thumb} accessibilityIgnoresInvertColors />
      ) : (
        <View style={[styles.thumb, styles.fileThumb, { backgroundColor: theme.surfaceAlt }]}>
          <Text style={{ color: theme.textDim, fontSize: 11, fontFamily: fonts.bold }}>{a.mime === 'application/pdf' ? 'PDF' : 'TXT'}</Text>
        </View>
      )}
      <View style={styles.chipBody}>
        <Text style={{ color: theme.text, fontSize: 13, fontFamily: fonts.medium }} numberOfLines={1}>
          {a.name}
        </Text>
        {a.status === 'uploading' && (
          <View style={[styles.bar, { backgroundColor: theme.surfaceAlt }]}>
            <View style={[styles.barFill, { backgroundColor: theme.accent, width: `${Math.round((a.progress ?? 0) * 100)}%` }]} />
          </View>
        )}
        {failed && a.retryable && (
          <Pressable onPress={onRetry} hitSlop={8} accessibilityRole="button" accessibilityLabel={`Retry uploading ${a.name}`} testID="chip-retry">
            <Text style={{ color: theme.danger, fontSize: 12, fontFamily: fonts.regular }} numberOfLines={2}>
              {a.error ? `${a.error} · Tap to retry` : 'Failed · Tap to retry'}
            </Text>
          </Pressable>
        )}
        {failed && !a.retryable && (
          <Text style={{ color: theme.danger, fontSize: 12, fontFamily: fonts.regular }} numberOfLines={2} testID="chip-error">
            {a.error ?? 'Upload failed'}
          </Text>
        )}
      </View>
      <Pressable onPress={onRemove} hitSlop={10} accessibilityRole="button" accessibilityLabel={`Remove ${a.name}`} style={styles.remove}>
        <Text style={{ color: theme.textDim, fontSize: 14, fontFamily: fonts.regular }}>✕</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  // Glass dock (boards G1 composer): 10/14 padding, 52-tall pill input and round buttons.
  wrap: { borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, paddingTop: 10, paddingBottom: 10, gap: 8 },
  row: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  quote: { flexDirection: 'row', alignItems: 'center', borderLeftWidth: 3, borderWidth: 1, borderRadius: 14, paddingLeft: 12, gap: 6 },
  quoteBody: { flex: 1, paddingVertical: 8 },
  quoteRole: { fontSize: 12, fontFamily: fonts.semibold },
  quoteText: { fontSize: 13, lineHeight: 18, fontFamily: fonts.regular },
  quoteCancel: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  quoteX: { fontSize: 22, fontFamily: fonts.regular },
  inputRim: { flex: 1 },
  // typography.body (15): the idle placeholder ("Message Hermes, or / for commands", 264dp in
  // Inter 15) stays one line beside Send on a ~390dp phone: 390 - 24 dock - 60 Send - 3 rim - 32 = 271.
  input: { minHeight: sizes.composer - 3, maxHeight: 140, paddingHorizontal: 16, paddingTop: 15, paddingBottom: 15, ...typography.body, lineHeight: 19, backgroundColor: 'transparent' },
  tools: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  tool: { width: sizes.chip, height: sizes.chip, borderRadius: sizes.chip / 2, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  button: { width: sizes.composer, height: sizes.composer, borderRadius: sizes.composer / 2, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  plus: { fontSize: 24, fontFamily: fonts.regular, marginTop: -2 },
  sendArrow: { fontSize: 20, fontFamily: fonts.bold, marginTop: -2 },
  stopSquare: { width: 14, height: 14, borderRadius: 2 },
  chips: { gap: 8, paddingVertical: 2 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderRadius: 14, padding: 6, width: 200 },
  thumb: { width: 40, height: 40, borderRadius: 9 },
  fileThumb: { alignItems: 'center', justifyContent: 'center' },
  chipBody: { flex: 1, gap: 4 },
  bar: { height: 3, borderRadius: 2, overflow: 'hidden' },
  barFill: { height: 3 },
  remove: { paddingHorizontal: 4 },
  noticeRow: { paddingHorizontal: 4 },
  notice: { fontSize: 13, lineHeight: 18, fontFamily: fonts.regular },
  voiceActions: { flexDirection: 'row', gap: 16, paddingTop: 2 },
  toolsText: { fontSize: 13, fontFamily: fonts.semibold },
});

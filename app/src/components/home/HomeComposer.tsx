/**
 * RD chats: the composer docked at the bottom of the Chats tab (A1 pin 5).
 *   - "Ask Hermes…"; the main button is the mic while empty (on-device dictation via
 *     voice/ptt → voice/stt, read-only use) and Send once there is text.
 *   - Send (contract C4): `client.createSession()`, then `onSent(session, text)`; the
 *     screen pushes /session/[id] with {draft, send:'1'} and the chat sends it once.
 *   - Chips: "Temp chat" first, so saved prompts never push it off-screen (it is the
 *     tab's only way into a temporary chat; any typed text goes along as an unsent
 *     draft), then saved prompts (tap = send it, long-press = put it in the box to
 *     edit), then "+" (save the current text as a prompt).
 * Not connected: typing and dictation still work; send, prompt chips and Temp chat are
 * disabled, with a line saying why (none while the first health check runs).
 * Never logs the text.
 * Glass (G1): a blurred dock; the input carries the screen's one RimEdge; mic/send glow.
 */
import { useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { BlurBar, GlowButton, RimEdge } from '@/components/glass';
import { MicIcon } from '@/components/MicIcon';
import { Sheet } from '@/components/Sheet';
import { font, radii, sizes, typography, useTheme } from '@/components/theme';
import type { BridgeClient } from '@/lib/api';
import type { ConnState } from '@/lib/connectivity';
import { asChatSession, type ChatSession } from '@/lib/chatlist';
import { MAX_PROMPT_CHARS, useSavedPrompts } from '@/lib/savedPrompts';
import { createErrorText, createTemporaryChat, TEMP_COPY } from '@/lib/temporary';
import { runNoticeAction, usePushToTalk } from '@/voice/ptt';

export const HOME_COMPOSER_COPY = {
  placeholder: 'Ask Hermes…',
  offline: 'Offline: you can type now and send when you’re back online.',
  unreachable: 'Can’t reach the box: you can type now and send once it’s back.',
  notReady: 'The box isn’t ready for chats right now (see the banner above).',
  tempChip: 'Temp chat',
  saveTitle: 'Save as a prompt',
  saveHint: 'Saved prompts are kept on this phone and show up as chips here and in /prompts.',
  sendFailed: 'Couldn’t start a chat',
};

type Props = {
  client: Pick<BridgeClient, 'createSession' | 'request'> | null;
  /** Only 'ok' sends; 'checking' (cold start) shows no notice. */
  conn: ConnState;
  /** A chat was created for `text`: open it with {draft: text, send: '1'}. */
  onSent: (s: ChatSession, text: string) => void;
  /** A temporary chat was created: open it (with `draft` prefilled, not sent). */
  onTemporary: (s: ChatSession, draft: string) => void;
  reportError: (e: unknown) => void;
};

/** The line under the chips when sending is off, or null. */
export function connNotice(conn: ConnState): string | null {
  switch (conn) {
    case 'ok':
    case 'checking':
      return null;
    case 'offline':
      return HOME_COMPOSER_COPY.offline;
    case 'unreachable':
      return HOME_COMPOSER_COPY.unreachable;
    default:
      return HOME_COMPOSER_COPY.notReady;
  }
}

/** Chips are 38dp tall; this makes each tap target 50dp (the row pads 6dp above and below). */
const CHIP_SLOP = { top: 6, bottom: 6, left: 0, right: 0 };

export function HomeComposer({ client, conn, onSent, onTemporary, reportError }: Props) {
  const online = conn === 'ok';
  const notice = connNotice(conn);
  const theme = useTheme();
  const [text, setText] = useState('');
  /** 'send' = the box, `prompt:<id>` = that chip, 'temp' = Temp chat. */
  const [busy, setBusy] = useState<null | 'send' | 'temp' | `prompt:${string}`>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const { prompts, add } = useSavedPrompts();
  const ptt = usePushToTalk(text, setText);
  const listening = ptt.phase === 'listening';
  // A synchronous latch: two taps in one frame must not create two chats.
  const inflight = useRef(false);
  const canSend = online && !!client && busy === null;
  const hasText = text.trim().length > 0;

  const send = async (raw: string, from: 'box' | { promptId: string }) => {
    const fromBox = from === 'box';
    const body = raw.trim();
    if (!body || !client || !online || inflight.current) return;
    inflight.current = true;
    ptt.cancel(); // no late partial lands after the box is cleared
    setBusy(fromBox ? 'send' : `prompt:${from.promptId}`);
    try {
      const s = asChatSession(await client.createSession());
      if (fromBox) setText('');
      onSent(s, body);
    } catch (e) {
      reportError(e);
      Alert.alert(HOME_COMPOSER_COPY.sendFailed, e instanceof Error ? e.message : 'Try again when connected.');
    } finally {
      inflight.current = false;
      setBusy(null);
    }
  };

  const temporary = async () => {
    if (!client || !online || inflight.current) return;
    inflight.current = true;
    ptt.cancel();
    setBusy('temp');
    try {
      const s = await createTemporaryChat(client);
      const draft = text.trim();
      setText('');
      onTemporary(s, draft);
    } catch (e) {
      reportError(e);
      Alert.alert('Couldn’t start a temporary chat', createErrorText(e));
    } finally {
      inflight.current = false;
      setBusy(null);
    }
  };

  const chipStyle = (disabled: boolean) => ({ pressed }: { pressed: boolean }) => [
    styles.chip,
    { backgroundColor: theme.surface, borderColor: theme.chipBorder, opacity: disabled ? 0.4 : pressed ? 0.7 : 1 },
  ];

  return (
    <BlurBar fade="above" style={[styles.dock, { borderTopColor: theme.border }]} testID="home-composer">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        style={styles.chipsScroll}
        contentContainerStyle={styles.chips}
        testID="home-chips"
      >
        <Pressable
          onPress={() => void temporary()}
          disabled={!canSend}
          accessibilityRole="button"
          accessibilityLabel={TEMP_COPY.option}
          accessibilityHint={TEMP_COPY.optionDetail}
          accessibilityState={{ disabled: !canSend, busy: busy === 'temp' }}
          hitSlop={CHIP_SLOP}
          testID="new-temporary-chat"
          style={chipStyle(!canSend)}
        >
          {busy === 'temp' ? (
            <ActivityIndicator size="small" color={theme.textDim} />
          ) : (
            <Text style={[styles.chipText, { color: theme.text }]}>{HOME_COMPOSER_COPY.tempChip}</Text>
          )}
        </Pressable>
        {prompts.map((p) => (
          <Pressable
            key={p.id}
            onPress={() => void send(p.text, { promptId: p.id })}
            onLongPress={() => setText(p.text)}
            disabled={!canSend}
            accessibilityRole="button"
            accessibilityLabel={`Send saved prompt: ${p.title}`}
            accessibilityHint="Long-press to edit it first"
            accessibilityState={{ disabled: !canSend, busy: busy === `prompt:${p.id}` }}
            hitSlop={CHIP_SLOP}
            testID={`prompt-chip-${p.id}`}
            style={chipStyle(!canSend)}
          >
            {busy === `prompt:${p.id}` ? (
              <ActivityIndicator size="small" color={theme.textDim} testID={`prompt-chip-${p.id}-busy`} />
            ) : (
              <Text style={[styles.chipText, { color: theme.text }]} numberOfLines={1}>
                {p.title}
              </Text>
            )}
          </Pressable>
        ))}
        <Pressable
          onPress={() => setSaving(text.trim())}
          accessibilityRole="button"
          accessibilityLabel="Save a prompt"
          hitSlop={CHIP_SLOP}
          testID="prompt-chip-add"
          style={(state) => [chipStyle(false)(state), styles.addChip]}
        >
          <Text style={[styles.chipText, { color: theme.text }]}>+</Text>
        </Pressable>
      </ScrollView>
      {ptt.notice && (
        <View style={styles.notice} testID="home-voice-notice" accessibilityLiveRegion="polite">
          <Text style={[styles.noticeText, { color: theme.textDim }]}>{ptt.notice.text}</Text>
          {ptt.notice.action && (
            <Pressable
              onPress={() => {
                const n = ptt.notice;
                ptt.dismissNotice();
                if (n) runNoticeAction(n);
              }}
              accessibilityRole="button"
              style={styles.noticeBtn}
            >
              <Text style={[styles.noticeText, { color: theme.link }]}>{ptt.notice.action.label}</Text>
            </Pressable>
          )}
          <Pressable onPress={ptt.dismissNotice} accessibilityRole="button" accessibilityLabel="Dismiss voice message" style={styles.noticeBtn}>
            <Text style={[styles.noticeText, { color: theme.textDim }]}>✕</Text>
          </Pressable>
        </View>
      )}
      {notice && (
        <Text style={[styles.noticeText, { color: theme.textDim }]} testID="home-composer-offline" accessibilityLiveRegion="polite">
          {notice}
        </Text>
      )}
      <View style={styles.row}>
        <RimEdge radius={radii.composer} style={styles.rim} contentStyle={styles.rimContent}>
          <TextInput
            value={text}
            onChangeText={setText}
            placeholder={HOME_COMPOSER_COPY.placeholder}
            placeholderTextColor={theme.textDim}
            multiline
            accessibilityLabel="Ask Hermes"
            testID="home-input"
            style={[styles.input, { color: theme.text }]}
          />
        </RimEdge>
        {hasText && !listening ? (
          <GlowButton
            size={sizes.composer}
            onPress={() => void send(text, 'box')}
            disabled={!canSend}
            accessibilityRole="button"
            accessibilityLabel="Send"
            accessibilityState={{ disabled: !canSend, busy: busy === 'send' }}
            testID="home-send"
            contentStyle={!canSend ? styles.dim : null}
          >
            {busy === 'send' ? <ActivityIndicator color={theme.accentText} /> : <Text style={[styles.sendGlyph, { color: theme.accentText }]}>↑</Text>}
          </GlowButton>
        ) : (
          <GlowButton
            size={sizes.composer}
            onPress={ptt.toggle}
            disabled={busy !== null}
            glow={!listening}
            accessibilityRole="button"
            accessibilityLabel={listening ? 'Stop dictation' : 'Dictate'}
            accessibilityState={{ busy: ptt.phase === 'starting', selected: listening, disabled: busy !== null }}
            testID="home-mic"
            contentStyle={[
              listening && { backgroundColor: theme.danger },
              busy !== null ? styles.dim : ptt.phase === 'starting' ? styles.starting : null,
            ]}
          >
            {listening ? <View style={[styles.stopSquare, { backgroundColor: theme.onDanger }]} /> : <MicIcon color={theme.accentText} size={22} />}
          </GlowButton>
        )}
      </View>
      <SavePromptSheet
        key={saving ?? 'closed'}
        initial={saving}
        onClose={() => setSaving(null)}
        onSave={(t) => {
          add(t);
          setSaving(null);
        }}
      />
    </BlurBar>
  );
}

function SavePromptSheet({ initial, onClose, onSave }: { initial: string | null; onClose: () => void; onSave: (text: string) => void }) {
  const theme = useTheme();
  const [value, setValue] = useState(initial ?? '');
  const ok = value.trim().length > 0;
  return (
    <Sheet visible={initial !== null} title={HOME_COMPOSER_COPY.saveTitle} onClose={onClose}>
      <View style={styles.sheetBody}>
        <Text style={[styles.noticeText, { color: theme.textDim }]}>{HOME_COMPOSER_COPY.saveHint}</Text>
        <TextInput
          value={value}
          onChangeText={setValue}
          multiline
          maxLength={MAX_PROMPT_CHARS}
          placeholder="Prompt text"
          placeholderTextColor={theme.textDim}
          accessibilityLabel="Prompt text"
          testID="save-prompt-input"
          style={[styles.sheetInput, { color: theme.text, borderColor: theme.border, backgroundColor: theme.surface }]}
        />
        <Pressable
          onPress={() => ok && onSave(value)}
          disabled={!ok}
          accessibilityRole="button"
          accessibilityLabel="Save prompt"
          accessibilityState={{ disabled: !ok }}
          testID="save-prompt"
          style={({ pressed }) => [styles.saveBtn, { backgroundColor: theme.accent, opacity: !ok ? 0.4 : pressed ? 0.8 : 1 }]}
        >
          <Text style={[styles.saveText, { color: theme.accentText }]}>Save</Text>
        </Pressable>
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  // Bottom/right room for the mic's Android halo (BlurBar clips its children).
  dock: { paddingHorizontal: 14, paddingTop: 4, paddingBottom: 12, borderTopWidth: 1, gap: 6 },
  chipsScroll: { flexGrow: 0, flexShrink: 0 },
  // 6dp above and below: the chips' hitSlop reaches past 44dp without overlapping the input.
  chips: { gap: 8, alignItems: 'center', paddingVertical: 6 },
  chip: {
    borderWidth: 1,
    borderRadius: radii.chip,
    paddingHorizontal: 16,
    height: sizes.chip,
    minWidth: 44,
    justifyContent: 'center',
    alignItems: 'center',
    maxWidth: 200,
  },
  addChip: { width: sizes.composer, paddingHorizontal: 0 },
  chipText: { ...typography.chip, lineHeight: 20 },
  notice: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  noticeBtn: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  noticeText: { ...typography.meta, flexShrink: 1 },
  row: { flexDirection: 'row', alignItems: 'flex-end', gap: 10 },
  rim: { flex: 1 },
  rimContent: { justifyContent: 'center' },
  input: { minHeight: sizes.composer - 3, maxHeight: 140, paddingHorizontal: 20, paddingTop: 14, paddingBottom: 14, fontSize: 16, ...font('400') },
  dim: { opacity: 0.4 },
  starting: { opacity: 0.7 },
  sendGlyph: { fontSize: 22, ...font('700') },
  stopSquare: { width: 14, height: 14, borderRadius: 2 },
  // Sheet already pads 16dp horizontally.
  sheetBody: { gap: 12 },
  sheetInput: { borderWidth: 1, borderRadius: radii.input, padding: 12, fontSize: 15, ...font('400'), minHeight: 80, textAlignVertical: 'top' },
  saveBtn: { height: 44, borderRadius: radii.iconButton, alignItems: 'center', justifyContent: 'center' },
  saveText: { fontSize: 15, ...font('600') },
});

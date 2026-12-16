/**
 * RD chats: the composer docked at the bottom of the Chats tab (A1 pin 5).
 *   - "Ask Hermes…"; the main button is the mic while empty (on-device dictation via
 *     voice/ptt → voice/stt, read-only use) and Send once there is text.
 *   - Send (contract C4): `client.createSession()`, then `onSent(session, text)`; the
 *     screen pushes /session/[id] with {draft, send:'1'} and the chat sends it once.
 *   - Chips: saved prompts (tap = send it, long-press = put it in the box to edit),
 *     "Temp chat" (createTemporaryChat; any typed text goes along as a draft, unsent),
 *     "+" (save the current text as a prompt).
 * Offline: typing and dictation still work; send, prompt chips and Temp chat are disabled.
 * Never logs the text.
 */
import { useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { MicIcon } from '@/components/MicIcon';
import { Sheet } from '@/components/Sheet';
import { useTheme } from '@/components/theme';
import type { BridgeClient } from '@/lib/api';
import { asChatSession, type ChatSession } from '@/lib/chatlist';
import { MAX_PROMPT_CHARS, useSavedPrompts } from '@/lib/savedPrompts';
import { createErrorText, createTemporaryChat, TEMP_COPY } from '@/lib/temporary';
import { runNoticeAction, usePushToTalk } from '@/voice/ptt';

export const HOME_COMPOSER_COPY = {
  placeholder: 'Ask Hermes…',
  offline: 'Offline: you can type now and send when you’re back online.',
  tempChip: 'Temp chat',
  saveTitle: 'Save as a prompt',
  saveHint: 'Saved prompts are kept on this phone and show up as chips here and in /prompts.',
  sendFailed: 'Couldn’t start a chat',
};

type Props = {
  client: Pick<BridgeClient, 'createSession' | 'request'> | null;
  online: boolean;
  /** A chat was created for `text`: open it with {draft: text, send: '1'}. */
  onSent: (s: ChatSession, text: string) => void;
  /** A temporary chat was created: open it (with `draft` prefilled, not sent). */
  onTemporary: (s: ChatSession, draft: string) => void;
  reportError: (e: unknown) => void;
};

export function HomeComposer({ client, online, onSent, onTemporary, reportError }: Props) {
  const theme = useTheme();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<null | 'send' | 'temp'>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const { prompts, add } = useSavedPrompts();
  const ptt = usePushToTalk(text, setText);
  const listening = ptt.phase === 'listening';
  // A synchronous latch: two taps in one frame must not create two chats.
  const inflight = useRef(false);
  const canSend = online && !!client && busy === null;
  const hasText = text.trim().length > 0;

  const send = async (raw: string, fromBox: boolean) => {
    const body = raw.trim();
    if (!body || !client || !online || inflight.current) return;
    inflight.current = true;
    ptt.cancel(); // no late partial lands after the box is cleared
    setBusy('send');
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
    { borderColor: theme.chipBorder, opacity: disabled ? 0.4 : pressed ? 0.7 : 1 },
  ];

  return (
    <View style={[styles.dock, { borderTopColor: theme.border, backgroundColor: theme.bg }]} testID="home-composer">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        style={styles.chipsScroll}
        contentContainerStyle={styles.chips}
        testID="home-chips"
      >
        {prompts.map((p) => (
          <Pressable
            key={p.id}
            onPress={() => void send(p.text, false)}
            onLongPress={() => setText(p.text)}
            disabled={!canSend}
            accessibilityRole="button"
            accessibilityLabel={`Send saved prompt: ${p.title}`}
            accessibilityHint="Long-press to edit it first"
            accessibilityState={{ disabled: !canSend }}
            testID={`prompt-chip-${p.id}`}
            style={chipStyle(!canSend)}
          >
            <Text style={[styles.chipText, { color: theme.text }]} numberOfLines={1}>
              {p.title}
            </Text>
          </Pressable>
        ))}
        <Pressable
          onPress={() => void temporary()}
          disabled={!canSend}
          accessibilityRole="button"
          accessibilityLabel={TEMP_COPY.option}
          accessibilityHint={TEMP_COPY.optionDetail}
          accessibilityState={{ disabled: !canSend, busy: busy === 'temp' }}
          testID="new-temporary-chat"
          style={chipStyle(!canSend)}
        >
          {busy === 'temp' ? (
            <ActivityIndicator size="small" color={theme.textDim} />
          ) : (
            <Text style={[styles.chipText, { color: theme.text }]}>{HOME_COMPOSER_COPY.tempChip}</Text>
          )}
        </Pressable>
        <Pressable
          onPress={() => setSaving(text.trim())}
          accessibilityRole="button"
          accessibilityLabel="Save a prompt"
          testID="prompt-chip-add"
          style={chipStyle(false)}
        >
          <Text style={[styles.chipText, { color: theme.text }]}>+</Text>
        </Pressable>
      </ScrollView>
      {ptt.notice && (
        <View style={styles.notice} testID="home-voice-notice">
          <Text style={[styles.noticeText, { color: theme.textDim }]}>{ptt.notice.text}</Text>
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
              <Text style={[styles.noticeText, { color: theme.accent }]}>{ptt.notice.action.label}</Text>
            </Pressable>
          )}
          <Pressable onPress={ptt.dismissNotice} hitSlop={8} accessibilityRole="button" accessibilityLabel="Dismiss voice message">
            <Text style={[styles.noticeText, { color: theme.textDim }]}>✕</Text>
          </Pressable>
        </View>
      )}
      {!online && (
        <Text style={[styles.noticeText, { color: theme.textDim }]} testID="home-composer-offline">
          {HOME_COMPOSER_COPY.offline}
        </Text>
      )}
      <View style={styles.row}>
        <TextInput
          value={text}
          onChangeText={setText}
          placeholder={HOME_COMPOSER_COPY.placeholder}
          placeholderTextColor={theme.textDim}
          multiline
          accessibilityLabel="Ask Hermes"
          testID="home-input"
          style={[styles.input, { backgroundColor: theme.surface, color: theme.text }]}
        />
        {hasText && !listening ? (
          <Pressable
            onPress={() => void send(text, true)}
            disabled={!canSend}
            accessibilityRole="button"
            accessibilityLabel="Send"
            accessibilityState={{ disabled: !canSend, busy: busy === 'send' }}
            testID="home-send"
            style={({ pressed }) => [styles.main, { backgroundColor: theme.accent, opacity: !canSend ? 0.4 : pressed ? 0.8 : 1 }]}
          >
            {busy === 'send' ? <ActivityIndicator color={theme.accentText} /> : <Text style={[styles.sendGlyph, { color: theme.accentText }]}>↑</Text>}
          </Pressable>
        ) : (
          <Pressable
            onPress={ptt.toggle}
            accessibilityRole="button"
            accessibilityLabel={listening ? 'Stop dictation' : 'Dictate'}
            accessibilityState={{ busy: ptt.phase === 'starting', selected: listening }}
            testID="home-mic"
            style={({ pressed }) => [
              styles.main,
              { backgroundColor: listening ? theme.danger : theme.accent, opacity: pressed || ptt.phase === 'starting' ? 0.7 : 1 },
            ]}
          >
            {listening ? <View style={[styles.stopSquare, { backgroundColor: theme.accentText }]} /> : <MicIcon color={theme.accentText} />}
          </Pressable>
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
    </View>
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
          autoFocus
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
  dock: { paddingHorizontal: 12, paddingTop: 10, paddingBottom: 8, borderTopWidth: StyleSheet.hairlineWidth, gap: 8 },
  chipsScroll: { flexGrow: 0, flexShrink: 0 },
  chips: { gap: 6, alignItems: 'center' },
  chip: { borderWidth: 1, borderRadius: 16, paddingHorizontal: 12, height: 32, minWidth: 44, justifyContent: 'center', alignItems: 'center', maxWidth: 200 },
  chipText: { fontSize: 12, lineHeight: 16 },
  notice: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  noticeText: { fontSize: 13, flexShrink: 1 },
  row: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  input: { flex: 1, minHeight: 48, maxHeight: 140, borderRadius: 24, paddingHorizontal: 16, paddingTop: 13, paddingBottom: 13, fontSize: 15 },
  main: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
  sendGlyph: { fontSize: 22, fontWeight: '700' },
  stopSquare: { width: 14, height: 14, borderRadius: 2 },
  sheetBody: { paddingHorizontal: 16, gap: 12 },
  sheetInput: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, padding: 10, fontSize: 15, minHeight: 80, textAlignVertical: 'top' },
  saveBtn: { height: 44, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  saveText: { fontSize: 15, fontWeight: '600' },
});

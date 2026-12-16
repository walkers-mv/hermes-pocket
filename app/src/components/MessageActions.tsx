/**
 * W2-A1 message actions: the long-press sheet and the small sheets behind it
 * (Select text, Regenerate's model picker, Edit & resend, Save as skill, Trace),
 * plus Read aloud via expo-speech. Availability rules live in lib/chatSurface.ts.
 */
import * as Speech from 'expo-speech';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { BridgeClient } from '@/lib/api';
import type { ChatItem } from '@/lib/chat';
import {
  ACTION_LABELS,
  cleanSkillName,
  fetchTrace,
  speakableText,
  speechChunks,
  type MessageActionKey,
  type TraceEntry,
} from '@/lib/chatSurface';
import { commandErrorText } from '@/lib/commands';
import type { ModelChoice, ReactionKind } from '@/lib/protocol';
import { chipsFor } from '@/lib/reactions';
import { ReactionRow } from './Reactions';
import { MenuSheet, Sheet, type MenuItem } from './Sheet';
import { fonts, useTheme } from './theme';

/**
 * The long-press sheet. `onPick` receives the action; the sheet closes itself first.
 * RX-CHIPS: with `onReact` (the bridge advertises reactions) and a settled reply, the
 * reaction chips sit in a row under the title; a chip also closes the sheet first.
 */
export function MessageActionSheet({
  item,
  actions,
  speaking,
  onPick,
  onClose,
  reaction = null,
  onReact,
}: {
  item: ChatItem | null;
  actions: MessageActionKey[];
  speaking: boolean;
  onPick: (key: MessageActionKey, item: ChatItem) => void;
  onClose: () => void;
  reaction?: ReactionKind | null;
  onReact?: (item: ChatItem, kind: ReactionKind) => void;
}) {
  const items: MenuItem[] = item
    ? actions.map((key) => ({
        label: key === 'speak' && speaking ? 'Stop reading' : ACTION_LABELS[key],
        onPress: () => onPick(key, item),
      }))
    : [];
  const header = item && onReact && chipsFor(item) ? <ReactionRow item={item} reaction={reaction} onReact={onReact} onClose={onClose} /> : undefined;
  return (
    <MenuSheet
      visible={item !== null}
      title={item?.role === 'user' ? 'Your message' : 'Hermes’s message'}
      onClose={onClose}
      items={items}
      header={header}
    />
  );
}

/** Selectable copy of the message (bubbles can't be both long-pressable and selectable on Android). */
export function SelectTextSheet({ text, onClose }: { text: string | null; onClose: () => void }) {
  const theme = useTheme();
  return (
    <Sheet visible={text !== null} title="Select text" onClose={onClose}>
      <ScrollView style={styles.scroll}>
        <Text selectable testID="select-text" style={[styles.body, { color: theme.text }]}>
          {text}
        </Text>
      </ScrollView>
    </Sheet>
  );
}

/** Regenerate: pick a model (or keep the chat's), then the last reply is replaced. */
export function RegenerateSheet({
  visible,
  client,
  onPick,
  onClose,
  onError,
}: {
  visible: boolean;
  client: Pick<BridgeClient, 'models'> | null;
  onPick: (model: string | null) => void;
  onClose: () => void;
  onError?: (e: unknown) => void;
}) {
  return (
    <Sheet visible={visible} title="Regenerate with" onClose={onClose}>
      {visible && client && <RegenerateBody client={client} onPick={onPick} onClose={onClose} onError={onError} />}
    </Sheet>
  );
}

function RegenerateBody({
  client,
  onPick,
  onClose,
  onError,
}: {
  client: Pick<BridgeClient, 'models'>;
  onPick: (model: string | null) => void;
  onClose: () => void;
  onError?: (e: unknown) => void;
}) {
  const theme = useTheme();
  const [models, setModels] = useState<ModelChoice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    client.models().then(
      (l) => !cancelled && setModels(l.selectable?.available === false ? [] : l.models),
      (e) => {
        onError?.(e);
        if (!cancelled) {
          setError(commandErrorText(e));
          setModels([]);
        }
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load on open only
  }, []);
  const choose = (m: string | null) => {
    onClose();
    onPick(m);
  };
  return (
    <ScrollView style={styles.scroll}>
      <Row label="Same model" detail="Replace the last reply" onPress={() => choose(null)} testID="regen-same" />
      {models === null ? (
        <ActivityIndicator style={styles.pad} color={theme.textDim} />
      ) : (
        models.map((m) => (
          <Row key={m.id} label={m.id} detail={m.isDefault ? 'default' : null} onPress={() => choose(m.id)} testID={`regen-${m.id}`} />
        ))
      )}
      {error && <Text style={[styles.pad, { color: theme.textDim }]}>Other models aren’t available: {error}</Text>}
    </ScrollView>
  );
}

function Row({ label, detail, onPress, testID }: { label: string; detail?: string | null; onPress: () => void; testID?: string }) {
  const theme = useTheme();
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => [styles.row, { borderTopColor: theme.border, opacity: pressed ? 0.6 : 1 }]}
    >
      <Text style={[styles.rowText, { color: theme.text }]}>{label}</Text>
      {detail ? <Text style={[styles.rowDetail, { color: theme.textDim }]}>{detail}</Text> : null}
    </Pressable>
  );
}

/** Edit & resend: everything after this message is rewound off the chat. */
export function EditSheet({
  item,
  onSend,
  onClose,
}: {
  item: ChatItem | null;
  onSend: (item: ChatItem, text: string) => void;
  onClose: () => void;
}) {
  return (
    <Sheet visible={item !== null} title="Edit & resend" onClose={onClose}>
      {item && <EditBody key={item.id} item={item} onSend={onSend} onClose={onClose} />}
    </Sheet>
  );
}

function EditBody({ item, onSend, onClose }: { item: ChatItem; onSend: (item: ChatItem, text: string) => void; onClose: () => void }) {
  const theme = useTheme();
  const [text, setText] = useState(item.content);
  const ok = text.trim().length > 0 && text.trim() !== item.content.trim();
  return (
    <View>
      <Text style={[styles.note, { color: theme.textDim }]}>
        Sends this instead. The original message and everything after it are removed from this chat.
      </Text>
      <TextInput
        testID="edit-input"
        value={text}
        onChangeText={setText}
        multiline
        autoFocus
        accessibilityLabel="Edited message"
        style={[styles.input, { backgroundColor: theme.surface, color: theme.text }]}
      />
      <Pressable
        testID="edit-send"
        disabled={!ok}
        onPress={() => {
          onClose();
          onSend(item, text);
        }}
        accessibilityRole="button"
        style={({ pressed }) => [styles.primary, { backgroundColor: theme.accent, opacity: !ok ? 0.4 : pressed ? 0.7 : 1 }]}
      >
        <Text style={[styles.primaryText, { color: theme.accentText }]}>Resend</Text>
      </Pressable>
    </View>
  );
}

/** Save as skill: an optional name; Hermes picks one when it's empty. */
export function SkillNameSheet({
  item,
  onSave,
  onClose,
}: {
  item: ChatItem | null;
  onSave: (item: ChatItem, name: string) => void;
  onClose: () => void;
}) {
  return (
    <Sheet visible={item !== null} title="Save as skill" onClose={onClose}>
      {item && <SkillBody item={item} onSave={onSave} onClose={onClose} />}
    </Sheet>
  );
}

function SkillBody({ item, onSave, onClose }: { item: ChatItem; onSave: (item: ChatItem, name: string) => void; onClose: () => void }) {
  const theme = useTheme();
  const [name, setName] = useState('');
  const clean = cleanSkillName(name);
  return (
    <View>
      <Text style={[styles.note, { color: theme.textDim }]}>
        Hermes is asked, in this chat, to save it as a skill with its own tools. Name it, or leave it blank for Hermes to choose.
      </Text>
      <TextInput
        testID="skill-name"
        value={name}
        onChangeText={setName}
        placeholder="Skill name (optional)"
        placeholderTextColor={theme.textDim}
        autoCapitalize="none"
        accessibilityLabel="Skill name"
        style={[styles.input, styles.single, { backgroundColor: theme.surface, color: theme.text }]}
      />
      {clean === null && <Text style={[styles.note, { color: theme.danger }]}>Letters, numbers, spaces, - and _ only (64 max).</Text>}
      <Pressable
        testID="skill-save"
        disabled={clean === null}
        onPress={() => {
          if (clean === null) return;
          onClose();
          onSave(item, clean);
        }}
        accessibilityRole="button"
        style={({ pressed }) => [styles.primary, { backgroundColor: theme.accent, opacity: clean === null ? 0.4 : pressed ? 0.7 : 1 }]}
      >
        <Text style={[styles.primaryText, { color: theme.accentText }]}>Ask Hermes to save it</Text>
      </Pressable>
    </View>
  );
}

/** Trace: the tool calls and reasoning behind one reply, read-only, fetched when opened (never cached). */
export function TraceSheet({
  target,
  client,
  sessionId,
  onClose,
  onError,
}: {
  target: ChatItem | null;
  client: Pick<BridgeClient, 'request'> | null;
  sessionId: string;
  onClose: () => void;
  onError?: (e: unknown) => void;
}) {
  return (
    <Sheet visible={target !== null} title="Trace" onClose={onClose}>
      {target && client && <TraceBody key={target.id} id={target.id} client={client} sessionId={sessionId} onError={onError} />}
    </Sheet>
  );
}

function TraceBody({
  id,
  client,
  sessionId,
  onError,
}: {
  id: string;
  client: Pick<BridgeClient, 'request'>;
  sessionId: string;
  onError?: (e: unknown) => void;
}) {
  const theme = useTheme();
  const [entries, setEntries] = useState<TraceEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchTrace(client, sessionId, id).then(
      (e) => !cancelled && setEntries(e),
      (e) => {
        onError?.(e);
        if (!cancelled) setError(commandErrorText(e));
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load on open only
  }, []);
  if (error) return <Text style={[styles.pad, { color: theme.danger }]}>{error}</Text>;
  if (!entries) return <ActivityIndicator style={styles.pad} color={theme.textDim} />;
  const calls = entries.filter((e) => e.kind === 'call').length;
  return (
    <ScrollView style={styles.traceScroll} testID="trace">
      <Text style={[styles.note, { color: theme.textDim }]}>
        {calls === 0 ? 'No tool calls' : `${calls} tool call${calls === 1 ? '' : 's'}`} · from this chat’s history on your box
      </Text>
      {entries.length === 0 && <Text style={[styles.pad, { color: theme.textDim }]}>Nothing recorded for this reply.</Text>}
      {entries.map((e, i) => (
        <View key={i} style={[styles.entry, { borderTopColor: theme.border }]}>
          <Text style={[styles.entryHead, { color: e.kind === 'reasoning' ? theme.warnText : theme.textDim }]}>
            {e.kind === 'reasoning'
              ? 'Reasoning'
              : e.kind === 'call'
                ? `Call · ${e.name}`
                : e.kind === 'result'
                  ? `Result${e.name ? ` · ${e.name}` : ''}${e.truncated ? ' (cut)' : ''}`
                  : 'Reply'}
          </Text>
          <Text selectable style={[e.kind === 'call' || e.kind === 'result' ? styles.mono : styles.body, { color: theme.text }]}>
            {e.kind === 'call' ? e.args || '(no arguments)' : e.text || '(empty)'}
          </Text>
        </View>
      ))}
    </ScrollView>
  );
}

/**
 * Read aloud with expo-speech (SDK 58: speak / stop / maxSpeechInputLength).
 * Speaks one message at a time, split under the platform's input cap; a second
 * tap on the same message stops it. Stops when the screen unmounts.
 */
export function useSpeech() {
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const token = useRef(0);
  const stop = useCallback(() => {
    token.current++;
    setSpeakingId(null);
    void Speech.stop();
  }, []);
  useEffect(() => () => void Speech.stop(), []);
  const speak = useCallback(
    (id: string, markdown: string) => {
      const mine = ++token.current;
      void Speech.stop();
      const max = Speech.maxSpeechInputLength;
      const chunks = speechChunks(speakableText(markdown), typeof max === 'number' ? max - 1 : 3999);
      if (chunks.length === 0) return;
      setSpeakingId(id);
      const finished = () => {
        if (token.current === mine) setSpeakingId(null);
      };
      chunks.forEach((chunk, i) =>
        Speech.speak(chunk, { onDone: i === chunks.length - 1 ? finished : undefined, onStopped: finished, onError: finished }),
      );
    },
    [],
  );
  const toggle = useCallback((id: string, markdown: string) => (speakingId === id ? stop() : speak(id, markdown)), [speakingId, speak, stop]);
  return { speakingId, toggle, stop };
}

const styles = StyleSheet.create({
  scroll: { maxHeight: 460 },
  traceScroll: { maxHeight: 560 },
  pad: { paddingVertical: 12 },
  body: { fontSize: 15, lineHeight: 22, fontFamily: fonts.regular },
  mono: { fontFamily: 'monospace', fontSize: 12, lineHeight: 17 },
  note: { fontSize: 13, lineHeight: 18, marginBottom: 8, fontFamily: fonts.regular },
  row: { paddingVertical: 13, borderTopWidth: StyleSheet.hairlineWidth, flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowText: { fontSize: 16, flex: 1, fontFamily: fonts.regular },
  rowDetail: { fontSize: 12, fontFamily: fonts.regular },
  input: { minHeight: 80, maxHeight: 220, borderRadius: 12, padding: 12, fontSize: 16, textAlignVertical: 'top', fontFamily: fonts.regular },
  single: { minHeight: 44 },
  primary: { marginTop: 12, borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
  primaryText: { fontSize: 16, fontFamily: fonts.semibold },
  entry: { paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth, gap: 4 },
  entryHead: { fontSize: 12, fontFamily: fonts.bold },
});

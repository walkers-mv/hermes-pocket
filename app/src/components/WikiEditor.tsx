/**
 * W1-A6: the markdown editor + autosave, and the save path shared with the
 * view-mode checkbox (W1-A7).
 *
 * useWikiDoc: local text over the last page the box confirmed. Typing marks it
 * dirty; 1.5 s idle → one PUT with the confirmed etag; the new etag is kept.
 * Leaving the screen flushes a pending save. A failed save keeps the text and
 * says "Not saved, retry". A 409 opens "Changed on the box": Load theirs
 * (discard local) / Keep mine (re-PUT with the fresh etag) / Copy mine
 * (clipboard). Nothing is ever overwritten silently.
 * Never logs: titles and bodies are content.
 */
import * as Clipboard from 'expo-clipboard';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { BridgeClient } from '@/lib/api';
import { getPage, isReadOnly, isStale, isUnavailable, savePage, type Stale, type WikiPage } from '@/lib/wiki';
import { apply, type FormatKind, type Sel } from '@/lib/wikiFormat';
import { toggleTaskLine } from '@/lib/wikiTasks';
import { Sheet } from './Sheet';
import { font, useTheme } from './theme';

export const AUTOSAVE_MS = 1500;

export type SaveStatus = 'saved' | 'dirty' | 'saving' | 'failed' | 'conflict';

export type WikiDoc = {
  base: WikiPage | null;
  text: string;
  status: SaveStatus;
  /** Why the last save failed (shown next to "retry"). */
  failure: string | null;
  conflict: Stale | null;
  /** The conflict sheet is showing (Done hides it; the conflict stays until resolved). */
  conflictOpen: boolean;
  setConflictOpen: (open: boolean) => void;
  copied: boolean;
  /** Take a fresh copy from the box (ignored while there are local edits). */
  adopt: (p: WikiPage) => void;
  edit: (text: string) => void;
  flush: () => void;
  retry: () => void;
  toggleLine: (line: number) => void;
  loadTheirs: () => void;
  keepMine: () => void;
  copyMine: () => void;
};

type Client = Pick<BridgeClient, 'request'>;

export function useWikiDoc(client: Client | null, initial: WikiPage | null, onSaved: (p: WikiPage) => void): WikiDoc {
  const [base, setBase] = useState<WikiPage | null>(initial);
  const [text, setText] = useState(initial?.body ?? '');
  const [status, setStatus] = useState<SaveStatus>('saved');
  const [failure, setFailure] = useState<string | null>(null);
  const [conflict, setConflict] = useState<Stale | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const baseRef = useRef(initial);
  const textRef = useRef(initial?.body ?? '');
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const blockedRef = useRef(false); // a conflict is open: no autosave until it's resolved
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clientRef = useRef(client);
  const onSavedRef = useRef(onSaved);
  useEffect(() => {
    clientRef.current = client;
    onSavedRef.current = onSaved;
  }, [client, onSaved]);

  const clearTimer = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const saveRef = useRef<(etag?: string) => Promise<void>>(async () => {});
  const schedule = () => {
    clearTimer();
    timer.current = setTimeout(() => void saveRef.current(), AUTOSAVE_MS);
  };

  const save = useCallback(async (etagOverride?: string) => {
    const c = clientRef.current;
    const b = baseRef.current;
    if (!c || !b || savingRef.current) return;
    clearTimer();
    const body = textRef.current;
    savingRef.current = true;
    setStatus('saving');
    try {
      const r = await savePage(c, b.id, body, etagOverride ?? b.etag);
      if ('page' in r) {
        baseRef.current = r.page;
        setBase(r.page);
        onSavedRef.current(r.page);
        setFailure(null);
        if (textRef.current === body) {
          dirtyRef.current = false;
          setStatus('saved');
        } else {
          setStatus('dirty');
          timer.current = setTimeout(() => void saveRef.current(), AUTOSAVE_MS);
        }
      } else if (isStale(r)) {
        blockedRef.current = true;
        setConflict(r);
        setConflictOpen(true);
        setStatus('conflict');
      } else {
        setFailure(isReadOnly(r) ? 'this folder is read-only' : isUnavailable(r) ? 'the wiki is off on the box' : null);
        setStatus('failed');
      }
    } catch (e) {
      setFailure(e instanceof Error && e.message ? e.message : null);
      setStatus('failed');
    } finally {
      savingRef.current = false;
    }
  }, []);
  useEffect(() => {
    saveRef.current = save;
  }, [save]);

  const flush = useCallback(() => {
    clearTimer();
    if (dirtyRef.current && !blockedRef.current) void save();
  }, [save]);

  // Leaving the screen flushes a pending save (the request outlives the screen).
  useEffect(() => () => flush(), [flush]);

  const setLocal = (t: string) => {
    textRef.current = t;
    setText(t);
    dirtyRef.current = true;
  };

  return {
    base,
    text,
    status,
    failure,
    conflict,
    conflictOpen,
    setConflictOpen,
    copied,
    adopt: (p) => {
      if (dirtyRef.current || savingRef.current) return;
      baseRef.current = p;
      textRef.current = p.body;
      setBase(p);
      setText(p.body);
    },
    edit: (t) => {
      if (t === textRef.current) return;
      setLocal(t);
      if (blockedRef.current) return;
      setStatus('dirty');
      schedule();
    },
    flush,
    retry: () => void save(),
    toggleLine: (line) => {
      const next = toggleTaskLine(textRef.current, line);
      if (next === null || blockedRef.current) return;
      setLocal(next);
      void save();
    },
    loadTheirs: () => {
      const cur = conflict?.current;
      const finish = (p: WikiPage) => {
        blockedRef.current = false;
        dirtyRef.current = false;
        baseRef.current = p;
        textRef.current = p.body;
        setBase(p);
        setText(p.body);
        setConflict(null);
        setConflictOpen(false);
        setCopied(false);
        setStatus('saved');
        onSavedRef.current(p);
      };
      if (cur) return finish(cur);
      const c = clientRef.current;
      const b = baseRef.current;
      if (!c || !b) return;
      void getPage(c, b.id)
        .then((p) => {
          if (!isUnavailable(p)) finish(p);
        })
        .catch(() => {});
    },
    keepMine: () => {
      const etag = conflict?.etag ?? conflict?.current?.etag;
      blockedRef.current = false;
      setConflict(null);
      setConflictOpen(false);
      setCopied(false);
      if (etag) {
        void save(etag);
        return;
      }
      // The box copy couldn't be read with the 409: fetch its etag, then re-PUT.
      const c = clientRef.current;
      const b = baseRef.current;
      if (!c || !b) return;
      void getPage(c, b.id)
        .then((p) => (isUnavailable(p) ? setStatus('failed') : save(p.etag)))
        .catch(() => setStatus('failed'));
    },
    copyMine: () => {
      void Clipboard.setStringAsync(textRef.current).then(() => setCopied(true));
    },
  };
}

const TOOLS: { kind: FormatKind; label: string; glyph: string }[] = [
  { kind: 'bold', label: 'Bold', glyph: 'B' },
  { kind: 'italic', label: 'Italic', glyph: 'I' },
  { kind: 'h1', label: 'Heading 1', glyph: 'H1' },
  { kind: 'h2', label: 'Heading 2', glyph: 'H2' },
  { kind: 'h3', label: 'Heading 3', glyph: 'H3' },
  { kind: 'bullet', label: 'Bulleted list', glyph: '•' },
  { kind: 'numbered', label: 'Numbered list', glyph: '1.' },
  { kind: 'checklist', label: 'Checklist', glyph: '☐' },
  { kind: 'remind', label: 'Remind me', glyph: '⏰' },
  { kind: 'link', label: 'Link', glyph: '🔗' },
  { kind: 'code', label: 'Code', glyph: '</>' },
];

export function statusText(doc: Pick<WikiDoc, 'status' | 'failure'>): string {
  switch (doc.status) {
    case 'saved':
      return 'Saved';
    case 'dirty':
      return 'Editing…';
    case 'saving':
      return 'Saving…';
    case 'conflict':
      return 'Changed on the box, tap to choose';
    case 'failed':
      return doc.failure ? `Not saved (${doc.failure}), retry` : 'Not saved, retry';
  }
}

/** What tapping the save status does: retry a failed save, or reopen the conflict sheet. */
export function statusAction(doc: Pick<WikiDoc, 'status' | 'retry' | 'setConflictOpen'>): (() => void) | undefined {
  if (doc.status === 'failed') return doc.retry;
  if (doc.status === 'conflict') return () => doc.setConflictOpen(true);
  return undefined;
}

/** The edit-mode body: toolbar (above the text, so the keyboard can't cover it) + a markdown TextInput. */
export function WikiEditor({ doc }: { doc: WikiDoc }) {
  const theme = useTheme();
  const [sel, setSel] = useState<Sel>({ start: doc.text.length, end: doc.text.length });
  /** Set right after a toolbar action so the new selection is applied once. */
  const [forced, setForced] = useState<Sel | null>(null);
  const tool = (kind: FormatKind) => {
    const r = apply(doc.text, sel, kind);
    doc.edit(r.text);
    setSel(r.selection);
    setForced(r.selection);
  };
  return (
    <View style={styles.flex}>
      <ScrollView horizontal keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false} style={[styles.toolbar, { borderColor: theme.border }]}>
        {TOOLS.map((t) => (
          <Pressable key={t.kind} onPress={() => tool(t.kind)} accessibilityRole="button" accessibilityLabel={t.label} style={styles.tool} hitSlop={4}>
            <Text style={{ color: theme.text, fontSize: 15, ...font(t.kind === 'bold' ? '700' : '600'), fontStyle: t.kind === 'italic' ? 'italic' : 'normal' }}>{t.glyph}</Text>
          </Pressable>
        ))}
      </ScrollView>
      <Pressable
        onPress={statusAction(doc)}
        disabled={!statusAction(doc)}
        accessibilityRole={statusAction(doc) ? 'button' : undefined}
        testID="wiki-save-status"
      >
        <Text style={[styles.status, { color: doc.status === 'failed' ? theme.danger : theme.textDim }]}>{statusText(doc)}</Text>
      </Pressable>
      <TextInput
        value={doc.text}
        onChangeText={doc.edit}
        selection={forced ?? undefined}
        onSelectionChange={(e) => {
          setSel(e.nativeEvent.selection);
          setForced(null);
        }}
        onBlur={doc.flush}
        multiline
        autoFocus
        textAlignVertical="top"
        autoCapitalize="sentences"
        accessibilityLabel="Page text"
        placeholder="Write in markdown…"
        placeholderTextColor={theme.textDim}
        style={[styles.input, { color: theme.text }]}
      />
    </View>
  );
}

function Btn({ label, onPress, primary }: { label: string; onPress: () => void; primary?: boolean }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={[styles.btn, { backgroundColor: primary ? theme.accent : theme.surface, borderColor: primary ? theme.accent : theme.chipBorder }]}
    >
      <Text style={{ color: primary ? theme.accentText : theme.text, fontSize: 16, ...font('600') }}>{label}</Text>
    </Pressable>
  );
}

export function ConflictSheet({ doc }: { doc: WikiDoc }) {
  const theme = useTheme();
  return (
    <Sheet visible={doc.conflict !== null && doc.conflictOpen} title="Changed on the box" onClose={() => doc.setConflictOpen(false)}>
      <Text style={[styles.sheetBody, { color: theme.textDim }]}>
        Someone (or Hermes) changed this page on the box since you opened it. Your edits are still here; choose what to keep.
      </Text>
      <Btn label="Load theirs" onPress={doc.loadTheirs} />
      <Btn label="Keep mine" onPress={doc.keepMine} primary />
      <Btn label={doc.copied ? 'Copied' : 'Copy mine'} onPress={doc.copyMine} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  toolbar: { flexGrow: 0, borderBottomWidth: StyleSheet.hairlineWidth },
  tool: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6, borderRadius: 12 },
  status: { fontSize: 12, paddingHorizontal: 16, paddingVertical: 4, ...font('400') },
  input: { flex: 1, fontSize: 16, lineHeight: 23, paddingHorizontal: 16, paddingBottom: 24, fontFamily: 'monospace' },
  btn: { minHeight: 50, borderRadius: 25, borderWidth: 1, alignItems: 'center', justifyContent: 'center', marginTop: 10 },
  sheetBody: { fontSize: 14, lineHeight: 20, ...font('400') },
});

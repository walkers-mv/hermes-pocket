/**
 * W1-A5/A7: a wiki page body in view mode.
 *
 * - Markdown through react-native-marked (as components/Markdown.tsx, already in the APK).
 * - [[wikilinks]] resolved by the caller open in-app; unresolved ones show plain.
 * - Todo lines (lib/wikiTasks: the same grammar the bridge indexes) render as
 *   their own rows with a real checkbox. react-native-marked's Renderer hands
 *   listItem() only rendered children, no source position, so a checkbox
 *   inside its lists couldn't be mapped back to a line (W1-A7's check). The
 *   body is therefore split here: task lines are found by the parser (which
 *   knows their line numbers) and everything between them goes to the markdown
 *   renderer. Ticking calls onToggleTask(line); the caller saves through the
 *   normal etag path.
 * - External links and images: SafeRenderer (images never auto-load; links are
 *   http/https/mailto only and ask first, showing the host).
 * Never logs: links and text are content (the stock link handler warns with the URL).
 */
import { memo, useMemo, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View, type TextStyle } from 'react-native';
import { useMarkdown } from 'react-native-marked';
import { parseTasks, type WikiTask } from '@/lib/wikiTasks';
import { linkifyWikilinks } from '@/lib/wikiTree';
import { SafeRenderer } from './SafeRenderer';
import { font, type Theme, useTheme } from './theme';

type Resolve = (target: string) => { id: string } | null;

/** Wikilinks open in-app; every other link and every image goes through SafeRenderer. */
class WikiRenderer extends SafeRenderer {
  constructor(
    theme: Theme,
    private readonly onOpen: (id: string) => void,
  ) {
    super(theme.link);
  }
  link(children: string | ReactNode[], href: string, styles?: TextStyle, title?: string): ReactNode {
    const wiki = href.startsWith('wikilink:') ? href.slice('wikilink:'.length) : null;
    if (wiki === null) return super.link(children, href, styles, title);
    let id: string | null;
    try {
      id = decodeURIComponent(wiki);
    } catch {
      id = null;
    }
    return (
      <Text
        key={this.getKey()}
        accessibilityRole="link"
        accessibilityHint="Opens the page"
        onPress={id ? () => this.onOpen(id) : undefined}
        style={[styles, { color: this.linkColor }]}
      >
        {children}
      </Text>
    );
  }
}

const Chunk = memo(function Chunk({ value, onOpen }: { value: string; onOpen: (id: string) => void }) {
  const theme = useTheme();
  const renderer = useMemo(() => new WikiRenderer(theme, onOpen), [theme, onOpen]);
  const elements = useMarkdown(value, {
    renderer,
    colorScheme: theme.dark ? 'dark' : 'light',
    theme: { colors: { text: theme.text, link: theme.link, border: theme.border, code: theme.code } },
    styles: {
      text: { fontSize: 16, lineHeight: 23, color: theme.text, ...font('400') },
      paragraph: { marginVertical: 4 },
      // Inter: the weight is the family (Android ignores fontWeight on a custom font).
      strong: font('700'),
      h1: font('700'),
      h2: font('700'),
      h3: font('600'),
      h4: font('600'),
      h5: font('600'),
      h6: font('600'),
      codespan: { fontFamily: 'monospace', fontSize: 14, backgroundColor: theme.code },
    },
  });
  return <View>{elements}</View>;
});

type Part = { kind: 'md'; value: string; key: string } | { kind: 'task'; task: WikiTask; inline: string; key: string };

/** Split a body into markdown chunks and todo rows (pure; exported for tests). */
export function splitBody(body: string, resolve: Resolve): Part[] {
  const lines = body.split('\n');
  const tasks = new Map(parseTasks('', body).items.map((t) => [t.line, t]));
  const parts: Part[] = [];
  let buf: string[] = [];
  let start = 0;
  const push = (end: number) => {
    const value = buf.join('\n');
    if (value.trim()) parts.push({ kind: 'md', value: linkifyWikilinks(value, resolve), key: `md-${start}-${end}` });
    buf = [];
  };
  lines.forEach((line, i) => {
    const t = tasks.get(i);
    if (!t) {
      if (!buf.length) start = i;
      buf.push(line);
      return;
    }
    push(i);
    parts.push({ kind: 'task', task: t, inline: linkifyWikilinks(t.text, resolve), key: `task-${i}` });
  });
  push(lines.length);
  return parts;
}

function when(t: WikiTask): string | null {
  if (!t.date) return null;
  return [t.date, t.time, t.alarm ? '⏰' : null, t.every ? `↻ ${t.every}` : null].filter(Boolean).join(' ');
}

export function WikiMarkdown({
  body,
  resolve,
  onOpenPage,
  onToggleTask,
}: {
  body: string;
  resolve: Resolve;
  onOpenPage: (id: string) => void;
  /** null: checkboxes are shown but can't be ticked (read-only root, offline). */
  onToggleTask: ((line: number) => void) | null;
}) {
  const theme = useTheme();
  const parts = useMemo(() => splitBody(body, resolve), [body, resolve]);
  return (
    <View>
      {parts.map((p) =>
        p.kind === 'md' ? (
          <Chunk key={p.key} value={p.value} onOpen={onOpenPage} />
        ) : (
          <View key={p.key} style={[styles.task, { paddingLeft: Math.min(p.task.indent, 12) * 8 }]} testID={`wiki-task-${p.task.line}`}>
            <Pressable
              onPress={onToggleTask ? () => onToggleTask(p.task.line) : undefined}
              disabled={!onToggleTask}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: p.task.done, disabled: !onToggleTask }}
              accessibilityLabel={p.task.text || 'Todo'}
              hitSlop={8}
              style={[styles.box, { borderColor: p.task.done ? theme.accent : theme.textDim, backgroundColor: p.task.done ? theme.accent : 'transparent' }]}
            >
              {p.task.done ? <Text style={{ color: theme.accentText, fontSize: 13, ...font('700') }}>✓</Text> : null}
            </Pressable>
            <View style={styles.flex}>
              {p.inline ? <Chunk value={p.inline} onOpen={onOpenPage} /> : null}
              {when(p.task) ? <Text style={[styles.when, { color: theme.textDim }]}>{when(p.task)}</Text> : null}
            </View>
          </View>
        ),
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, opacity: 1 },
  task: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginVertical: 2 },
  box: { width: 22, height: 22, borderRadius: 5, borderWidth: 2, marginTop: 5, alignItems: 'center', justifyContent: 'center' },
  when: { fontSize: 12, marginTop: -2, marginBottom: 2, ...font('400') },
});

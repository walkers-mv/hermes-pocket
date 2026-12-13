/** W1-A3: toolbar formatting on a markdown TextInput: apply(text, selection, kind) → {text, selection}. */
import { apply, type Sel } from '../wikiFormat';

/** Write a selection inline: `[` and `]` mark start/end; `|` marks a caret. */
function parse(marked: string): { text: string; sel: Sel } {
  const caret = marked.indexOf('|');
  if (caret >= 0) return { text: marked.replace('|', ''), sel: { start: caret, end: caret } };
  const start = marked.indexOf('[');
  const end = marked.indexOf(']') - 1;
  return { text: marked.replace('[', '').replace(']', ''), sel: { start, end } };
}
function show(r: { text: string; selection: Sel }): string {
  const { text, selection: s } = r;
  if (s.start === s.end) return `${text.slice(0, s.start)}|${text.slice(s.start)}`;
  return `${text.slice(0, s.start)}[${text.slice(s.start, s.end)}]${text.slice(s.end)}`;
}
const run = (marked: string, kind: Parameters<typeof apply>[2]) => {
  const { text, sel } = parse(marked);
  return show(apply(text, sel, kind));
};

describe('inline kinds', () => {
  it('bold wraps the selection and keeps it selected', () => {
    expect(run('a [word] b', 'bold')).toBe('a **[word]** b');
  });
  it('bold on an already-bold selection unwraps it', () => {
    expect(run('a **[word]** b', 'bold')).toBe('a [word] b');
  });
  it('italic and code', () => {
    expect(run('[x]', 'italic')).toBe('_[x]_');
    expect(run('_[x]_', 'italic')).toBe('[x]');
    expect(run('run [ls -la] now', 'code')).toBe('run `[ls -la]` now');
  });
  it('an empty selection inserts a placeholder, left selected', () => {
    expect(run('a | b', 'bold')).toBe('a **[bold]** b');
    expect(run('|', 'italic')).toBe('_[italic]_');
    expect(run('|', 'code')).toBe('`[code]`');
  });
  it('link: the selection becomes the text and the url placeholder is selected', () => {
    expect(run('see [docs] here', 'link')).toBe('see [docs]([https://]) here');
  });
  it('link with no selection selects the text placeholder', () => {
    expect(run('|', 'link')).toBe('[[text]](https://)');
  });
  it('code over several lines makes a fence', () => {
    expect(run('[a\nb]', 'code')).toBe('```\n[a\nb]\n```');
  });
});

describe('line kinds', () => {
  it('headings toggle and switch level', () => {
    expect(run('Ti|tle', 'h1')).toBe('# Ti|tle');
    expect(run('# Ti|tle', 'h1')).toBe('Ti|tle');
    expect(run('# Ti|tle', 'h2')).toBe('## Ti|tle');
    expect(run('### |x', 'h3')).toBe('|x');
  });
  it('bullet / numbered / checklist across every selected line', () => {
    expect(run('[a\nb\nc]', 'bullet')).toBe('[- a\n- b\n- c]');
    expect(run('[a\nb]', 'numbered')).toBe('[1. a\n2. b]');
    expect(run('[a\nb]', 'checklist')).toBe('[- [ ] a\n- [ ] b]');
  });
  it('toggles off only when every line already has it', () => {
    expect(run('[- a\n- b]', 'bullet')).toBe('[a\nb]');
    expect(run('[- a\nb]', 'bullet')).toBe('[- a\n- b]');
    expect(run('- [x] |done', 'checklist')).toBe('|done');
  });
  it('switching list kinds replaces the old marker, keeping the indent', () => {
    expect(run('  - |a', 'checklist')).toBe('  - [ ] |a');
    expect(run('1. |a', 'bullet')).toBe('- |a');
    expect(run('- [ ] |a', 'numbered')).toBe('1. |a');
  });
  it('only the lines touched by the selection change', () => {
    expect(run('keep\nch|ange\nkeep', 'h2')).toBe('keep\n## ch|ange\nkeep');
  });
  it('a caret at the start of the line stays after the new marker', () => {
    expect(run('|a', 'bullet')).toBe('- |a');
    expect(run('- |a', 'bullet')).toBe('|a');
  });
});

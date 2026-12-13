/**
 * W1-A2: the pure wiki tree model. No I/O, no logging (titles are content).
 * Also [[wikilink]] parsing + resolution (Revision 2, item 4): by file stem
 * within the current root, then across roots; unresolved shows as plain text.
 */
import { stemOf, type WikiNode } from './wiki';

export type TreeRow = { id: string; title: string; depth: number; hasChildren: boolean; expanded: boolean; node: WikiNode };

/** Rows for a FlatList: a node's children appear only while it is expanded. */
export function flatten(items: WikiNode[], expanded: ReadonlySet<string>, depth = 0, out: TreeRow[] = []): TreeRow[] {
  for (const node of items) {
    const open = expanded.has(node.id);
    out.push({ id: node.id, title: node.title, depth, hasChildren: node.children.length > 0, expanded: open, node });
    if (open) flatten(node.children, expanded, depth + 1, out);
  }
  return out;
}

export function toggle(expanded: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(expanded);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** Breadcrumb: the nodes from the top level down to `id` (inclusive), or [] when it isn't in the tree. */
export function pathTo(items: WikiNode[], id: string): WikiNode[] {
  for (const node of items) {
    if (node.id === id) return [node];
    const below = pathTo(node.children, id);
    if (below.length) return [node, ...below];
  }
  return [];
}

export function findNode(items: WikiNode[], id: string): WikiNode | null {
  const p = pathTo(items, id);
  return p.length ? p[p.length - 1] : null;
}

export type MoveTarget = { id: string | null; title: string; depth: number };

/** Where `id` may move: the top level, then every node except the page itself and its descendants. */
export function movableTargets(items: WikiNode[], id: string): MoveTarget[] {
  const out: MoveTarget[] = [{ id: null, title: 'Top level', depth: 0 }];
  const walk = (nodes: WikiNode[], depth: number) => {
    for (const node of nodes) {
      if (node.id === id) continue;
      out.push({ id: node.id, title: node.title, depth });
      walk(node.children, depth + 1);
    }
  };
  walk(items, 0);
  return out;
}

// -------------------------------------------------------------- wikilinks

/** Blank out fenced code blocks and inline code spans, keeping offsets. */
export function maskCode(text: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  // Fences: ``` or ~~~ to the matching close (or the end of the text).
  let out = text.replace(/^( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\1?\2[^\n]*$|(?![\s\S]))/gm, blank);
  out = out.replace(/(`+)(?!`)[^\n]*?[^`\n]\1(?!`)/g, blank);
  return out;
}

export type Wikilink = { start: number; end: number; target: string; label: string };

/** `[[Target]]`, `[[Target|alias]]`, `[[Target#Heading]]`, outside code. */
export function parseWikilinks(body: string): Wikilink[] {
  const masked = maskCode(body);
  const out: Wikilink[] = [];
  const re = /\[\[([^[\]\n|]+?)(?:\|([^[\]\n]+?))?\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    const inner = body.slice(m.index + 2, m.index + 2 + m[1].length);
    const target = inner.split('#')[0].trim();
    if (!target) continue;
    const alias = m[2] !== undefined ? body.slice(m.index + 3 + m[1].length, m.index + 3 + m[1].length + m[2].length).trim() : '';
    out.push({ start: m.index, end: m.index + m[0].length, target, label: alias || inner.trim() });
  }
  return out;
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\.md$/i, '').replace(/^\/+|\/+$/g, '');

function matchIn(items: WikiNode[], target: string): WikiNode | null {
  const t = norm(target);
  if (!t) return null;
  const hasDir = t.includes('/');
  let byTitle: WikiNode | null = null;
  const stack = [...items];
  // Breadth-first, so a shallower page wins a stem tie.
  while (stack.length) {
    const node = stack.shift()!;
    const p = node.path ? norm(node.path) : null;
    if (p) {
      if (hasDir ? p === t || p.endsWith(`/${t}`) : (stemOf(p) ?? '').toLowerCase() === t) return node;
    }
    if (!byTitle && node.title.trim().toLowerCase() === t) byTitle = node;
    stack.push(...node.children);
  }
  return byTitle;
}

/** Resolve a [[target]]: the current root first, then the other roots in the order given. */
export function resolveWikilink(
  target: string,
  currentRoot: string,
  trees: Record<string, WikiNode[] | undefined>,
): { id: string; root: string } | null {
  const order = [currentRoot, ...Object.keys(trees).filter((r) => r !== currentRoot)];
  for (const root of order) {
    const items = trees[root];
    if (!items) continue;
    const hit = matchIn(items, target);
    if (hit) return { id: hit.id, root };
  }
  return null;
}

/**
 * Rewrite [[wikilinks]] for the markdown renderer: a resolved link becomes
 * `[label](wikilink:<id>)` (the wiki renderer opens it in-app); an unresolved
 * one shows as its plain label (Revision 2, item 4).
 */
export function linkifyWikilinks(body: string, resolve: (target: string) => { id: string } | null): string {
  let out = '';
  let at = 0;
  for (const l of parseWikilinks(body)) {
    out += body.slice(at, l.start);
    const hit = resolve(l.target);
    out += hit ? `[${l.label.replace(/[[\]]/g, '\\$&')}](wikilink:${encodeURIComponent(hit.id)})` : l.label;
    at = l.end;
  }
  return out + body.slice(at);
}

/** W1-A2: the pure tree model (flatten for a FlatList, toggle, breadcrumb, move targets, [[wikilinks]]). */
import type { WikiNode } from '../wiki';
import { findNode, flatten, linkifyWikilinks, movableTargets, parseWikilinks, pathTo, resolveWikilink, toggle } from '../wikiTree';

const n = (id: string, title: string, children: WikiNode[] = [], path: string | null = null): WikiNode => ({
  id,
  title,
  order: null,
  updatedAt: null,
  path,
  folder: false,
  children,
});

const TREE: WikiNode[] = [
  n('pg_house', 'House', [n('pg_boiler', 'Boiler', [], 'house/boiler.md'), n('pg_garden', 'Garden', [n('pg_shed', 'Shed', [], 'house/garden/shed.md')], 'house/garden.md')], 'house.md'),
  n('pg_groc', 'Groceries', [], 'groceries.md'),
];

describe('flatten', () => {
  it('collapsed: only roots, with depth and hasChildren', () => {
    expect(flatten(TREE, new Set())).toEqual([
      { id: 'pg_house', title: 'House', depth: 0, hasChildren: true, expanded: false, node: TREE[0] },
      { id: 'pg_groc', title: 'Groceries', depth: 0, hasChildren: false, expanded: false, node: TREE[1] },
    ]);
  });

  it('expanded nodes show their children in order, nested', () => {
    const rows = flatten(TREE, new Set(['pg_house', 'pg_garden']));
    expect(rows.map((r) => [r.id, r.depth])).toEqual([
      ['pg_house', 0],
      ['pg_boiler', 1],
      ['pg_garden', 1],
      ['pg_shed', 2],
      ['pg_groc', 0],
    ]);
  });

  it('a child of a collapsed parent stays hidden even if itself expanded', () => {
    expect(flatten(TREE, new Set(['pg_garden'])).map((r) => r.id)).toEqual(['pg_house', 'pg_groc']);
  });
});

it('toggle adds and removes without mutating', () => {
  const a = new Set<string>();
  const b = toggle(a, 'pg_house');
  expect([...b]).toEqual(['pg_house']);
  expect(a.size).toBe(0);
  expect([...toggle(b, 'pg_house')]).toEqual([]);
});

it('pathTo: the breadcrumb from the root to the page, or [] when unknown', () => {
  expect(pathTo(TREE, 'pg_shed').map((x) => x.title)).toEqual(['House', 'Garden', 'Shed']);
  expect(pathTo(TREE, 'pg_groc').map((x) => x.id)).toEqual(['pg_groc']);
  expect(pathTo(TREE, 'nope')).toEqual([]);
});

it('findNode', () => {
  expect(findNode(TREE, 'pg_shed')?.title).toBe('Shed');
  expect(findNode(TREE, 'nope')).toBeNull();
});

describe('movableTargets', () => {
  it('leaves out the page and its descendants; the top level comes first', () => {
    const t = movableTargets(TREE, 'pg_garden');
    expect(t.map((x) => [x.id, x.depth])).toEqual([
      [null, 0],
      ['pg_house', 0],
      ['pg_boiler', 1],
      ['pg_groc', 0],
    ]);
    expect(t[0].title).toBe('Top level');
  });

  it('a leaf can go anywhere but itself', () => {
    expect(movableTargets(TREE, 'pg_groc').map((x) => x.id)).toEqual([null, 'pg_house', 'pg_boiler', 'pg_garden', 'pg_shed']);
  });
});

describe('[[wikilinks]]', () => {
  it('parse: target, alias, heading; ignores code', () => {
    const body = 'See [[Boiler]] and [[house/garden|the garden]] or [[Shed#Roof]].\n`[[not a link]]`\n```\n[[nor this]]\n```\n[[]]';
    expect(parseWikilinks(body).map((l) => [l.target, l.label])).toEqual([
      ['Boiler', 'Boiler'],
      ['house/garden', 'the garden'],
      ['Shed', 'Shed#Roof'],
    ]);
  });

  const trees = {
    notes: TREE,
    recipes: [n('ph_pie', 'Fish pie', [], 'mains/fish-pie.md'), n('ph_boil', 'Boiler eggs', [], 'boiler.md')],
  };

  it('resolves by file stem within the current root first', () => {
    expect(resolveWikilink('boiler', 'notes', trees)).toEqual({ id: 'pg_boiler', root: 'notes' });
    expect(resolveWikilink('boiler', 'recipes', trees)).toEqual({ id: 'ph_boil', root: 'recipes' });
  });

  it('then across roots; a folder path and .md suffix are allowed; case-insensitive', () => {
    expect(resolveWikilink('Fish-Pie', 'notes', trees)).toEqual({ id: 'ph_pie', root: 'recipes' });
    expect(resolveWikilink('mains/fish-pie.md', 'notes', trees)).toEqual({ id: 'ph_pie', root: 'recipes' });
    expect(resolveWikilink('garden/shed', 'notes', trees)).toEqual({ id: 'pg_shed', root: 'notes' });
  });

  it('falls back to the title when there is no path; unresolved → null', () => {
    const t = { notes: [n('pg_x', 'Packing list')] };
    expect(resolveWikilink('packing list', 'notes', t)).toEqual({ id: 'pg_x', root: 'notes' });
    expect(resolveWikilink('Missing page', 'notes', trees)).toBeNull();
    expect(resolveWikilink('', 'notes', trees)).toBeNull();
  });
});

describe('linkifyWikilinks', () => {
  const resolve = (t: string) => (t.toLowerCase() === 'boiler' ? { id: 'pg_boiler', root: 'notes' } : null);
  it('resolved → a wikilink: markdown link; unresolved → plain label; code untouched', () => {
    expect(linkifyWikilinks('See [[Boiler]], [[boiler|the boiler]] and [[Nope]].', resolve)).toBe(
      'See [Boiler](wikilink:pg_boiler), [the boiler](wikilink:pg_boiler) and Nope.',
    );
    expect(linkifyWikilinks('`[[Boiler]]`', resolve)).toBe('`[[Boiler]]`');
  });
  it('a label with markdown link brackets is escaped', () => {
    expect(linkifyWikilinks('[[boiler|a (b)]]', resolve)).toBe('[a (b)](wikilink:pg_boiler)');
  });
});

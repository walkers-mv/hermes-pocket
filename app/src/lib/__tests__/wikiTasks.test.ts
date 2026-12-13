/**
 * W1-A9 (K15): the todo grammar, the same case table as W1-B task 16
 * (plan: "Todos, reminders and alarms"; Revision 2 item 6 adds weekday lists).
 * Keys are checked against vectors computed independently with Python's hashlib.
 */
import { apply } from '../wikiFormat';
import { parseTasks, sha256Hex, taskKey, toggleTaskLine } from '../wikiTasks';

const KEY_BUY = 'tk_3f9a58394466bcf1';

it('sha256 matches the standard vectors (UTF-8)', () => {
  expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  expect(sha256Hex('pg_x\nnaïve café ☕\n0')).toBe('65707707265fa26ab01aa003f01a9ffb3bc500df07e0e26c8d4eb7a91203bffe');
  expect(sha256Hex('x'.repeat(200))).toBe(sha256Hex('x'.repeat(200)));
});

it('the shared key vector: sha256("pg_x\\nBuy filters\\n0")', () => {
  expect(taskKey('pg_x', 'Buy filters', 0)).toBe(KEY_BUY);
  expect(taskKey('pg_x', 'Buy filters', 1)).toBe('tk_b0145004508fca4e');
});

const one = (line: string) => {
  const r = parseTasks('pg_x', line);
  return { item: r.items[0] ?? null, warnings: r.warnings };
};

describe('case table', () => {
  it('undated', () => {
    expect(one('- [ ] Buy filters').item).toEqual({
      key: KEY_BUY,
      line: 0,
      text: 'Buy filters',
      done: false,
      date: null,
      time: null,
      alarm: false,
      every: null,
      weekdays: null,
      indent: 0,
    });
  });
  it('due date', () => {
    expect(one('- [ ] Renew passport @2026-12-10').item).toMatchObject({
      key: 'tk_bb5ab905b0917fc4',
      text: 'Renew passport',
      date: '2026-12-10',
      time: null,
      alarm: false,
    });
  });
  it('reminder', () => {
    expect(one('- [ ] Call the plumber @2026-12-02 09:00').item).toMatchObject({
      key: 'tk_c41c2295aa86c524',
      date: '2026-12-02',
      time: '09:00',
      alarm: false,
    });
  });
  it('alarm with every:', () => {
    expect(one('- [ ] Bins out @2026-12-01 19:30! every:week').item).toMatchObject({
      key: 'tk_dd30acfbb84a62da',
      date: '2026-12-01',
      time: '19:30',
      alarm: true,
      every: 'week',
      weekdays: null,
    });
  });
  it('done, [x] and [X], other bullets', () => {
    expect(one('- [x] Book MOT @2026-11-20 08:00').item).toMatchObject({ done: true, text: 'Book MOT', time: '08:00' });
    expect(one('* [X] Shout').item).toMatchObject({ done: true, text: 'Shout' });
    expect(one('+ [ ] Plus').item).toMatchObject({ done: false, text: 'Plus' });
  });
  it('! without a time is ignored and warned', () => {
    const r = one('- [ ] Pay rent @2026-12-01!');
    expect(r.item).toMatchObject({ date: '2026-12-01', time: null, alarm: false, text: 'Pay rent' });
    expect(r.warnings).toBe(1);
  });
  it('an impossible date is not a marker: still a task, warned', () => {
    const r = one('- [ ] Odd @2026-02-30');
    expect(r.item).toMatchObject({ text: 'Odd @2026-02-30', date: null });
    expect(r.warnings).toBe(1);
    expect(one('- [ ] Late @2026-12-01 24:00').item).toMatchObject({ date: null, text: 'Late @2026-12-01 24:00' });
    expect(one('- [ ] Leap @2028-02-29').item?.date).toBe('2028-02-29');
  });
  it('an @ mid-line is ordinary text', () => {
    expect(one('- [ ] Email bob@example.com about @2026-12-01 plans').item).toMatchObject({ date: null, text: 'Email bob@example.com about @2026-12-01 plans' });
  });
  it('the marker needs whitespace before it', () => {
    expect(one('- [ ] x@2026-12-01').item?.date).toBeNull();
    expect(one('- [ ] @2026-12-01').item).toMatchObject({ date: '2026-12-01', text: '' });
  });
  it('every: forms, weekday lists and ranges (Revision 2)', () => {
    for (const e of ['day', 'weekday', 'week', 'month', 'year', '3d']) {
      expect(one(`- [ ] R @2026-12-01 every:${e}`).item).toMatchObject({ every: e, weekdays: null });
    }
    expect(one('- [ ] Exercise @2026-12-02 every:tue,fri').item).toMatchObject({ every: 'tue,fri', weekdays: ['tue', 'fri'] });
    expect(one('- [ ] Walk @2026-12-01 07:00 every:mon..fri').item).toMatchObject({ weekdays: ['mon', 'tue', 'wed', 'thu', 'fri'] });
    expect(one('- [ ] W @2026-12-01 every:sat,mon..tue').item?.weekdays).toEqual(['mon', 'tue', 'sat']);
    expect(one('- [ ] W @2026-12-01 every:mon..sun').item?.weekdays).toEqual(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
  });
  it('a bad every: makes the whole tail plain text, warned', () => {
    const r = one('- [ ] W @2026-12-01 every:fortnight');
    expect(r.item).toMatchObject({ date: null, every: null, text: 'W @2026-12-01 every:fortnight' });
    expect(r.warnings).toBe(1);
    expect(one('- [ ] W @2026-12-01 every:fri..mon').item?.date).toBeNull();
    expect(one('- [ ] W @2026-12-01 every:0d').item?.date).toBeNull();
  });
  it('an indented subtask keeps its indent', () => {
    expect(one('    - [ ] Sub').item).toMatchObject({ indent: 4, text: 'Sub' });
  });
  it('not tasks: no space after the box, plain bullets, fenced blocks, inline code', () => {
    expect(one('- [ ]x').item).toBeNull();
    expect(one('- plain').item).toBeNull();
    expect(one('-[ ] tight').item).toBeNull();
    expect(parseTasks('pg_x', '```\n- [ ] in fence @2026-12-01\n```\n~~~md\n- [ ] tilde\n~~~').items).toEqual([]);
    expect(one('`- [ ] in a span`').item).toBeNull();
  });
  it('a marker inside an inline code span is not a marker', () => {
    expect(one('- [ ] run `at @2026-12-01`').item).toMatchObject({ date: null });
  });
  it('an unclosed fence swallows the rest of the page', () => {
    expect(parseTasks('pg_x', '- [ ] a\n```\n- [ ] b').items.map((t) => t.text)).toEqual(['a']);
  });
  it('whitespace collapses in the text (case kept), CRLF bodies work', () => {
    expect(one('- [ ]   Buy    filters  ').item?.key).toBe(KEY_BUY);
    expect(parseTasks('pg_x', '- [ ] Buy filters\r\n- [ ] Two\r\n').items.map((t) => t.text)).toEqual(['Buy filters', 'Two']);
    expect(one('- [ ] buy filters').item?.key).not.toBe(KEY_BUY);
  });
});

describe('keys', () => {
  it('stable when moved, ticked, or the time changes; new when the words change; distinct for duplicates', () => {
    const a = parseTasks('pg_x', '- [ ] Buy filters @2026-12-01 09:00').items[0].key;
    const moved = parseTasks('pg_x', '# List\n\ntext\n- [x] Buy filters @2026-12-03 18:00!').items[0].key;
    expect(moved).toBe(a);
    expect(parseTasks('pg_x', '- [ ] Buy new filters').items[0].key).not.toBe(a);
    const dup = parseTasks('pg_x', '- [ ] Buy filters\n- [ ] Other\n- [ ] Buy filters').items;
    expect(dup.map((t) => t.key)).toEqual([KEY_BUY, taskKey('pg_x', 'Other', 0), 'tk_b0145004508fca4e']);
    expect(dup.map((t) => t.line)).toEqual([0, 1, 2]);
    expect(parseTasks('pg_y', '- [ ] Buy filters').items[0].key).not.toBe(KEY_BUY);
  });
});

describe("wikiFormat 'remind'", () => {
  const NOW = new Date(2026, 10, 28, 15, 4);
  const run = (text: string, caret: number) => {
    const r = apply(text, { start: caret, end: caret }, 'remind', NOW);
    return { text: r.text, picked: r.text.slice(r.selection.start, r.selection.end) };
  };
  it('a plain line becomes a task with today 09:00 selected', () => {
    expect(run('Buy filters', 3)).toEqual({ text: '- [ ] Buy filters @2026-11-28 09:00', picked: '2026-11-28 09:00' });
  });
  it('a bullet becomes a checkbox; an existing task keeps its box', () => {
    expect(run('  - Buy', 4).text).toBe('  - [ ] Buy @2026-11-28 09:00');
    expect(run('- [x] Done', 6).text).toBe('- [x] Done @2026-11-28 09:00');
    expect(run('', 0)).toEqual({ text: '- [ ] @2026-11-28 09:00', picked: '2026-11-28 09:00' });
  });
  it('only the caret line changes', () => {
    expect(run('a\nb\nc', 2).text).toBe('a\n- [ ] b @2026-11-28 09:00\nc');
  });
  it('re-pressing on a line with a marker selects the marker, unchanged', () => {
    expect(run('- [ ] Bins @2026-12-01 19:30! every:week', 2)).toEqual({ text: '- [ ] Bins @2026-12-01 19:30! every:week', picked: '2026-12-01 19:30' });
    expect(run('- [ ] Due @2026-12-10', 2).picked).toBe('2026-12-10');
  });
  it('trailing spaces are not doubled', () => {
    expect(run('- [ ] Buy  ', 2).text).toBe('- [ ] Buy @2026-11-28 09:00');
  });
});

describe('toggleTaskLine (W1-A7)', () => {
  it('flips the box on that line only, keeping the marker and CRLF', () => {
    expect(toggleTaskLine('# T\n- [ ] a @2026-12-01 09:00\n- [ ] b', 1)).toBe('# T\n- [x] a @2026-12-01 09:00\n- [ ] b');
    expect(toggleTaskLine('  * [X] a\r\nx', 0)).toBe('  * [ ] a\r\nx');
  });
  it('refuses non-task lines, fenced lines and out-of-range lines', () => {
    expect(toggleTaskLine('plain', 0)).toBeNull();
    expect(toggleTaskLine('```\n- [ ] a\n```', 1)).toBeNull();
    expect(toggleTaskLine('- [ ] a', 3)).toBeNull();
  });
  it('agrees with parseTasks on line numbers', () => {
    const body = 'x\n\n```\n- [ ] no\n```\n- [ ] yes';
    const [t] = parseTasks('pg_x', body).items;
    expect(toggleTaskLine(body, t.line)).toBe('x\n\n```\n- [ ] no\n```\n- [x] yes');
  });
});

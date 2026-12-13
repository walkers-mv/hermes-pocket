/**
 * Wave 2 reconcile (pure): /wiki/tasks items → ArmItem[] — floating wall clock → epoch in
 * the phone's zone (DST gap + overlap), kinds (alarm / reminder / date-only digest), done,
 * past and beyond-horizon dropped, every: not acted on, cap 200 nearest; agenda groups.
 */
import {
  addDays,
  deviceZone,
  ianaZone,
  agendaGroup,
  groupAgenda,
  hasTimed,
  localDate,
  MAX_ARMED,
  parseTaskItems,
  tasksPath,
  toArmItems,
  wallClockToEpoch,
  type TaskItem,
} from '../wikiReconcile';

// Jest sandboxes process.env, so the zone can't be switched with TZ: pass one explicitly.
const NY = ianaZone('America/New_York');
const LONDON = ianaZone('Europe/London');

const k = (n: number) => `tk_${n.toString(16).padStart(16, '0')}`;
const task = (n: number, extra: Partial<TaskItem> = {}): TaskItem => ({
  key: k(n),
  pageId: 'pg_house',
  pageTitle: 'House',
  root: 'notes',
  text: `todo ${n}`,
  done: false,
  date: null,
  time: null,
  alarm: false,
  every: null,
  ...extra,
});
const utc = (y: number, mo: number, d: number, h: number, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);

describe('parseTaskItems', () => {
  it('maps the wire shape and is lenient', () => {
    const raw = {
      items: [
        { key: k(1), page_id: 'pg_a', page_title: 'A', root: 'notes', scope: 'personal', text: 'boiler', done: false, date: '2026-12-01', time: '09:00', alarm: true, every: 'week', indent: 0, line: 3 },
        { key: k(2), page_id: 'pg_a', text: 'no date', done: false, date: null, time: null, alarm: false },
        { key: k(3), page_id: 'pg_a', text: 'bad time', date: '2026-12-01', time: '25:00', alarm: true },
        { key: 'nope', page_id: 'pg_a', text: 'bad key' },
        { key: k(4), text: 'no page' },
        { key: k(5), page_id: 'pg_a', date: '2026-12-01' },
        'junk',
      ],
    };
    const out = parseTaskItems(raw);
    expect(out).toEqual([
      { key: k(1), pageId: 'pg_a', pageTitle: 'A', root: 'notes', text: 'boiler', done: false, date: '2026-12-01', time: '09:00', alarm: true, every: 'week' },
      { key: k(2), pageId: 'pg_a', pageTitle: '', root: null, text: 'no date', done: false, date: null, time: null, alarm: false, every: null },
      // An impossible time is dropped, and "!" without a time is not an alarm.
      { key: k(3), pageId: 'pg_a', pageTitle: '', root: null, text: 'bad time', done: false, date: '2026-12-01', time: null, alarm: false, every: null },
    ]);
    expect(parseTaskItems(null)).toEqual([]);
    expect(parseTaskItems({ items: 'x' })).toEqual([]);
  });
});

describe('wall clock → epoch on the phone', () => {
  const at = (date: string, time: string | null, z = NY, fb = 0) => wallClockToEpoch(date, time, fb, z);

  it('resolves in the zone it is given (floating times)', () => {
    expect(at('2026-12-01', '09:00')).toBe(utc(2026, 12, 1, 14));
    expect(at('2026-12-01', '09:00', LONDON)).toBe(utc(2026, 12, 1, 9));
    expect(at('2026-12-01', '09:00', ianaZone('Asia/Kolkata'))).toBe(utc(2026, 12, 1, 3, 30));
    expect(at('2026-12-01', '09:00', ianaZone('Pacific/Auckland'))).toBe(utc(2026, 11, 30, 20));
  });

  it('spring forward: a time in the gap fires at the shifted instant (02:30 → 03:30 EDT)', () => {
    expect(at('2026-03-08', '01:59')).toBe(utc(2026, 3, 8, 6, 59));
    expect(at('2026-03-08', '02:00')).toBe(utc(2026, 3, 8, 7));
    expect(at('2026-03-08', '02:30')).toBe(utc(2026, 3, 8, 7, 30));
    expect(at('2026-03-08', '03:00')).toBe(utc(2026, 3, 8, 7));
    expect(at('2026-03-09', '09:00')).toBe(utc(2026, 3, 9, 13));
    // Europe: last Sunday of March, 02:00-03:00 doesn't exist.
    expect(at('2026-03-29', '02:30', LONDON)).toBe(utc(2026, 3, 29, 1, 30));
  });

  it('fall back: an ambiguous time fires at its first occurrence (01:30 EDT, not EST)', () => {
    expect(at('2026-11-01', '00:59')).toBe(utc(2026, 11, 1, 4, 59));
    expect(at('2026-11-01', '01:30')).toBe(utc(2026, 11, 1, 5, 30));
    expect(at('2026-11-01', '02:00')).toBe(utc(2026, 11, 1, 7));
    expect(at('2026-10-25', '02:30', ianaZone('Europe/Berlin'))).toBe(utc(2026, 10, 25, 0, 30));
    // Lord Howe shifts by 30 minutes.
    expect(at('2026-04-05', '01:45', ianaZone('Australia/Lord_Howe'))).toBe(utc(2026, 4, 4, 14, 45));
  });

  it('date-only uses the fallback hour; bad input → null', () => {
    expect(at('2026-11-01', null, NY, 8)).toBe(utc(2026, 11, 1, 13)); // EST, after the change
    expect(at('2026-03-08', null, NY, 8)).toBe(utc(2026, 3, 8, 12)); // EDT, after the change
    expect(at('nope', '09:00')).toBeNull();
    expect(at('2026-12-01', '9:00')).toBeNull();
    expect(at('2026-12-01', '24:00')).toBeNull();
  });

  it('the default zone is the device’s (Date local getters), and the Intl model agrees with it here', () => {
    const sys = ianaZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
    for (let ms = utc(2026, 1, 1, 0); ms < utc(2027, 1, 1, 0); ms += 7 * 3_600_000 + 13 * 60_000) {
      expect(sys.parts(ms)).toEqual(deviceZone.parts(ms));
    }
    expect(wallClockToEpoch('2026-07-01', '12:00')).toBe(new Date(2026, 6, 1, 12, 0).getTime());
  });

  it('localDate / addDays are calendar days, DST-safe', () => {
    expect(localDate(utc(2026, 12, 1, 3), NY)).toBe('2026-11-30'); // 22:00 the evening before in NY
    expect(localDate(utc(2026, 12, 1, 3), LONDON)).toBe('2026-12-01');
    expect(addDays('2026-03-07', 1)).toBe('2026-03-08');
    expect(addDays('2026-03-08', 1)).toBe('2026-03-09');
    expect(addDays('2026-11-01', -1)).toBe('2026-10-31');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
  });
});

describe('toArmItems', () => {
  const NOW = utc(2026, 11, 28, 15); // 10:00 EST, 28 Nov

  it('kinds: "!" → alarm, time → reminder, date only → one digest per day at 08:00', () => {
    const out = toArmItems(
      [
        task(1, { date: '2026-11-29', time: '07:15', alarm: true, text: 'wake' }),
        task(2, { date: '2026-11-29', time: '18:00', text: 'bins' }),
        task(3, { date: '2026-11-29', text: 'call mum' }),
        task(4, { date: '2026-11-29', text: 'pay rent', pageId: 'pg_money' }),
        task(5, { date: '2026-11-30', text: 'dentist' }),
      ],
      NOW,
      { zone: NY },
    );
    expect(out.map((i) => [i.kind, i.key, i.at])).toEqual([
      ['alarm', k(1), utc(2026, 11, 29, 12, 15)],
      ['digest', 'dg_2026-11-29', utc(2026, 11, 29, 13)],
      ['reminder', k(2), utc(2026, 11, 29, 23)],
      ['digest', 'dg_2026-11-30', utc(2026, 11, 30, 13)],
    ]);
    expect(out[0]).toEqual({ key: k(1), title: 'wake', body: 'House', at: utc(2026, 11, 29, 12, 15), kind: 'alarm', pageId: 'pg_house' });
    // Two pages → no single page to open; one page → that page.
    expect(out[1]).toEqual({ key: 'dg_2026-11-29', title: '2 todos due today', body: '• call mum\n• pay rent', at: utc(2026, 11, 29, 13), kind: 'digest' });
    expect(out[3]).toMatchObject({ title: 'Due today: dentist', body: '• dentist', pageId: 'pg_house' });
    expect(hasTimed(out)).toBe(true);
    expect(hasTimed(out.filter((i) => i.kind === 'digest'))).toBe(false);
  });

  it('drops done, undated, > 24 h late and beyond the 30-day horizon; keeps < 24 h late (the module reports those as missed)', () => {
    const out = toArmItems(
      [
        task(1, { date: '2026-11-29', time: '09:00', done: true }),
        task(2),
        task(3, { date: '2026-11-28', time: '09:59' }), // a minute late: kept
        task(4, { date: '2026-11-28', time: '10:01' }), // in a minute
        task(5, { date: '2026-11-28' }), // today's digest was at 08:00: kept
        task(6, { date: '2026-11-27', time: '23:00' }), // 11 h late: kept
        task(9, { date: '2026-11-27', time: '09:00' }), // 25 h late: dropped
        task(10, { date: '2026-11-27' }), // yesterday's digest, 26 h late: dropped
        task(7, { date: '2026-12-28', time: '09:00' }), // +30 d: in
        task(8, { date: '2026-12-29', time: '09:00' }), // +31 d: out
      ],
      NOW,
      { zone: NY },
    );
    expect(out.map((i) => i.key)).toEqual([k(6), 'dg_2026-11-28', k(3), k(4), k(7)]);
  });

  it('cap: upcoming items win over late ones; the most recent late ones fill what is left', () => {
    const at = (min: number) => {
      const p = NY.parts(NOW + min * 60_000);
      const two = (n: number) => String(n).padStart(2, '0');
      return { date: `${p.y}-${two(p.mo)}-${two(p.d)}`, time: `${two(p.h)}:${two(p.mi)}` };
    };
    const up = (n: number) => Array.from({ length: n }, (_, i) => task(1000 + i, at(10 + i * 5)));
    const late = (n: number) => Array.from({ length: n }, (_, i) => task(2000 + i, at(-(10 + i * 5))));
    expect(toArmItems([...late(5), ...up(210)], NOW, { zone: NY }).some((i) => i.at <= NOW)).toBe(false);
    const mixed = toArmItems([...late(20), ...up(190)], NOW, { zone: NY });
    expect(mixed).toHaveLength(MAX_ARMED);
    expect(mixed.filter((i) => i.at <= NOW).map((i) => i.key).sort()).toEqual(late(10).map((i) => i.key).sort());
    for (let i = 1; i < mixed.length; i++) expect(mixed[i].at).toBeGreaterThanOrEqual(mixed[i - 1].at);
  });

  it('every: is not acted on (K19): armed once, for its written date', () => {
    const out = toArmItems([task(1, { date: '2026-12-01', time: '09:00', every: 'tue,fri' })], NOW, { zone: NY });
    expect(out).toHaveLength(1);
    expect(out[0].at).toBe(utc(2026, 12, 1, 14));
  });

  it('cap: at most 200, the nearest first', () => {
    const items: TaskItem[] = [];
    for (let i = 0; i < 260; i++) {
      // 260 reminders spread over the next ~27 days, shuffled.
      const minutes = ((i * 7919) % 260) * 150 + 60;
      const p = NY.parts(NOW + minutes * 60_000);
      const two = (n: number) => String(n).padStart(2, '0');
      items.push(task(i + 1, { date: `${p.y}-${two(p.mo)}-${two(p.d)}`, time: `${two(p.h)}:${two(p.mi)}` }));
    }
    const out = toArmItems(items, NOW, { zone: NY });
    expect(out).toHaveLength(MAX_ARMED);
    const all = toArmItems(items, NOW, { cap: 1000, zone: NY });
    expect(all).toHaveLength(260);
    expect(out).toEqual(all.slice(0, MAX_ARMED));
    for (let i = 1; i < out.length; i++) expect(out[i].at).toBeGreaterThanOrEqual(out[i - 1].at);
  });

  it('a long digest is cut at 8 lines + "N more"', () => {
    const items = Array.from({ length: 11 }, (_, i) => task(i + 1, { date: '2026-11-29' }));
    const [d] = toArmItems(items, NOW, { zone: NY });
    expect(d.body.split('\n')).toHaveLength(9);
    expect(d.body.endsWith('+ 3 more')).toBe(true);
  });

  it('the fetch path: open, undated, up to +30 d (no from: the agenda shows old overdue items)', () => {
    expect(tasksPath(NOW, NY)).toBe('/wiki/tasks?open=1&undated=1&to=2026-12-28');
  });
});

describe('agenda groups', () => {
  const NOW = utc(2026, 11, 28, 15); // 10:00 EST Sat 28 Nov

  it('overdue / today / next 7 days / undated; later and done left out', () => {
    const items = [
      task(1, { date: '2026-11-20' }),
      task(2, { date: '2026-11-28', time: '09:00' }), // an hour ago
      task(3, { date: '2026-11-28', time: '18:00' }),
      task(4, { date: '2026-11-28' }),
      task(5, { date: '2026-12-05' }), // +7
      task(6, { date: '2026-12-06' }), // +8: not shown
      task(7, { date: '2026-12-01', time: '08:00' }),
      task(8, { date: '2026-11-30' }),
      task(9),
      task(10, { done: true }),
      task(11, { date: '2026-11-25', time: '07:00' }),
    ];
    const g = groupAgenda(items, NOW, NY);
    expect(g.map((s) => [s.group, s.title, s.items.map((i) => i.key)])).toEqual([
      ['overdue', 'Overdue', [k(1), k(11), k(2)]],
      ['today', 'Today', [k(3), k(4)]],
      ['week', 'Next 7 days', [k(8), k(7), k(5)]],
      ['undated', 'Undated', [k(9)]],
    ]);
    expect(agendaGroup(task(6, { date: '2026-12-06' }), NOW, NY)).toBeNull();
    expect(groupAgenda([], NOW, NY)).toEqual([]);
  });

  it('today is the phone’s calendar day', () => {
    const lateEvening = utc(2026, 11, 29, 4); // 23:00 EST on the 28th
    expect(agendaGroup(task(1, { date: '2026-11-28' }), lateEvening, NY)).toBe('today');
    // Already the 29th in London.
    expect(agendaGroup(task(1, { date: '2026-11-28' }), lateEvening, LONDON)).toBe('overdue');
  });
});

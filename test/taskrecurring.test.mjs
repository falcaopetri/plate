import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plate-taskrec-'));
const tn = path.join(dir, 'tn');
process.env.PLATE_DATA_DIR = path.join(dir, 'data');
fs.mkdirSync(path.join(dir, 'data/workstreams'), { recursive: true });
fs.mkdirSync(tn);
fs.writeFileSync(path.join(dir, 'data/sources.md'), `---\ntasknotes_dir: ${tn}\n---\n`);
fs.writeFileSync(path.join(dir, 'data/workstreams/a.md'), '---\nname: a\nstate: active\nparent:\n---\n');

const pad = (n) => String(n).padStart(2, '0');
const dayStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const compact = (d) => dayStr(d).replace(/-/g, '');
const addD = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const WD = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const todayD = new Date(); todayD.setHours(0, 0, 0, 0);
const today = dayStr(todayD);
const nextWeek = dayStr(addD(todayD, 7));
const tomorrow = dayStr(addD(todayD, 1));
const lastWeek = dayStr(addD(todayD, -7));
const wd = WD[todayD.getDay()];

const taskFile = (name, fm, body = 'body\n') => fs.writeFileSync(path.join(tn, name), `---\n${fm}\n---\n${body}`);
const items = (...list) => fs.writeFileSync(path.join(dir, 'data/items.jsonl'), list.map((i) => JSON.stringify(i)).join('\n') + '\n');
const rec = (over = '') => `title: T\nstatus: open\npriority: normal\ndue: ${today}\nscheduled: ${today}\ndateCreated: ${compact(addD(todayD, -30))}T00:00:00.000Z\ndateModified: x\ntags:\n  - task\nrecurrence: ${over}\ncomplete_instances: []\nskipped_instances: []`;

// a weekly task due today, one instance already done last week
taskFile('W.md', rec(`DTSTART:${compact(addD(todayD, -7))};FREQ=WEEKLY;INTERVAL=1;BYDAY=${wd}`)
  .replace('title: T', 'title: W').replace('complete_instances: []', `complete_instances:\n  - ${lastWeek}`));
items({ id: 'tasknotes:W.md', source: 'tasknotes', title: 'W', state: 'open', recurring: true, workstream: 'a', due: today });
// a daily task due today: done today, it is back tomorrow
taskFile('D.md', rec(`DTSTART:${compact(todayD)};FREQ=DAILY;INTERVAL=1`).replace('title: T', 'title: D'));
items({ id: 'tasknotes:W.md', source: 'tasknotes', title: 'W', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:D.md', source: 'tasknotes', title: 'D', state: 'open', recurring: true, workstream: 'a', due: today });
// a COUNT=1 series: completing its only occurrence ends it
taskFile('E.md', rec(`DTSTART:${compact(todayD)};FREQ=DAILY;COUNT=1`).replace('title: T', 'title: E'));
items({ id: 'tasknotes:W.md', source: 'tasknotes', title: 'W', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:D.md', source: 'tasknotes', title: 'D', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:E.md', source: 'tasknotes', title: 'E', state: 'open', recurring: true, workstream: 'a', due: today });
// an ended series whose scheduled date is not an occurrence anymore
taskFile('X.md', `title: X\nstatus: open\ndue: 2026-06-15\nscheduled: 2026-06-15\ndateCreated: 2020-01-01T00:00:00.000Z\nrecurrence: DTSTART:20200101;FREQ=YEARLY;COUNT=2;BYMONTH=1;BYMONTHDAY=1\ncomplete_instances:\n  - 2020-01-01\n  - 2021-01-01\nskipped_instances: []`);
// completion-anchored: the rule has no DTSTART, completing today re-anchors it and schedules +interval
taskFile('C.md', `title: C\nstatus: open\ndue: ${today}\nscheduled: ${today}\ndateCreated: ${compact(addD(todayD, -30))}T00:00:00.000Z\ndateModified: x\nrecurrence_anchor: completion\nrecurrence: DTSTART:${compact(addD(todayD, -10))};FREQ=DAILY;INTERVAL=3\ncomplete_instances: []\nskipped_instances: []`.replace('title: C', 'title: C'));
// due-only recurring task: no scheduled, due is the occurrence
taskFile('G.md', `title: G\nstatus: open\ndue: ${today}\ndateCreated: ${compact(addD(todayD, -30))}T00:00:00.000Z\ndateModified: x\nrecurrence: DTSTART:${compact(addD(todayD, -7))};FREQ=WEEKLY;INTERVAL=1;BYDAY=${wd}\ncomplete_instances: []\nskipped_instances: []`);
// rule without DTSTART: completing adds it from scheduled
taskFile('H.md', `title: H\nstatus: open\ndue: ${today}\nscheduled: ${today}\ndateCreated: ${compact(addD(todayD, -30))}T00:00:00.000Z\ndateModified: x\nrecurrence: FREQ=WEEKLY;INTERVAL=1;BYDAY=${wd}\ncomplete_instances: []\nskipped_instances: []`);
// unindented (column-0) list items are valid YAML too
taskFile('U.md', `title: U\nstatus: open\ndue: ${today}\nscheduled: ${today}\ndateCreated: x\ndateModified: x\nrecurrence: DTSTART:${compact(addD(todayD, -7))};FREQ=WEEKLY;INTERVAL=1;BYDAY=${wd}\ncomplete_instances:\n- 2026-12-01\nskipped_instances: []`);
// an occurrence moved by Google Calendar sync: refused
taskFile('V.md', `title: V\nstatus: open\ndue: ${today}\nscheduled: ${today}\ndateCreated: x\ndateModified: x\nrecurrence: DTSTART:${compact(addD(todayD, -7))};FREQ=WEEKLY;INTERVAL=1;BYDAY=${wd}\nrecurrence_original_date: ${lastWeek}\ncomplete_instances: []\nskipped_instances: []`);
// due-only with a future due: done acts on that occurrence, not today
taskFile('F.md', `title: F\nstatus: open\ndue: ${nextWeek}\ndateCreated: x\ndateModified: x\nrecurrence: DTSTART:${compact(addD(todayD, -7))};FREQ=WEEKLY;INTERVAL=1;BYDAY=${wd}\ncomplete_instances: []\nskipped_instances: []`);
// due-only overdue: done acts on the overdue occurrence shown, not today
taskFile('O.md', `title: O\nstatus: open\ndue: ${lastWeek}\ndateCreated: x\ndateModified: x\nrecurrence: DTSTART:${compact(addD(todayD, -14))};FREQ=WEEKLY;INTERVAL=1;BYDAY=${wd}\ncomplete_instances: []\nskipped_instances: []`);
// a completion-anchored series already marked done, last instance recorded
taskFile('Z.md', `title: Z\nstatus: done\ndue: ${lastWeek}\nscheduled: ${lastWeek}\ndateCreated: x\ndateModified: x\nrecurrence_anchor: completion\nrecurrence: DTSTART:${compact(addD(todayD, -30))};FREQ=DAILY;UNTIL=${lastWeek.replace(/-/g, '')}\ncomplete_instances:\n  - ${lastWeek}\nskipped_instances: []`);
// an unsupported rule shape: refused
taskFile('Y.md', `title: Y\nstatus: open\ndue: ${today}\nscheduled: ${today}\ndateCreated: x\ndateModified: x\nrecurrence: DTSTART:${compact(addD(todayD, -7))};FREQ=DAILY;BYMONTH=1\ncomplete_instances: []\nskipped_instances: []`);
// recurrence added in Obsidian after the last collect: the cached item does not say recurring yet
taskFile('S.md', rec(`DTSTART:${compact(todayD)};FREQ=DAILY;INTERVAL=1`).replace('title: T', 'title: S'));
// a COUNT series with a missed day: completing the last one goes back to the missed one, then ends
taskFile('M.md', rec(`DTSTART:${compact(addD(todayD, -2))};FREQ=DAILY;COUNT=3`).replace('title: T', 'title: M')
  .replace('complete_instances: []', `complete_instances:\n  - ${dayStr(addD(todayD, -2))}`));
items({ id: 'tasknotes:W.md', source: 'tasknotes', title: 'W', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:D.md', source: 'tasknotes', title: 'D', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:E.md', source: 'tasknotes', title: 'E', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:S.md', source: 'tasknotes', title: 'S', state: 'open', workstream: 'a', due: today },
  { id: 'tasknotes:M.md', source: 'tasknotes', title: 'M', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:X.md', source: 'tasknotes', title: 'X', state: 'open', recurring: true, workstream: 'a', due: '2026-06-15' },
  { id: 'tasknotes:C.md', source: 'tasknotes', title: 'C', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:G.md', source: 'tasknotes', title: 'G', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:H.md', source: 'tasknotes', title: 'H', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:U.md', source: 'tasknotes', title: 'U', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:V.md', source: 'tasknotes', title: 'V', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:F.md', source: 'tasknotes', title: 'F', state: 'open', recurring: true, workstream: 'a', due: nextWeek },
  { id: 'tasknotes:O.md', source: 'tasknotes', title: 'O', state: 'open', recurring: true, workstream: 'a', due: lastWeek },
  { id: 'tasknotes:Z.md', source: 'tasknotes', title: 'Z', state: 'done', recurring: true, workstream: 'a', due: lastWeek },
  { id: 'tasknotes:Y.md', source: 'tasknotes', title: 'Y', state: 'open', recurring: true, workstream: 'a', due: today });

const store = await import('../lib/store.mjs');
const { parseRecurrence, occurrences, recurringInstancePatch } = await import('../lib/taskrecurrence.mjs');
const read = (n) => fs.readFileSync(path.join(tn, n), 'utf8');

test('weekly recurring task: done records the occurrence and schedules the next one', () => {
  const item = store.setTaskDone('tasknotes:W.md', true);
  const txt = read('W.md');
  assert.match(txt, new RegExp(`complete_instances:\\n  - ${lastWeek}\\n  - ${today}`));
  assert.match(txt, new RegExp(`^scheduled: ${nextWeek}$`, 'm'));
  assert.match(txt, new RegExp(`^due: ${nextWeek}$`, 'm'));
  assert.match(txt, /^status: open$/m); // the series stays open
  assert.equal(item.state, 'open');
  assert.equal(item.due, nextWeek); // the plate shows the next occurrence at once
});

test('daily recurring task comes back the next day', () => {
  const item = store.setTaskDone('tasknotes:D.md', true);
  const txt = read('D.md');
  assert.match(txt, new RegExp(`complete_instances:\\n  - ${today}`));
  assert.match(txt, new RegExp(`^scheduled: ${tomorrow}$`, 'm'));
  assert.equal(item.state, 'open');
  assert.equal(item.due, tomorrow);
  assert.equal(store.needsYou(item, today), false);   // quiet for the rest of today
  assert.equal(store.needsYou(item, tomorrow), true); // back tomorrow
});

test('a file that became recurring is not closed whole by a stale item', () => {
  const item = store.setTaskDone('tasknotes:S.md', true);
  assert.match(read('S.md'), /^status: open$/m);
  assert.match(read('S.md'), new RegExp(`complete_instances:\\n  - ${today}`));
  assert.equal(item.recurring, true);
});

test('a COUNT series with a missed day does not stick: it shows the missed one, then ends', () => {
  const missed = dayStr(addD(todayD, -1));
  assert.equal(store.setTaskDone('tasknotes:M.md', true).due, missed);
  const item = store.setTaskDone('tasknotes:M.md', true);
  assert.equal(item.state, 'done');
  assert.match(read('M.md'), /^status: done$/m);
});

test('completing the only occurrence of a COUNT series ends it, reopen brings it back', () => {
  const item = store.setTaskDone('tasknotes:E.md', true);
  const txt = read('E.md');
  assert.match(txt, new RegExp(`complete_instances:\\n  - ${today}`));
  assert.match(txt, /^status: done$/m);
  assert.equal(item.state, 'done');
  const back = store.setTaskDone('tasknotes:E.md', false);
  const txt2 = read('E.md');
  assert.match(txt2, /^complete_instances: \[\]$/m);
  assert.match(txt2, /^status: open$/m);
  assert.match(txt2, new RegExp(`^scheduled: ${today}$`, 'm'));
  assert.equal(back.state, 'open');
});

test('a date with no occurrence of the series is refused', () => {
  const before = read('X.md');
  assert.throws(() => store.setTaskDone('tasknotes:X.md', true), /no occurrence/);
  assert.equal(read('X.md'), before);
});

test('completion-anchored task re-anchors DTSTART and advances by the interval', () => {
  const in3 = dayStr(addD(todayD, 3));
  const item = store.setTaskDone('tasknotes:C.md', true);
  const txt = read('C.md');
  assert.match(txt, new RegExp(`complete_instances:\\n  - ${today}`));
  assert.match(txt, new RegExp(`recurrence: DTSTART:${compact(todayD)};FREQ=DAILY;INTERVAL=3`));
  assert.match(txt, new RegExp(`^scheduled: ${in3}$`, 'm'));
  assert.equal(item.due, in3);
});

test('a due-only recurring task moves due to the next occurrence', () => {
  const item = store.setTaskDone('tasknotes:G.md', true);
  const txt = read('G.md');
  assert.match(txt, new RegExp(`^scheduled: ${nextWeek}$`, 'm'));
  assert.match(txt, new RegExp(`^due: ${nextWeek}$`, 'm'));
  assert.equal(item.due, nextWeek);
});

test('a rule without DTSTART gains one on completion', () => {
  store.setTaskDone('tasknotes:H.md', true);
  const txt = read('H.md');
  assert.match(txt, new RegExp(`recurrence: DTSTART:${compact(todayD)};FREQ=WEEKLY`));
  assert.match(txt, new RegExp(`^scheduled: ${nextWeek}$`, 'm'));
});

test('unindented list items are consumed, not duplicated', () => {
  store.setTaskDone('tasknotes:U.md', true);
  const txt = read('U.md');
  assert.match(txt, new RegExp(`complete_instances:\\n  - 2026-12-01\\n  - ${today}`));
  assert.doesNotMatch(txt, /^- /m); // no stray column-0 item left behind
});

test('a Google-Calendar-moved occurrence is refused', () => {
  assert.throws(() => store.setTaskDone('tasknotes:V.md', true), /rescheduled occurrence/);
});

test('due-only with a future due records that occurrence', () => {
  const in2 = dayStr(addD(todayD, 14)); // next week's Saturday + 7
  store.setTaskDone('tasknotes:F.md', true);
  const txt = read('F.md');
  assert.match(txt, new RegExp(`complete_instances:\\n  - ${nextWeek}`));
  assert.match(txt, new RegExp(`^scheduled: ${in2}$`, 'm'));
});

test('due-only overdue records the overdue occurrence, not today', () => {
  store.setTaskDone('tasknotes:O.md', true);
  const txt = read('O.md');
  assert.match(txt, new RegExp(`complete_instances:\\n  - ${lastWeek}`));
  assert.doesNotMatch(txt, new RegExp(`complete_instances:\\n  - ${today}`));
  // today is itself an occurrence of the same weekly series: it stays the next one to do
  assert.match(txt, new RegExp(`^scheduled: ${today}$`, 'm'));
  assert.match(txt, new RegExp(`^due: ${today}$`, 'm'));
});

test('reopening a done completion-anchored series removes the last recorded instance', () => {
  store.setTaskDone('tasknotes:Z.md', false);
  const txt = read('Z.md');
  // the recorded occurrence is gone (removing "today" instead would leave lastWeek in the list)
  assert.match(txt, /^complete_instances: \[\]$/m);
});

test('an unsupported rule shape is refused with a clear error', () => {
  assert.throws(() => store.setTaskDone('tasknotes:Y.md', true), /unsupported recurrence rule/);
});

test('the collector keeps a done recurring item open on its next occurrence', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  await promisify(execFile)(process.execPath, [path.resolve('collectors/tasknotes.mjs'), '--dir', tn],
    { env: { ...process.env, PLATE_DATA_DIR: path.join(dir, 'data') } });
  const d = store.readItems().find((i) => i.id === 'tasknotes:D.md');
  assert.equal(d.state, 'open');       // the series stays open
  assert.equal(d.due, tomorrow);       // and shows the next occurrence, not today
  assert.equal(d.recurring, true);
});

test('a bounded series already over by date walks every missed day, then closes', () => {
  let task = { status: 'open', scheduled: '2026-12-15', recurrence: 'DTSTART:20261215;FREQ=DAILY;COUNT=3', complete_instances: [], skipped_instances: [] };
  for (const expected of ['2026-12-16', '2026-12-17', '2026-12-17']) {
    task = { ...task, ...recurringInstancePatch(task, true, '2026-12-20').fm };
    assert.equal(task.scheduled, expected);
  }
  assert.deepEqual(task.complete_instances, ['2026-12-15', '2026-12-16', '2026-12-17']);
  assert.equal(task.status, 'done');
});

test('rrule subset: monthly BYMONTHDAY skips short months, weekly interval holds', () => {
  assert.deepEqual(occurrences(parseRecurrence('DTSTART:20261130;FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=30'), '2026-11-01', '2027-03-31'),
    ['2026-11-30', '2026-12-30', '2027-01-30', '2027-03-30']); // no 2027-02-30
  const w = parseRecurrence('DTSTART:20261114;FREQ=WEEKLY;INTERVAL=2;BYDAY=SA');
  assert.deepEqual(occurrences(w, '2026-11-14', '2026-12-31'), ['2026-11-14', '2026-11-28', '2026-12-12', '2026-12-26']);
  assert.deepEqual(occurrences(parseRecurrence('DTSTART:20261214;FREQ=YEARLY;INTERVAL=1;BYMONTH=12;BYMONTHDAY=14'), '2026-01-01', '2028-12-31'),
    ['2026-12-14', '2027-12-14', '2028-12-14']);
  // BYSETPOS: last Friday of the month (the plugin's "last Friday" preset)
  const lf = parseRecurrence('DTSTART:20260130;FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1');
  assert.deepEqual(occurrences(lf, '2026-12-01', '2027-02-28'), ['2026-12-25', '2027-01-29', '2027-02-26']);
  // negative BYMONTHDAY = counted from the month's end
  assert.deepEqual(occurrences(parseRecurrence('DTSTART:20260131;FREQ=MONTHLY;BYMONTHDAY=-1'), '2026-02-01', '2026-04-30'),
    ['2026-02-28', '2026-03-31', '2026-04-30']);
});

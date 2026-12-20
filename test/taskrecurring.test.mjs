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
items({ id: 'tasknotes:W.md', source: 'tasknotes', title: 'W', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:D.md', source: 'tasknotes', title: 'D', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:E.md', source: 'tasknotes', title: 'E', state: 'open', recurring: true, workstream: 'a', due: today },
  { id: 'tasknotes:X.md', source: 'tasknotes', title: 'X', state: 'open', recurring: true, workstream: 'a', due: '2026-06-15' });

const store = await import('../lib/store.mjs');
const { parseRecurrence, occurrences } = await import('../lib/taskrecurrence.mjs');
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

test('rrule subset: monthly BYMONTHDAY skips short months, weekly interval holds', () => {
  assert.deepEqual(occurrences(parseRecurrence('DTSTART:20261130;FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=30'), '2026-11-01', '2027-03-31'),
    ['2026-11-30', '2026-12-30', '2027-01-30', '2027-03-30']); // no 2027-02-30
  const w = parseRecurrence('DTSTART:20261114;FREQ=WEEKLY;INTERVAL=2;BYDAY=SA');
  assert.deepEqual(occurrences(w, '2026-11-14', '2026-12-31'), ['2026-11-14', '2026-11-28', '2026-12-12', '2026-12-26']);
  assert.deepEqual(occurrences(parseRecurrence('DTSTART:20261214;FREQ=YEARLY;INTERVAL=1;BYMONTH=12;BYMONTHDAY=14'), '2026-01-01', '2028-12-31'),
    ['2026-12-14', '2027-12-14', '2028-12-14']);
});

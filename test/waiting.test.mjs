// waiting_days + finished-ticket sessions in needsYou, and the waitingSince stamp upsert keeps on state transitions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plate-wait-'));
process.env.PLATE_DATA_DIR = dir;
process.env.PLATE_CACHE_DIR = path.join(dir, 'cache');
fs.mkdirSync(path.join(dir, 'workstreams'));
fs.writeFileSync(path.join(dir, 'sources.md'), '---\n---\n');
const store = await import('../lib/store.mjs');
const { upsert } = await import('../lib/upsert.mjs');

const daysAgo = (n) => new Date(Date.now() - n * 864e5).toISOString();
const sess = (o) => ({ source: 'session', state: 'waiting', ...o });
const pr = (o) => ({ source: 'github', kind: 'pr', url: 'https://github.com/o/r/pull/3', state: 'open', ...o });

test('a session waiting longer than waiting_days stops needing you; a fresh one still does', () => {
  const ctx = { waitingDays: 7 };
  assert.ok(store.needsYou(sess({ lastActivity: daysAgo(1) }), undefined, ctx));
  assert.ok(!store.needsYou(sess({ lastActivity: daysAgo(9) }), undefined, ctx), '9 days waiting > 7');
  assert.ok(!store.needsYou(sess({ waitingSince: daysAgo(9), lastActivity: daysAgo(1) }), undefined, ctx), 'waitingSince wins over a newer lastActivity');
  assert.ok(store.needsYou(sess({ turn: 'me', state: 'idle', lastActivity: daysAgo(1) }), undefined, ctx));
  assert.ok(!store.needsYou(sess({ state: 'done', lastActivity: daysAgo(1) }), undefined, ctx), 'done never needs you');
  // no date at all: cannot prove it is old, so it still counts
  assert.ok(store.needsYou(sess({}), undefined, ctx));
});

test('waiting_days comes from sources.md (default 7)', () => {
  assert.equal(store.waitingDays(), 7);
  fs.writeFileSync(path.join(dir, 'sources.md'), '---\nwaiting_days: 2\n---\n');
  assert.equal(store.waitingDays(), 2);
  assert.ok(!store.needsYou(sess({ lastActivity: daysAgo(3) })));
  assert.ok(store.needsYou(sess({ lastActivity: daysAgo(1) })));
});

test('a session anchored to a merged or closed ticket leaves Needs you by itself', () => {
  const url = 'https://github.com/o/r/pull/3';
  const byUrl = new Map([[url, pr({ state: 'done', status: 'Merged' })]]);
  const ctx = { waitingDays: 7, byUrl };
  assert.ok(!store.needsYou(sess({ anchor: url, lastActivity: daysAgo(0) }), undefined, ctx), 'merged PR');
  byUrl.set(url, pr({ state: 'open', ghState: 'closed' }));
  assert.ok(!store.needsYou(sess({ anchor: url, lastActivity: daysAgo(0) }), undefined, ctx), 'closed PR');
  byUrl.set(url, pr({ state: 'open' }));
  assert.ok(store.needsYou(sess({ anchor: url, lastActivity: daysAgo(0) }), undefined, ctx), 'open PR still asks');
  assert.ok(!store.needsYou(sess({ anchor: url, lastActivity: daysAgo(0) }), undefined, { ...ctx, byUrl: new Map([[url, pr({ state: 'gone' })]]) }), 'gone ticket counts as finished (a merged PR left every source)');
  assert.ok(store.needsYou(sess({ anchor: 'https://github.com/o/r/pull/9', lastActivity: daysAgo(0) }), undefined, ctx), 'unknown anchor keeps asking');
  // a board Status is free text: only the collector's own done words count, not e.g. "Not closed"
  const odd = new Map([[url, pr({ state: 'open', status: 'Not closed' })]]);
  assert.ok(store.needsYou(sess({ anchor: url, lastActivity: daysAgo(0) }), undefined, { ...ctx, byUrl: odd }), 'free-text Status does not finish it');
});

test('upsert stamps waitingSince on the way into waiting and clears it on the way out', () => {
  const run = (state, extra = {}) => upsert('session', [{ id: 's:x', source: 'session', kind: 'session', title: 'x', state, tool: 'devin', ...extra }], { owns: () => true });
  run('idle');
  let it = store.readItems().find((i) => i.id === 's:x');
  assert.equal(it.waitingSince, undefined);
  run('waiting');
  it = store.readItems().find((i) => i.id === 's:x');
  assert.ok(it.waitingSince, 'stamped');
  const first = it.waitingSince;
  run('waiting'); // still waiting: the stamp does not move
  assert.equal(store.readItems().find((i) => i.id === 's:x').waitingSince, first);
  run('idle');
  assert.equal(store.readItems().find((i) => i.id === 's:x').waitingSince, undefined, 'cleared');
});

test('a session first collected already waiting gets waitingSince from its lastActivity (or now)', () => {
  const old = daysAgo(10);
  upsert('session', [{ id: 's:y', source: 'session', kind: 'session', title: 'y', state: 'waiting', tool: 'devin', lastActivity: old }], { owns: () => true });
  const it = store.readItems().find((i) => i.id === 's:y');
  assert.equal(it.waitingSince, old, 'stamped with the session\'s own last activity, so a long-waiting one is already stale');
  upsert('session', [{ id: 's:z', source: 'session', kind: 'session', title: 'z', state: 'waiting', tool: 'claude' }], { owns: () => true });
  assert.ok(store.readItems().find((i) => i.id === 's:z').waitingSince, 'no lastActivity: stamped now');
});

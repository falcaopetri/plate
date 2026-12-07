import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plate-kanban-'));
process.env.PLATE_DATA_DIR = dir;
fs.mkdirSync(path.join(dir, 'workstreams'), { recursive: true });
fs.writeFileSync(path.join(dir, 'sources.md'), '---\ndoing_limit: 1\n---\n');
const ws = (slug, parent = '', extra = '') => fs.writeFileSync(path.join(dir, `workstreams/${slug}.md`), `---\nname: ${slug}\nstate: active\nparent:${parent ? ' ' + parent : ''}\n${extra}---\n`);
ws('home'); ws('area', 'home'); ws('proj', 'area');
fs.writeFileSync(path.join(dir, 'items.jsonl'), [
  { id: 'x', source: 'todoist', state: 'open', workstream: 'proj', title: 'x' },
  { id: 'y', source: 'note', state: 'open', workstream: null, title: 'y' },
  { id: 'z', source: 'todoist', state: 'done', workstream: 'proj', title: 'z', updated: new Date().toISOString() },
].map((i) => JSON.stringify(i)).join('\n') + '\n');
const store = await import('../lib/store.mjs');
const kanban = await import('../lib/kanban.mjs');

test('kanban moves cards between next, waiting and done', () => {
  assert.deepEqual(kanban.kanbanMove('item', 'y', 'next'), { col: 'next' });
  assert.deepEqual(kanban.kanbanMove('ws', 'area', 'waiting'), { col: 'waiting' });
  const done = kanban.kanbanMove('ws', 'proj', 'done');
  assert.equal(done.col, 'done');
  assert.ok(kanban.readKanban().find((c) => c.ref === 'proj').doneAt);
  assert.throws(() => kanban.kanbanMove('item', 'y', 'sideways'), /col must be/);
});

test('doing keeps its slots and notes; a child of a doing workstream rides inside without a slot', () => {
  assert.deepEqual(kanban.kanbanMove('ws', 'area', 'doing', 'stopped at the plan'), { col: 'doing' });
  assert.equal(store.readDoing().length, 1);
  assert.equal(store.readDoing()[0].note, 'stopped at the plan');
  // x lives under proj -> area; pulling it into doing nests it inside area instead of taking the only slot
  assert.deepEqual(kanban.kanbanMove('item', 'x', 'doing'), { col: 'doing', inside: 'area' });
  assert.equal(store.readDoing().length, 1);
  assert.equal(kanban.readKanban().find((c) => c.ref === 'x').inside, true);
  kanban.kanbanNote('item', 'x', 'picked up the child');
  assert.equal(kanban.readKanban().find((c) => c.ref === 'x').note, 'picked up the child');
});

test('a doing slot under a doing parent folds into the inside card', () => {
  fs.writeFileSync(path.join(dir, 'doing.json'), JSON.stringify([
    { type: 'ws', ref: 'area', since: '2026-01-01T00:00:00.000Z' },
    { type: 'item', ref: 'x', since: '2026-01-01T00:00:00.000Z', note: 'own slot' },
  ]));
  assert.deepEqual(kanban.kanbanMove('item', 'x', 'doing'), { col: 'doing', inside: 'area' });
  const doing = store.readDoing();
  assert.equal(doing.length, 1);
  assert.equal(doing[0].ref, 'area');
  assert.equal(kanban.readKanban().find((c) => c.ref === 'x').inside, true);
});

test('a full Fazendo falls back to Próximo instead of refusing the pull', () => {
  const r = kanban.kanbanMove('item', 'y', 'doing');
  assert.equal(r.col, 'next');
  assert.equal(r.fallback, 'doing-full');
  assert.equal(store.readDoing().length, 1);
});

test('workstream kind and due are explicit frontmatter fields', () => {
  store.updateWorkstream('proj', { kind: 'project', due: '2026-12-10' });
  const w = store.readWorkstreams().find((x) => x.slug === 'proj');
  assert.equal(w.kind, 'project');
  assert.equal(w.due, '2026-12-10');
  assert.throws(() => store.updateWorkstream('proj', { kind: 'bucket' }), /kind must be/);
  assert.throws(() => store.updateWorkstream('proj', { due: 'Friday' }), /YYYY-MM-DD/);
  assert.throws(() => store.updateWorkstream('proj', { due: '2026-13-40' }), /YYYY-MM-DD/);
});

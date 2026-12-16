// `issue:` epic anchors in applyRules: an Inbox item whose live parent chain (resolved through `gh api graphql`)
// reaches an epic workstream moves there — the same routing the collector gives items at creation.
// Real store code against the stub `gh` (test/gh-stub.mjs) and a scratch data dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EPIC = 'https://github.com/o/r/issues/5';
const U = (n, kind = 'issues') => `https://github.com/o/r/${kind}/${n}`;
const ghref = (id, url, extra = {}) => ({ id, source: 'ghref', kind: url.includes('/pull/') ? 'pr' : 'issue', url, title: id, state: 'open', workstream: null, created: '2026-01-01T00:00:00Z', updated: '2026-01-01T00:00:00Z', ...extra });
// what the stub returns for `resource(url:)`: the node the GraphQL fragments would give (parent chain / closing issues)
const issueNode = (url, parent = null) => ({ id: `I_${url.split('/').pop()}`, url, number: Number(url.split('/').pop()), title: url, state: 'OPEN', repository: { nameWithOwner: 'o/r' }, parent });

function setup({ anchors = ['issue:o/r#5'], items = [], known = {}, ...fx }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plate-epic-'));
  fs.mkdirSync(path.join(dir, 'workstreams'));
  fs.writeFileSync(path.join(dir, 'workstreams/epic.md'), `---\nname: Epic\nstate: active\nparent:\ngithub: [${anchors.map((a) => JSON.stringify(a)).join(', ')}]\n---\n`);
  fs.writeFileSync(path.join(dir, 'sources.md'), '---\n---\n');
  fs.writeFileSync(path.join(dir, 'items.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + (items.length ? '\n' : ''));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '');
  fs.writeFileSync(path.join(dir, 'fx.json'), JSON.stringify({ known, ...fx }));
  process.env.PLATE_DATA_DIR = dir;
  process.env.PLATE_GH_BIN = path.join(root, 'test/gh-stub.mjs');
  process.env.STUB_GH = path.join(dir, 'fx.json');
  process.env.STUB_GH_LOG = path.join(dir, 'gh.log');
  return dir;
}
const freshStore = () => import(`../lib/store.mjs?d=${Date.now()}${Math.random()}`);
const read = (dir) => fs.readFileSync(path.join(dir, 'items.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const ghCalls = (dir) => { try { return fs.readFileSync(path.join(dir, 'gh.log'), 'utf8').trim().split('\n').length; } catch { return 0; } };

test('an Inbox sub-issue moves to the epic workstream; unrelated and classified items stay', async () => {
  const dir = setup({
    items: [
      ghref('i1', U(9)),
      ghref('i2', U(8)),
      ghref('i3', U(7), { workstream: 'other' }),
    ],
    known: {
      [U(9)]: issueNode(U(9), { url: U(6), parent: { url: EPIC } }), // grandchild of the epic
      [U(8)]: issueNode(U(8), { url: 'https://github.com/o/r/issues/4' }), // different chain
      [U(7)]: issueNode(U(7), { url: EPIC }), // would match, but it already has a workstream
    },
  });
  const store = await freshStore();
  assert.equal(await store.applyRules(), 1);
  const by = Object.fromEntries(read(dir).map((i) => [i.id, i.workstream]));
  assert.equal(by.i1, 'epic');
  assert.equal(by.i2, null);
  assert.equal(by.i3, 'other');
});

test('a PR closing a sub-issue of the epic routes there too', async () => {
  const dir = setup({
    items: [ghref('p1', U(3, 'pull'))],
    known: { [U(3, 'pull')]: { id: 'PR_3', url: U(3, 'pull'), number: 3, title: 'pr', state: 'OPEN', isDraft: false, repository: { nameWithOwner: 'o/r' }, closingIssuesReferences: { nodes: [issueNode(U(8), { url: EPIC })] } } },
  });
  const store = await freshStore();
  assert.equal(await store.applyRules(), 1);
  assert.equal(read(dir)[0].workstream, 'epic');
});

test('checked items are not re-fetched for a day; a new epic anchor re-checks them', async () => {
  const dir = setup({
    items: [ghref('i1', U(9))],
    known: { [U(9)]: issueNode(U(9), { url: EPIC }) },
  });
  const store = await freshStore();
  await store.applyRules();
  assert.equal(ghCalls(dir), 1);
  await store.applyRules();
  assert.equal(ghCalls(dir), 1, 'epicChecked stamp skips the second lookup');
  // the item kept its epicChecked but lost its workstream (e.g. moved back to the Inbox): still fresh, no new call
  const items = read(dir); delete items[0].workstream; fs.writeFileSync(path.join(dir, 'items.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');
  await store.applyRules();
  assert.equal(ghCalls(dir), 1);
});

test('gh exits non-zero on a partial error: the data on stdout is still used', async () => {
  const dir = setup({
    items: [ghref('i1', U(9)), ghref('i2', U(8))],
    known: { [U(9)]: issueNode(U(9), { url: EPIC }), [U(8)]: issueNode(U(8), { url: 'https://github.com/o/r/issues/4' }) },
    partialError: true,
  });
  const store = await freshStore();
  assert.equal(await store.applyRules(), 1, 'the resolvable item still routes');
  const by = Object.fromEntries(read(dir).map((i) => [i.id, i.workstream]));
  assert.equal(by.i1, 'epic');
  assert.equal(by.i2, null);
  assert.ok(read(dir).every((i) => i.epicChecked), 'both stamped checked despite the non-zero exit');
});

test('a gh failure routes nothing, stamps nothing, and backs off for 5 minutes', async () => {
  const dir = setup({ items: [ghref('i1', U(9))], known: {}, fail: true });
  const store = await freshStore();
  assert.equal(await store.applyRules(), 0);
  assert.equal(read(dir)[0].workstream, null);
  assert.equal(read(dir)[0].epicChecked, undefined, 'not stamped: retried after the backoff');
  assert.equal(ghCalls(dir), 1);
  await store.applyRules();
  assert.equal(ghCalls(dir), 1, 'backoff: no second gh call within 5 minutes');
});

test('more than 25 candidates split into chunks; a failure in a later chunk keeps the earlier hits', async () => {
  const items = Array.from({ length: 30 }, (_, n) => ghref(`i${n + 1}`, U(n + 1)));
  const known = Object.fromEntries(items.map((i) => [i.url, issueNode(i.url, { url: EPIC })]));
  const dir = setup({ items, known, failOn: '/issues/30' }); // the last item sits in the second chunk
  const store = await freshStore();
  assert.equal(await store.applyRules(), 25, 'chunk 1 routed, chunk 2 failed');
  assert.equal(ghCalls(dir), 2);
  const by = Object.fromEntries(read(dir).map((i) => [i.id, i.workstream]));
  assert.equal(by.i25, 'epic');
  assert.equal(by.i30, null);
  assert.equal(read(dir).find((i) => i.id === 'i30').epicChecked, undefined, 'failed chunk not stamped');
  await store.applyRules();
  assert.equal(ghCalls(dir), 2, 'backoff after the chunk failure');
});

test('a write landing while the gh lookup is in flight survives applyRules', async () => {
  const dir = setup({
    items: [ghref('i1', U(9)), ghref('i2', U(8))],
    known: { [U(9)]: issueNode(U(9), { url: EPIC }), [U(8)]: issueNode(U(8), { url: 'https://github.com/o/r/issues/4' }) },
    delay: 800,
  });
  const store = await freshStore();
  const p = store.applyRules();
  await new Promise((r) => setTimeout(r, 300)); // mid-lookup: a collector/drag write lands
  const items = read(dir); items.find((i) => i.id === 'i2').title = 'edited mid-flight';
  fs.writeFileSync(path.join(dir, 'items.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');
  assert.equal(await p, 1);
  const after = read(dir);
  assert.equal(after.find((i) => i.id === 'i2').title, 'edited mid-flight', 'the fresh read kept the mid-flight write');
  assert.equal(after.find((i) => i.id === 'i1').workstream, 'epic');
});

test('epic anchor matching is case-insensitive', async () => {
  const dir = setup({ items: [ghref('i1', U(9))], known: { [U(9)]: issueNode(U(9), { url: 'https://github.com/O/R/issues/5' }) } });
  const store = await freshStore();
  assert.equal(await store.applyRules(), 1);
  assert.equal(read(dir)[0].workstream, 'epic');
});

test('an explicit empty result (lookup failed or skipped) never calls gh under the lock', async () => {
  const dir = setup({ items: [ghref('i1', U(9))], known: { [U(9)]: issueNode(U(9), { url: EPIC }) } });
  const store = await freshStore();
  for (const e of [store.EPIC_NONE, null]) {
    assert.equal(await store.applyRules(e), 0);
    assert.equal(read(dir)[0].workstream, null);
  }
  assert.equal(ghCalls(dir), 0);
});

test('no issue: anchors means no gh call at all', async () => {
  const dir = setup({ anchors: ['repo:o/r'], items: [ghref('i1', U(9))], known: { [U(9)]: issueNode(U(9), { url: EPIC }) } });
  const store = await freshStore();
  assert.equal(await store.applyRules(), 0);
  assert.equal(ghCalls(dir), 0);
});

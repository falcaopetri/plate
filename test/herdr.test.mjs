// `herdr: on`: a Devin run opens in the Herdr app, one space per workstream, one tab per session; unreachable Herdr = headless run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plate-herdr-'));
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plate-work-')));
const PR1 = 'https://github.com/o/r/pull/1', PR2 = 'https://github.com/o/r/pull/2', PR3 = 'https://github.com/o/r/pull/3';
fs.mkdirSync(path.join(dir, 'workstreams'));
fs.writeFileSync(path.join(dir, 'workstreams/proj.md'), '---\nname: My Project\nstate: active\nparent:\n---\n');
fs.writeFileSync(path.join(dir, 'sources.md'), `---\ndevin_review_dir: ${work}\nherdr: on\n---\n`);
fs.writeFileSync(path.join(dir, 'items.jsonl'), [PR1, PR2, PR3].map((url, n) => JSON.stringify({ id: `gh:${n + 1}`, source: 'github', kind: 'pr', url, title: `PR ${n + 1}`, state: 'open', workstream: n < 2 ? 'proj' : null })).join('\n') + '\n');
fs.writeFileSync(path.join(dir, 'events.jsonl'), '');
const db = path.join(dir, 'sessions.db');
const sdb = new DatabaseSync(db);
sdb.exec('CREATE TABLE sessions (id TEXT, title TEXT, working_directory TEXT, backend_type TEXT, model TEXT, created_at INT, last_activity_at INT, hidden INT, main_chain_id TEXT); CREATE TABLE message_nodes (session_id TEXT, node_id TEXT, chat_message TEXT);');
const addSession = (id) => { const now = Math.floor(Date.now() / 1000); sdb.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,0,?)').run(id, 'Greeting', work, 'local', 'm', now, now, 'n1'); sdb.prepare('INSERT INTO message_nodes VALUES (?,?,?)').run(id, 'n1', JSON.stringify({ role: 'assistant', content: 'hi' })); };
// fake herdr-app: `ls` reads the spaces it was told about, `do space.new|tab.new <json>` appends to a call log
const calls = path.join(dir, 'calls.jsonl'), spaces = path.join(dir, 'spaces.json');
fs.writeFileSync(spaces, '[]');
const fake = path.join(dir, 'herdr-app');
fs.writeFileSync(fake, `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
const sp = JSON.parse(fs.readFileSync(${JSON.stringify(spaces)}, 'utf8'));
if (a[0] === 'ls') { console.log(JSON.stringify({ spaces: sp })); process.exit(0); }
const body = JSON.parse(a[2]);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ cmd: a[1], ...body }) + '\\n');
if (a[1] === 'space.new') { sp.push({ id: 'sp' + sp.length, name: body.name, machine: null, tabs: [] }); fs.writeFileSync(${JSON.stringify(spaces)}, JSON.stringify(sp)); console.log(JSON.stringify({ space: 'sp' + (sp.length - 1), tab: 'tb', terminal: 't1' })); }
else console.log(JSON.stringify(body.mod === 'chat' ? { space: body.space, tab: 'tb2' } : { space: body.space, tab: 'tb2', terminal: 't2' })); // a chat tab: no terminal in the reply
`);
fs.chmodSync(fake, 0o755);
// fake herdr-chat-host: logs its argv (inspect --wait, then send is the first message to a chat)
const hcLog = path.join(dir, 'chat-host.jsonl'), hcFake = path.join(dir, 'herdr-chat-host');
fs.writeFileSync(hcFake, `#!/usr/bin/env node\nimport fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(hcLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
fs.chmodSync(hcFake, 0o755);
const hcCalls = () => (fs.existsSync(hcLog) ? fs.readFileSync(hcLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const claudeRoot = path.join(dir, 'claude-projects');
process.env.CLAUDE_PROJECTS_DIR = claudeRoot;
const chatState = path.join(dir, 'chat-state');
process.env.PLATE_CHAT_STATE = chatState;
const waitFor = async (pred) => { for (let n = 0; n < 60 && !pred(); n++) await sleep(100); };
const bin = path.join(dir, 'devin-fake.mjs');
fs.writeFileSync(bin, '#!/usr/bin/env node\nprocess.exit(0);\n');
fs.chmodSync(bin, 0o755);
Object.assign(process.env, { PLATE_CHAT_HOST: hcFake, PLATE_DATA_DIR: dir, DEVIN_SESSIONS_DB: db, DEVIN_DESKTOP_STATE: path.join(dir, 'none.vscdb'), DEVIN_BIN: bin, HERDR_APP_BIN: fake, PLATE_NO_SCHEDULE: '1', PLATE_CACHE_DIR: path.join(dir, 'cache') });
const { startReview, runs } = await import('../lib/devinrun.mjs');
const { readItems } = await import('../lib/store.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logged = () => fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('two sessions of one workstream: a space named like it, then a second tab in the same space', async () => {
  startReview(PR1);
  for (let n = 0; n < 300 && !runs[PR1].herdr; n++) await sleep(100);
  assert.equal(runs[PR1].herdr.space, 'My Project');
  let c = logged();
  // a new space is made like herdr-chat's launcher: the space, a chat tab (herdr-chat, provider devin), then its first tab closed
  assert.deepEqual([c[0].cmd, c[0].name, c[0].folder], ['space.new', 'My Project', work]);
  assert.deepEqual([c[1].cmd, c[1].space, c[1].name, c[1].mod], ['tab.new', 'sp0', 'Review: PR 1', 'chat']);
  assert.match(c[1].props.chat, /^c-[0-9a-f]{8}$/);
  assert.deepEqual(c[1].props, { chat: c[1].props.chat, provider: 'devin', cwd: work });
  assert.deepEqual([c[2].cmd, c[2].id, c[2].confirmed], ['tab.close', 'tb', true]);
  // the review prompt goes to the chat host once it is idle: inspect --wait phase=idle, then send
  await waitFor(() => hcCalls().some((x) => x[0] === 'send'));
  assert.deepEqual(hcCalls(), [['inspect', '--chat', c[1].props.chat, '--state-dir', chatState, '--wait', 'phase=idle', '--timeout', '90'], ['send', '--chat', c[1].props.chat, '--state-dir', chatState, '/code-review ' + PR1]]);
  addSession('s1'); // what the interactive Devin in the tab does
  for (let n = 0; n < 50 && runs[PR1].state === 'running'; n++) await sleep(200);
  assert.equal(runs[PR1].state, 'done');
  assert.equal(runs[PR1].session, 'session:s1');
  assert.equal(readItems().find((i) => i.tool === 'devin').anchor, PR1);

  startReview(PR2);
  for (let n = 0; n < 300 && !runs[PR2].herdr; n++) await sleep(100);
  c = logged();
  assert.equal(c.length, 4); // the second review: one more chat tab in the same space, no new space
  assert.deepEqual([c[3].cmd, c[3].space, c[3].name, c[3].mod], ['tab.new', 'sp0', 'Review: PR 2', 'chat']);
});

test('a ticket without a workstream goes to the shared "Plate" space', async () => {
  startReview(PR3);
  for (let n = 0; n < 300 && !runs[PR3].herdr; n++) await sleep(100);
  assert.equal(runs[PR3].herdr.space, 'Plate');
});

test('Herdr unreachable: the headless run starts instead', async () => {
  process.env.HERDR_APP_BIN = path.join(dir, 'nope');
  const PR4 = 'https://github.com/o/r/pull/4';
  startReview(PR4);
  for (let n = 0; n < 100 && runs[PR4].state === 'running'; n++) await sleep(100);
  assert.equal(runs[PR4].herdr, undefined);
  assert.notEqual(runs[PR4].state, 'running'); // the fake CLI exited 0 at once
});

test('names match case-insensitively; reuseFolder picks the space already open on that folder', async () => {
  process.env.HERDR_APP_BIN = fake;
  fs.writeFileSync(spaces, JSON.stringify([{ id: 'a', name: 'plate', folder: '/x/Plate/', machine: null, tabs: [] }, { id: 'b', name: 'Other', folder: '/y', machine: null, tabs: [] }]));
  const { openChatInHerdr } = await import('../lib/herdr.mjs');
  assert.equal((await openChatInHerdr({ workstream: null, folder: '/x/plate', tab: 't', provider: 'claude', reuseFolder: '/x/plate' })).space, 'plate');
  assert.equal((await openChatInHerdr({ workstream: 'OTHER', folder: '/y', tab: 't', provider: 'devin' })).space, 'Other');
  assert.equal((await openChatInHerdr({ workstream: 'Fresh', folder: '/z', tab: 't', provider: 'claude' })).space, 'Fresh'); // nothing to reuse: made
  await assert.rejects(openChatInHerdr({ workstream: 'X', folder: '/z', tab: 't', provider: 'shell' }), /no chat provider/);
});

test('a session started from Plate: goal as the tab name and props, folder, agent, optional first message', async () => {
  const { createSessionInHerdr } = await import('../lib/herdr.mjs');
  const goal = 'Revisar o PR do carrinho com muita calma e atenção';
  await assert.rejects(createSessionInHerdr({ goal: ' ', cwd: work, agent: 'claude' }), /goal is required/);
  await assert.rejects(createSessionInHerdr({ goal, cwd: work, agent: 'shell' }), /agent must be one of/);
  await assert.rejects(createSessionInHerdr({ goal, cwd: 'relative/dir', agent: 'claude' }), /absolute folder/);
  const aFile = path.join(work, 'a-file.txt'); fs.writeFileSync(aFile, '');
  await assert.rejects(createSessionInHerdr({ goal, cwd: aFile, agent: 'claude' }), /absolute folder/); // a file is no folder
  fs.writeFileSync(calls, ''); fs.writeFileSync(hcLog, '');
  const r = await createSessionInHerdr({ goal, cwd: work, agent: 'claude', prompt: 'oi', workstream: 'Fresh' });
  assert.deepEqual(r, { opened: true, space: 'Fresh', tab: 'Revisar o PR do carrinho com muita calm…', chat: r.chat, firstMessage: 'sending' });
  const tab = logged().find((x) => x.cmd === 'tab.new');
  assert.ok(tab.space); // the existing space named Fresh
  assert.equal(tab.name, r.tab);
  assert.deepEqual(tab.props, { chat: r.chat, provider: 'claude', cwd: work, goal });
  await waitFor(() => hcCalls().some((x) => x[0] === 'send'));
  assert.deepEqual(hcCalls().find((x) => x[0] === 'send'), ['send', '--chat', r.chat, '--state-dir', chatState, 'oi']);
});

test('a session card click resumes a claude or devin session as a chat; other tools are left to their own link', async () => {
  const { openSession } = await import('../lib/herdr.mjs');
  fs.writeFileSync(calls, '');
  assert.equal(await openSession({ key: 'x', tool: 'claude-cowork', cwd: work, title: 'T' }), null);
  // herdr-chat resumes a Claude session from its transcript file, found under the folder's ~/.claude/projects entry
  assert.equal(await openSession({ key: 'claude-nope', tool: 'claude', cwd: work }), null);
  const proj = path.join(claudeRoot, work.replace(/[^A-Za-z0-9]/g, '-')); fs.mkdirSync(proj, { recursive: true });
  const transcript = path.join(proj, 'abc-123.jsonl'); fs.writeFileSync(transcript, '');
  const r = await openSession({ key: 'claude-abc-123', tool: 'claude', cwd: work, title: 'Some session', workstream: 'Fresh' });
  assert.equal(r.how, 'opened');
  const tab = logged().find((x) => x.cmd === 'tab.new');
  assert.deepEqual([tab.name, tab.mod, tab.props.provider, tab.props.session, tab.props.cwd], ['Some session', 'chat', 'claude', transcript, work]);
});

test('herdr_dir: the tab starts there and the session is matched by that folder', async () => {
  process.env.HERDR_APP_BIN = fake;
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plate-hdir-')));
  fs.writeFileSync(path.join(dir, 'sources.md'), `---\ndevin_review_dir: ${work}\nherdr: on\nherdr_dir: ${other}\n---\n`);
  fs.writeFileSync(spaces, '[]'); fs.writeFileSync(calls, '');
  const PR5 = 'https://github.com/o/r/pull/5';
  fs.appendFileSync(path.join(dir, 'items.jsonl'), JSON.stringify({ id: 'gh:5', source: 'github', kind: 'pr', url: PR5, title: 'PR 5', state: 'open', workstream: null }) + '\n');
  startReview(PR5);
  for (let n = 0; n < 300 && !runs[PR5].herdr; n++) await sleep(100);
  assert.equal(logged()[0].folder, other);
  const now = Math.floor(Date.now() / 1000);
  sdb.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,0,?)').run('s5', 'Greeting', other, 'local', 'm', now, now, 'n5');
  sdb.prepare('INSERT INTO message_nodes VALUES (?,?,?)').run('s5', 'n5', JSON.stringify({ role: 'assistant', content: 'hi' }));
  for (let n = 0; n < 50 && runs[PR5].state === 'running'; n++) await sleep(200);
  assert.equal(runs[PR5].session, 'session:s5');
});

test('a run with a model stays headless in Herdr: herdr-chat takes no model yet, the CLI gets --model', async () => {
  fs.writeFileSync(path.join(dir, 'sources.md'), `---\ndevin_review_dir: ${work}\nherdr: on\ndevin_review_model: opus\n---\n`);
  const PR6 = 'https://github.com/o/r/pull/6';
  fs.writeFileSync(calls, '');
  startReview(PR6);
  for (let n = 0; n < 100 && runs[PR6].state === 'running'; n++) await sleep(100);
  assert.equal(runs[PR6].herdr, undefined);
  assert.equal(logged().length, 0); // no Herdr call at all
});

test('a first message the chat host refuses is reported on the run (and kept for its timeout)', async () => {
  const bad = path.join(dir, 'chat-host-bad');
  fs.writeFileSync(bad, '#!/bin/sh\necho "No running host" >&2\nexit 1\n');
  fs.chmodSync(bad, 0o755);
  process.env.PLATE_CHAT_HOST = bad;
  fs.writeFileSync(path.join(dir, 'sources.md'), `---\ndevin_review_dir: ${work}\nherdr: on\n---\n`);
  const PR7 = 'https://github.com/o/r/pull/7';
  fs.writeFileSync(calls, '');
  startReview(PR7);
  await waitFor(() => /not sent/.test(runs[PR7]?.msg || ''));
  assert.match(runs[PR7].msg, /prompt was not sent: No running host/);
  assert.equal(runs[PR7].sendError, 'No running host');
  process.env.PLATE_CHAT_HOST = hcFake;
});

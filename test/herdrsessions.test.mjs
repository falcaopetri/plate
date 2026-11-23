// herdr: routes (`herdr:<space> > slug`) and the session <-> Herdr terminal lookup (process tree + ~/.claude/sessions + Devin session_locks).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plate-hsess-'));
fs.mkdirSync(path.join(dir, 'data/workstreams'), { recursive: true });
fs.writeFileSync(path.join(dir, 'data/sources.md'), '---\nsession_routes:\n  - herdr:My Space > proj\n  - /Users/me/repo > other\n---\n');
const fakeHerdr = path.join(dir, 'herdr-app'), fakeHc = path.join(dir, 'hc'), calls = path.join(dir, 'calls.jsonl');
fs.writeFileSync(fakeHerdr, `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
if (a[0] === 'ls') { console.log(JSON.stringify({ spaces: [{ id: 'sp1', name: 'My Space', machine: null, tabs: [{ id: 'tb1', name: 'work', terminals: [{ terminal: 't1' }, { terminal: 't2' }] }] }] })); process.exit(0); }
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ cmd: a[1], ...JSON.parse(a[2]) }) + '\\n'); console.log('{}');
`);
fs.writeFileSync(fakeHc, `#!/usr/bin/env node
console.log(JSON.stringify({ pid: process.argv[3] === 't1' ? ${process.pid} : 999999 }));
`);
fs.chmodSync(fakeHerdr, 0o755); fs.chmodSync(fakeHc, 0o755);
const claudeDir = path.join(dir, 'claude-sessions'), locks = path.join(dir, 'locks');
fs.mkdirSync(claudeDir); fs.mkdirSync(locks);
fs.writeFileSync(path.join(claudeDir, `${process.pid}.json`), JSON.stringify({ sessionId: 'abc-123' }));
fs.writeFileSync(path.join(locks, 'happy-otter.lock'), String(process.pid));
Object.assign(process.env, { PLATE_DATA_DIR: path.join(dir, 'data'), PLATE_CACHE_DIR: path.join(dir, 'cache'), HERDR_APP_BIN: fakeHerdr, HC_BIN: fakeHc });
const store = await import('../lib/store.mjs');
const herdr = await import('../lib/herdr.mjs');

test('herdr route beats the folder route; case-insensitive; no space = folder route', () => {
  const routes = store.sessionRoutes();
  assert.equal(store.routeSession({ herdrSpace: 'my space', cwd: '/Users/me/repo' }, routes), 'proj');
  assert.equal(store.routeSession({ cwd: '/Users/me/repo/x' }, routes), 'other');
  assert.equal(store.routeSession({ herdrSpace: 'Elsewhere' }, routes), null);
});

test('herdrSessions: a Claude session file and a Devin lock under the terminal pid map to its space/tab', async () => {
  const m = await herdr.herdrSessions({ claudeDir, devinLocks: locks });
  assert.deepEqual(m.get('claude-abc-123'), { space: 'My Space', spaceId: 'sp1', tab: 'work', tabId: 'tb1', terminal: 't1' });
  assert.equal(m.get('happy-otter').space, 'My Space');
  assert.equal(m.size, 2);
});

test('focusSession selects space, tab and pane; an unknown session answers null', async () => {
  process.env.CLAUDE_SESSIONS_DIR = claudeDir; process.env.DEVIN_SESSION_LOCKS = locks;
  assert.equal(await herdr.focusSession('nope'), null);
  assert.equal((await herdr.focusSession('claude-abc-123')).tab, 'work');
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l).cmd), ['space.select', 'tab.select', 'pane.focus']);
});

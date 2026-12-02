import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

// Regression guard for the collector's live pull: a Todoist task closed in Todoist is no longer in the pull (the Inbox filter
// returns open tasks only), so the next run must take it out of the plate. It does not cover the Plate.app token hand-off
// (scripts/app-launch.sh), which only a real launch exercises.
test('todoist: a task closed in Todoist leaves the Inbox on the next live pull', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plate-todo-done-'));
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  let open = [{ id: 'd1', content: 'closed in the app', priority: 1 }, { id: 'd2', content: 'still open', priority: 1 }];
  const srv = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/sections')) return res.end(JSON.stringify({ results: [] }));
    res.end(JSON.stringify({ results: open }));
  });
  await new Promise((ok) => srv.listen(0, ok));
  const env = { ...process.env, PLATE_DATA_DIR: path.join(dir, 'data'), TODOIST_API_TOKEN: 't', TODOIST_API_BASE: `http://127.0.0.1:${srv.address().port}` };
  const run = () => new Promise((ok, no) => { const c = spawn(process.execPath, ['collectors/todoist.mjs'], { env, stdio: 'ignore' }); c.on('exit', (code) => (code ? no(new Error('exit ' + code)) : ok())); });
  const state = (id) => fs.readFileSync(path.join(dir, 'data/items.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((i) => i.id === id)?.state;

  try {
    await run();
    assert.equal(state('todoist:d1'), 'open');
    open = open.filter((t) => t.id !== 'd1'); // closed in Todoist between two runs
    await run();
    assert.equal(state('todoist:d1'), 'gone');
    assert.equal(state('todoist:d2'), 'open');
  } finally {
    srv.close();
  }
});

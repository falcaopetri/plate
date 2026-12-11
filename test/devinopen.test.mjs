// Clicking a Devin session opens it in Herdr (herdr: on) through /api/session/open, from every path: link clicks, the Top 3 strip,
// toasts. The frontend is one inline file, so the real functions are cut out of public/index.html and run with stubs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'index.html'), 'utf8');
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a); assert.ok(a >= 0 && b > a, `cannot find ${from}`); return html.slice(a, b); };
// devinSessionId + openDevin (the function) and openExt (the const arrow) as written in the page
const src = [
  cut('function devinSessionId(href) {', '// Every devin:// open goes through here'),
  cut('async function openDevin(href) {', "document.addEventListener('click', (e) => {"),
  cut('const openExt = (u) =>', '\n'),
].join('\n');

function harness({ herdr = true, opened = true, error } = {}) {
  const calls = { post: [], toast: [], err: [], href: null };
  const sandbox = {
    S: { herdr }, atob, URL, toast: (m) => calls.toast.push(m), toastErr: (m) => calls.err.push(m),
    post: async (u, b) => { calls.post.push([u, b]); if (error) return { opened: false, error }; return opened ? { opened: true, how: 'opened', space: 'Finanças', tab: 'Session' } : { opened: false }; },
    location: { set href(v) { calls.href = v; } }, window: { open: (u) => { calls.windowOpen = u; } },
    ext: (u) => u,
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return { calls, ctx: sandbox };
}
const acp = 'devin://acp/session?sessionId=abc-123&connectorId=devin-cli';
const shell = `devin://app/return/${Buffer.from('/sessions/' + encodeURIComponent('acp/devin-cli/xyz-9')).toString('base64url')}`;

test('a devin:// link is parsed to the session id in both Devin link forms', () => {
  const { ctx } = harness();
  assert.equal(vm.runInContext('devinSessionId(' + JSON.stringify(acp) + ')', ctx), 'abc-123');
  assert.equal(vm.runInContext('devinSessionId(' + JSON.stringify(shell) + ')', ctx), 'xyz-9');
});

test('openDevin with herdr on asks Herdr first and does not touch the Devin link when Herdr opens it', async () => {
  const { calls, ctx } = harness();
  await vm.runInContext(`openDevin(${JSON.stringify(acp)})`, ctx);
  assert.equal(JSON.stringify(calls.post), JSON.stringify([['/api/session/open', { id: 'abc-123' }]]));
  assert.equal(calls.href, null);
  assert.match(calls.toast[0], /Opened in Herdr: Finanças › Session/);
});

test('openDevin falls back to the Devin link when Herdr cannot open it', async () => {
  const { calls, ctx } = harness({ opened: false });
  await vm.runInContext(`openDevin(${JSON.stringify(acp)})`, ctx);
  assert.equal(calls.href, acp);
});

test('a Herdr error is shown, and the link still goes to Devin', async () => {
  const { calls, ctx } = harness({ error: 'herdr-app not found' });
  await vm.runInContext(`openDevin(${JSON.stringify(acp)})`, ctx);
  assert.match(calls.err[0], /herdr-app not found/);
  assert.equal(calls.href, acp);
});

test('a malformed devin:// link does not throw: it goes to Devin as before', async () => {
  const { calls, ctx } = harness();
  await vm.runInContext('openDevin("devin://[bad")', ctx);
  assert.equal(calls.href, 'devin://[bad');
});

test('herdr off: openDevin goes straight to the Devin link, no Herdr call', async () => {
  const { calls, ctx } = harness({ herdr: false });
  await vm.runInContext(`openDevin(${JSON.stringify(acp)})`, ctx);
  assert.equal(calls.post.length, 0);
  assert.equal(calls.href, acp);
});

test('openExt (Top 3 pins, pinned Inbox rows) sends a devin:// session through Herdr, not the Desktop', async () => {
  const { calls, ctx } = harness();
  vm.runInContext(`openExt(${JSON.stringify(acp)})`, ctx);
  await new Promise((ok) => setTimeout(ok, 0));
  assert.equal(JSON.stringify(calls.post), JSON.stringify([['/api/session/open', { id: 'abc-123' }]]));
  assert.equal(calls.href, null);
});

test('openExt still opens web links in a new tab', () => {
  const { calls, ctx } = harness();
  vm.runInContext('openExt("https://github.com/a/b/pull/1")', ctx);
  assert.equal(calls.windowOpen, 'https://github.com/a/b/pull/1');
  assert.equal(calls.post.length, 0);
});

// Herdr (https://herdr.dev) integration, behind the `herdr: on` toggle in sources.md. Off (default): the Devin runs are headless
// child processes and nobody sees them in Herdr. On: each run is an interactive agent in a Herdr tab, so it shows up in the
// agents list with its status. One Herdr *space* per workstream (named like it; sessions without a workstream share a space
// called "Plate"), one *tab* per session, so a workstream can hold several. Needs the Herdr app open (`herdr-app do …` talks to
// its window); any failure throws and the caller falls back to the headless run.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readSources, readWorkstreams, BadRequest } from './store.mjs';
import { log } from './log.mjs';

export const herdrOn = () => ['on', 'true', '1'].includes(String(readSources().herdr ?? '').trim().toLowerCase());
const bin = () => process.env.HERDR_APP_BIN || readSources().herdr_bin || 'herdr-app';
const INBOX_SPACE = 'Plate';

const call = (args) => new Promise((ok, no) => {
  execFile(bin(), args, { timeout: 15000, maxBuffer: 4 << 20 }, (err, out, errOut) => {
    if (err) return no(new Error(err.code === 'ENOENT' ? `herdr-app not found (${bin()}); set herdr_bin` : (String(errOut || out || err.message).trim().split('\n')[0] || err.message)));
    try { const j = JSON.parse(out); j?.error ? no(new Error(j.error)) : ok(j); } catch { no(new Error(`herdr-app answered something unreadable: ${String(out).slice(0, 120)}`)); }
  });
});

// Opens run at a time: two sessions of a new workstream would otherwise both see "no such space" and create it twice
let chain = Promise.resolve();
// Chat providers herdr-chat knows (the `chat` mod's props.provider; the Herdr launcher's CHAT_AGENTS).
export const CHAT_PROVIDERS = ['pi', 'claude', 'codex', 'devin'];
const chatId = () => `c-${crypto.randomBytes(4).toString('hex')}`;
const same = (a, b) => String(a || '').replace(/\/+$/, '').toLowerCase() === String(b || '').replace(/\/+$/, '').toLowerCase();
// the space a session of this workstream goes to: the one named like it, else (`reuseFolder`) one opened on that folder, else none
async function spaceFor(space, reuseFolder) {
  const mine = ((await call(['ls'])).spaces || []).filter((s) => !s.machine);
  return mine.find((s) => s.name === space) || mine.find((s) => same(s.name, space)) || (reuseFolder && mine.find((s) => same(s.folder, reuseFolder))) || null;
}

// The first message: herdr-chat's own CLI sends it to the chat's host, which starts after the tab exists, so it is waited for
// (`inspect --wait phase=idle`). A chat tab's reply has no terminal to type into, so `hc send` can't do it. Defaults match what the
// chat mod starts its hosts with: the host shim from mods/chat/config.json, the state dir ${HERDR_APP_HOME}/data/herdr-chat.
// Env overrides: PLATE_CHAT_HOST (the command), PLATE_CHAT_STATE (the state dir). Not HERDR_CHAT_*: herdr-chat sets HERDR_CHAT_HOST itself.
const appHome = () => process.env.HERDR_APP_HOME || path.join(os.homedir(), '.config', 'herdr-app');
function chatHost() {
  let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(path.join(appHome(), 'mods', 'chat', 'config.json'), 'utf8')); } catch {}
  return { bin: process.env.PLATE_CHAT_HOST || cfg.host || 'herdr-chat-host', state: process.env.PLATE_CHAT_STATE || path.join(appHome(), 'data', 'herdr-chat') };
}
// -> Promise<{ok: true} | {ok: false, error}>: never rejects
function sendToChat(chat, text) {
  const { bin, state } = chatHost();
  const at = ['--chat', chat, '--state-dir', state];
  const run = (args) => new Promise((ok, no) => execFile(bin, args, { timeout: 120000, maxBuffer: 1 << 20 }, (e, out, errOut) => (e ? no(new Error(String(errOut || e.message).trim().split('\n')[0])) : ok(out))));
  // a text starting with "-" would be read as a flag by the host's argument parser
  const safe = text.startsWith('-') ? ' ' + text : text;
  return run(['inspect', ...at, '--wait', 'phase=idle', '--timeout', '90'])
    .then(() => run(['send', ...at, safe]))
    .then(() => { log.info(`herdr: first message sent to chat ${chat}`); return { ok: true }; })
    .catch((e) => { log.warn(`herdr: first message to chat ${chat} not sent: ${e.message}`); return { ok: false, error: e.message }; });
}

// {workstream (a space name), folder, tab, provider, session?, prompt?, model?, goal?, reuseFolder?} -> {space, spaceId, tab, chat, created, sent}
// `sent`: null (no prompt) or a promise of {ok, error?} for the first message
// The session is a herdr-chat chat (`tab.new {mod: "chat", props}`), not a plain terminal: herdr-chat picks the agent from
// props.provider and falls back to Pi without it (the 2026-11-24 bug). A new space is made the way herdr-chat's launcher does it:
// its own first tab is closed once the chat tab is in. `prompt` goes to the chat once its host is idle, through the
// host's own CLI (sendToChat; not yet seen in a real chat tab). `goal` and `model` travel as props too; herdr-chat doesn't read them yet.
export function openChatInHerdr({ workstream, folder, tab, provider, session, prompt, model, goal, reuseFolder }) {
  if (!CHAT_PROVIDERS.includes(provider)) return Promise.reject(new Error(`no chat provider "${provider}"`));
  const job = chain.then(async () => {
    const space = String(workstream || '').trim() || INBOX_SPACE;
    const have = await spaceFor(space, reuseFolder);
    const name = String(tab || provider).slice(0, 40);
    const props = { chat: chatId(), provider, ...(folder ? { cwd: folder } : {}), ...(session ? { session: String(session) } : {}), ...(model ? { model } : {}), ...(goal ? { goal } : {}) };
    let spaceId = have?.id, first = null;
    if (!have) { const s = await call(['do', 'space.new', JSON.stringify({ name: space, folder })]); spaceId = s.space; first = s.tab; }
    const r = await call(['do', 'tab.new', JSON.stringify({ space: spaceId, name, mod: 'chat', props })]);
    if (first) await call(['do', 'tab.close', JSON.stringify({ id: first, confirmed: true })]).catch(() => {});
    const sent = prompt ? sendToChat(props.chat, String(prompt)) : null; // resolves once the first message is in (or not)
    return { space: have?.name || space, spaceId, tab: r.tab, chat: props.chat, created: !have, sent };
  });
  chain = job.catch(() => {});
  return job;
}

// ---- session <-> Herdr terminal -------------------------------------------------------------------------------------------------
// Herdr's `ls` doesn't say which agent session a terminal runs, so it is found through the process tree: terminal pid -> its
// descendants; a `claude` descendant has ~/.claude/sessions/<pid>.json {sessionId}; a Devin CLI session has
// <devin cli dir>/session_locks/<slug>.lock holding the pid. Keys match the session item ids: `claude-<uuid>`, `<devin slug>`.
// Needs `hc` (herdr-core CLI, `hc_bin` / HC_BIN) for the terminal pids. Returns Map key -> {space, spaceId, tab, tabId, terminal}.
const hcBin = () => process.env.HC_BIN || readSources().hc_bin || 'hc';
const sh = (cmd, args) => new Promise((ok, no) => execFile(cmd, args, { timeout: 15000, maxBuffer: 8 << 20 }, (e, out) => (e ? no(e) : ok(String(out)))));
export async function herdrSessions({ claudeDir = process.env.CLAUDE_SESSIONS_DIR || `${process.env.HOME}/.claude/sessions`, devinLocks = process.env.DEVIN_SESSION_LOCKS || `${process.env.HOME}/.local/share/devin/cli/session_locks` } = {}) {
  const fs = await import('node:fs'), path = await import('node:path');
  const spaces = ((await call(['ls'])).spaces || []).filter((s) => !s.machine);
  const kids = new Map();
  for (const l of (await sh('ps', ['-ax', '-o', 'pid=,ppid='])).split('\n')) { const [p, pp] = l.trim().split(/\s+/).map(Number); if (p) (kids.get(pp) || kids.set(pp, []).get(pp)).push(p); }
  const tree = (root) => { const all = new Set([root]); for (const p of all) for (const c of kids.get(p) || []) all.add(c); return all; };
  const locks = new Map();
  try { for (const f of fs.readdirSync(devinLocks)) { const pid = Number(fs.readFileSync(path.join(devinLocks, f), 'utf8').trim()); if (pid) locks.set(pid, f.replace(/\.lock$/, '')); } } catch {}
  const out = new Map();
  for (const s of spaces) for (const t of s.tabs || []) for (const x of t.terminals || []) {
    let pid; try { pid = JSON.parse(await sh(hcBin(), ['get', x.terminal, '--json'])).pid; } catch { continue; }
    if (!pid) continue;
    const info = { space: s.name, spaceId: s.id, tab: t.name, tabId: t.id, terminal: x.terminal };
    for (const p of tree(pid)) {
      try { const sid = JSON.parse(fs.readFileSync(path.join(claudeDir, `${p}.json`), 'utf8')).sessionId; if (sid) out.set(`claude-${sid}`, info); } catch {}
      if (locks.has(p)) out.set(locks.get(p), info);
    }
  }
  return out;
}

// Brings a session's terminal to the front; false = it isn't open in Herdr.
export async function focusSession(key) {
  const h = (await herdrSessions()).get(key); if (!h) return null;
  await call(['do', 'space.select', JSON.stringify({ id: h.spaceId })]);
  await call(['do', 'tab.select', JSON.stringify({ id: h.tabId })]);
  await call(['do', 'pane.focus', JSON.stringify({ terminal: h.terminal })]).catch(() => {});
  return h;
}

// Collectors: the Herdr space each live session sits in, only when something uses it (the toggle or a `herdr:` session route);
// null = no Herdr / unreachable, so nothing is written and the last known `herdrSpace` stays.
export async function spaceOfSessions() {
  const routes = [].concat(readSources().session_routes || []);
  if (!herdrOn() && !routes.some((r) => /^\s*herdr:/i.test(String(r)))) return null;
  try { return new Map([...(await herdrSessions())].map(([k, v]) => [k, v.space])); } catch (e) { console.warn(`herdr: ${e.message}`); return null; }
}

// Click on a session: focus its tab, else a new herdr-chat tab in the workstream's space that resumes it (claude and devin
// only). null = not possible (caller falls back to the session's own link).
export async function openSession({ key, tool, cwd, workstream, title }) {
  const f = await focusSession(key);
  if (f) return { how: 'focused', space: f.space, tab: f.tab };
  if (tool !== 'claude' && tool !== 'devin') return null;
  // herdr-chat resumes Claude from its transcript file (a bare id starts a new session); Devin from its slug
  const session = tool === 'claude' ? claudeTranscript(String(key).replace(/^claude-/, ''), cwd) : String(key);
  if (!session) return null;
  const tab = String(title || key).slice(0, 40);
  const r = await openChatInHerdr({ workstream, folder: cwd, tab, provider: tool, session });
  return { how: 'opened', space: r.space, tab };
}

// ~/.claude/projects/<folder>/<uuid>.jsonl for a Claude session (the folder is the cwd with non-alphanumerics as "-"); any folder
// holding that file is accepted. null = no transcript: nothing to resume.
export function claudeTranscript(uuid, cwd) {
  const root = process.env.CLAUDE_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects');
  const file = `${uuid}.jsonl`;
  const own = path.join(root, String(cwd || '').replace(/[^A-Za-z0-9]/g, '-'), file);
  if (fs.existsSync(own)) return own;
  try { for (const d of fs.readdirSync(root)) { const p = path.join(root, d, file); if (fs.existsSync(p)) return p; } } catch {}
  return null;
}

// Plate starts a session in Herdr: goal (the tab's name, cut to 40, and props.goal), an absolute folder, an agent from
// CHAT_PROVIDERS and an optional first message. No prompt = the session opens idle. Contract: README "Herdr: what Plate sends".
export async function createSessionInHerdr({ goal, cwd, agent, prompt, workstream }) {
  const text = String(goal ?? '').replace(/\s+/g, ' ').trim();
  if (!text) throw new BadRequest('goal is required');
  if (!CHAT_PROVIDERS.includes(agent)) throw new BadRequest(`agent must be one of ${CHAT_PROVIDERS.join(', ')}`);
  const dir = String(cwd || '').length > 1 ? String(cwd).replace(/\/+$/, '') : String(cwd || '');
  if (!path.isAbsolute(dir) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new BadRequest(`cwd must be an existing absolute folder: ${cwd}`);
  // workstream: its slug (as in the rest of the API) or its name; the space is named after the workstream
  const ws = workstream ? readWorkstreams().find((w) => w.slug === workstream) : null;
  const tab = text.length > 40 ? text.slice(0, 39) + '…' : text;
  const r = await openChatInHerdr({ workstream: ws ? ws.name : workstream || null, folder: dir, tab, provider: agent, prompt: prompt ? String(prompt) : undefined, goal: text });
  // the first message goes on in the background (the write lock is held by this request, and the host can take 90 s to start):
  // a failure is logged; the caller sees `sending` now
  return { opened: true, space: r.space, tab, chat: r.chat, firstMessage: prompt ? 'sending' : 'none' };
}

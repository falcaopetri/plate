// Herdr (https://herdr.dev) integration, behind the `herdr: on` toggle in sources.md. Off (default): the Devin runs are headless
// child processes and nobody sees them in Herdr. On: each run is an interactive agent in a Herdr tab, so it shows up in the
// agents list with its status. One Herdr *space* per workstream (named like it; sessions without a workstream share a space
// called "Plate"), one *tab* per session, so a workstream can hold several. Needs the Herdr app open (`herdr-app do …` talks to
// its window); any failure throws and the caller falls back to the headless run.
import { execFile } from 'node:child_process';
import { readSources } from './store.mjs';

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
// {workstream: name | null, folder, tab, argv: [program, …args], task?: first message} -> {space, tab, terminal, created: bool}
// `reuseFolder`: for work that belongs to no workstream, an existing space opened on that folder (the repo's own space) is used
// before a new "Plate" one is made
export function openInHerdr({ workstream, folder, tab, argv, task, reuseFolder }) {
  const job = chain.then(async () => {
    const space = String(workstream || '').trim() || INBOX_SPACE;
    const spaces = (await call(['ls'])).spaces || [];
    const same = (a, b) => String(a || '').replace(/\/+$/, '').toLowerCase() === String(b || '').replace(/\/+$/, '').toLowerCase();
    const mine = spaces.filter((s) => !s.machine);
    const have = mine.find((s) => s.name === space) || mine.find((s) => same(s.name, space)) || (reuseFolder && mine.find((s) => same(s.folder, reuseFolder))) || null;
    const body = { folder, argv, ...(task ? { task } : {}) };
    const tabName = String(tab || '').slice(0, 40);
    const r = have
      ? await call(['do', 'tab.new', JSON.stringify({ space: have.id, name: tabName, ...body })])
      : await call(['do', 'space.new', JSON.stringify({ name: space, tab: tabName, ...body })]);
    return { space: have?.name || space, spaceId: r.space, tab: r.tab, terminal: r.terminal, created: !have };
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

// Click on a session: focus its tab, else a new tab in the workstream's space that resumes it. null = not possible (caller falls back).
export async function openSession({ key, tool, cwd, workstream, title, argv }) {
  const f = await focusSession(key);
  if (f) return { how: 'focused', space: f.space, tab: f.tab };
  if (!argv) return null;
  const r = await openInHerdr({ workstream, folder: cwd, tab: String(title || key).slice(0, 40), argv });
  return { how: 'opened', space: r.space, tab: String(title || key).slice(0, 40) };
}

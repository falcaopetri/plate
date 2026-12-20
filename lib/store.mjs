// File-backed store. The data dir is the source of truth; nothing is cached.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { log } from './log.mjs';
import { recurringInstancePatch, datePart } from './taskrecurrence.mjs';

const execFileP = promisify(execFile);

// Data dir resolution: env var, then a gitignored local override file, then a
// repo-relative default. No personal/absolute paths live in tracked code.
const readLocalDir = () => {
  try { return fs.readFileSync('.plate-data-dir', 'utf8').trim() || null; } catch { return null; }
};
export const DATA_DIR = process.env.PLATE_DATA_DIR || readLocalDir() || path.resolve('data');
const itemsFile = () => path.join(DATA_DIR, 'items.jsonl');
const eventsFile = () => path.join(DATA_DIR, 'events.jsonl');

const readJsonl = (f) => fs.existsSync(f)
  ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : [];

export const readItems = () => readJsonl(itemsFile());

export function writeItems(items) {
  const tmp = itemsFile() + '.tmp';
  fs.writeFileSync(tmp, items.map((i) => JSON.stringify(i)).join('\n') + (items.length ? '\n' : ''));
  fs.renameSync(tmp, itemsFile());
}

export function appendEvent(ev) {
  const line = JSON.stringify({ ts: new Date().toISOString(), source: null, workstream: null, type: null, title: null, ref: null, ...ev });
  fs.appendFileSync(eventsFile(), line + '\n');
}

export const readEvents = () => readJsonl(eventsFile());
export const eventDay = (e) => new Date(e.ts).toLocaleDateString('en-CA'); // local calendar day, YYYY-MM-DD
export const eventsBetween = (all, from, to) => all.filter((e) => { const d = eventDay(e); return d >= from && d <= to; });
// last event ts per workstream, and when the log starts: the UI needs both to tell "idle for N days" from "not recorded yet"
export function activitySummary(all) {
  const last = {};
  let since = null;
  for (const e of all) {
    if (!since || e.ts < since) since = e.ts;
    if (e.workstream && (!last[e.workstream] || e.ts > last[e.workstream])) last[e.workstream] = e.ts;
  }
  return { last, since };
}

// ---------- today's top 3: pinned items/workstreams, one line per day in focus.jsonl (the last line of a day wins) ----------
export const TOP_N = 3;
const focusFile = () => path.join(DATA_DIR, 'focus.jsonl');
export function readTop3(day) {
  const last = readJsonl(focusFile()).filter((l) => l.day === day).pop();
  return last ? last.pins : [];
}
// the most recent earlier day that ended with pins (a weekend or a day off is skipped), so the UI can offer to carry them over
export function readTop3Prev(day) {
  const byDay = new Map();
  for (const l of readJsonl(focusFile())) if (l.day < day) byDay.set(l.day, l.pins); // last line of a day wins
  const d = [...byDay.keys()].filter((k) => byDay.get(k).length).sort().pop();
  return d ? { day: d, pins: byDay.get(d) } : null;
}
// pins: [{type: 'ws' | 'item', ref: slug | item id}]; on=true appends (max TOP_N), on=false removes
export function setTop3(day, type, ref, on, done) {
  if (type !== 'ws' && type !== 'item') throw new BadRequest('type must be ws or item');
  if (type === 'ws' ? !readWorkstreams().some((w) => w.slug === ref) : !readItems().some((i) => i.id === ref)) throw new BadRequest(`unknown ${type}: ${ref}`);
  const cur = readTop3(day), pins = cur.filter((p) => !(p.type === type && p.ref === ref));
  if (done !== undefined) { // "I did this one": mark a pin met (or reopen it) without losing its slot
    const at = cur.findIndex((p) => p.type === type && p.ref === ref);
    if (at < 0) throw new BadRequest('not pinned today');
    const next = cur.map((p, n) => n === at ? (done ? { ...p, done: true } : { type: p.type, ref: p.ref }) : p);
    fs.appendFileSync(focusFile(), JSON.stringify({ day, ts: new Date().toISOString(), pins: next }) + '\n');
    return next;
  }
  if (on && pins.length < cur.length) return cur; // already pinned: keep its slot
  if (on) { if (pins.length >= TOP_N) throw new BadRequest(`top ${TOP_N} is full: unpin one first`); pins.push({ type, ref }); }
  fs.appendFileSync(focusFile(), JSON.stringify({ day, ts: new Date().toISOString(), pins }) + '\n');
  return pins;
}

// ---------- doing now: the short-memory slots (what I'm working on right now). Unlike the top 3 it isn't per day: it stays until
// the thing is finished or dropped, and it has a size limit (`doing_limit`) so new things can't pile up without closing old ones ----------
export const doingLimit = () => Math.max(1, Math.min(9, Math.floor(Number(readSources().doing_limit)) || 4));
const doingFile = () => path.join(DATA_DIR, 'doing.json');
export function readDoing() {
  try { const l = JSON.parse(fs.readFileSync(doingFile(), 'utf8')); return Array.isArray(l) ? l : []; } catch { return []; }
}
// on=true appends (stops at the limit), on=false removes; `note` = a one-line "where I stopped" kept on the slot
export function setDoing(type, ref, on, note) {
  if (type !== 'ws' && type !== 'item') throw new BadRequest('type must be ws or item');
  const cur = readDoing(), at = cur.findIndex((p) => p.type === type && p.ref === ref);
  if (note !== undefined) {
    if (at < 0) throw new BadRequest('not in focus now');
    cur[at] = { ...cur[at], note: String(note).trim().slice(0, 200) || undefined };
  } else if (on) {
    if (at >= 0) return cur;
    if (type === 'ws' ? !readWorkstreams().some((w) => w.slug === ref) : !readItems().some((i) => i.id === ref)) throw new BadRequest(`unknown ${type}: ${ref}`);
    const active = cur.filter((p) => !doingEntityDone(p)).length;
    if (active >= doingLimit()) throw new BadRequest(`focus now is full (${doingLimit()}): finish or drop one first`);
    cur.push({ type, ref, since: new Date().toISOString() });
  } else if (at >= 0) cur.splice(at, 1);
  writeFileAtomic(doingFile(), JSON.stringify(cur, null, 1) + '\n');
  return cur;
}
// a finished card keeps its slot on disk but stops taking a "Fazendo" seat until it is reopened
function doingEntityDone(p) {
  if (p.type === 'ws') { const w = readWorkstreams().find((x) => x.slug === p.ref); return !w || w.state === 'done' || w.state === 'archived'; }
  const i = readItems().find((x) => x.id === p.ref); return !i || i.state === 'done' || i.state === 'gone';
}

// Minimal frontmatter parser: `key: scalar`, `key: [a, b]`, or block lists (`- a`).
export function parseFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  let listKey = null;
  for (const line of m[1].split('\n')) {
    const li = line.match(/^\s*-\s+(.*)$/); // list items may sit at column 0 (valid YAML)
    if (li && listKey) {
      if (!Array.isArray(meta[listKey])) meta[listKey] = [];
      const kv = li[1].match(/^([\w-]+):\s*(.*)$/);
      meta[listKey].push(kv ? { [kv[1]]: unquote(kv[2]) } : unquote(li[1]));
      continue;
    }
    const cont = line.match(/^\s+([\w-]+):\s*(.*)$/); // `    url: …` continues the last mapping item
    if (cont && listKey && Array.isArray(meta[listKey]) && typeof meta[listKey].at(-1) === 'object') {
      meta[listKey].at(-1)[cont[1]] = unquote(cont[2]);
      continue;
    }
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (!kv) continue;
    const [, k, v] = kv;
    listKey = null;
    if (v === '') { meta[k] = ''; listKey = k; }
    else if (v.startsWith('[')) meta[k] = v.slice(1, -1).split(',').map((s) => unquote(s.trim())).filter(Boolean);
    else meta[k] = unquote(v);
  }
  return { meta, body: m[2].trim() };
}
const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const unquote = (s) => s.replace(/^["']|["']$/g, '').replace(/\\"/g, '"');

const TODO = /^(\s*[-*] \[)([ xX])(\] )(.*)$/;
// ---------- a workstream backed by a vault note: `note: "[[Name]]"` in workstreams/<slug>.md ----------
// The note stays where it is (nothing is duplicated): the workstream's text and to-dos are the note's, and ticking or adding a
// to-do writes into the note. Notes are found by file name anywhere in the vault (two levels above the data folder).
export const vaultRoot = () => path.resolve(DATA_DIR, '../..');
export const noteName = (raw) => String(raw || '').trim().replace(/^\[\[|\]\]$/g, '').replace(/[|#].*$/, '').replace(/\.md$/i, '').trim();
let noteIdx = { at: 0, map: new Map() };
function noteIndex(maxAge) {
  if (Date.now() - noteIdx.at < maxAge) return noteIdx.map;
  const map = new Map(), root = vaultRoot();
  const walk = (dir, depth) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      if (e.isDirectory()) { if (depth < 8) walk(path.join(dir, e.name), depth + 1); }
      else if (e.name.endsWith('.md')) { const n = e.name.slice(0, -3); if (!map.has(n)) map.set(n, path.join(dir, e.name)); }
    }
  };
  walk(root, 0);
  noteIdx = { at: Date.now(), map };
  return map;
}
export function findNote(name) {
  name = noteName(name); if (!name) return null;
  if (name.includes('/')) { const f = path.join(vaultRoot(), `${name}.md`); if (f.startsWith(vaultRoot()) && fs.existsSync(f)) return f; name = name.split('/').pop(); }
  return noteIndex(15000).get(name) || noteIndex(2000).get(name) || null;
}
// note names containing every word of q (case-insensitive), the Plate's own data folder left out
export function searchNotes(q, limit = 20) {
  const terms = String(q || '').toLowerCase().split(/\s+/).filter(Boolean), data = path.resolve(DATA_DIR) + path.sep;
  return [...noteIndex(15000)].filter(([n, f]) => !f.startsWith(data) && terms.every((t) => n.toLowerCase().includes(t))).map(([n]) => n)
    .sort((a, b) => a.length - b.length || a.localeCompare(b)).slice(0, limit);
}
// what the focus view needs from a note: the first paragraphs of text (a book note can be huge) and every checkbox line, in order
function noteBody(file) {
  let text = ''; try { text = fs.readFileSync(file, 'utf8'); } catch { return ''; }
  const lines = text.replace(/^---\n[\s\S]*?\n---\n?/, '').split('\n');
  const prose = lines.filter((l) => !TODO.test(l)).join('\n').trim();
  return [prose.length > 600 ? `${prose.slice(0, 600).trimEnd()}…` : prose, ...lines.filter((l) => TODO.test(l))].filter(Boolean).join('\n');
}

export function readWorkstreams() {
  const dir = path.join(DATA_DIR, 'workstreams');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort().map((f) => {
    const { meta, body: own } = parseFrontmatter(fs.readFileSync(path.join(dir, f), 'utf8'));
    const slug = f.slice(0, -3);
    const note = meta.note ? noteName(meta.note) : null, noteFile = note ? findNote(note) : null;
    const body = noteFile ? noteBody(noteFile) : own;
    return {
      slug, name: meta.name || slug, state: meta.state || 'active', archivedAt: meta.archivedAt || undefined, archivedFrom: meta.archivedFrom || undefined, archivedWith: meta.archivedWith || undefined, note, noteMissing: !!note && !noteFile,
      parent: meta.parent || null, related: asList(meta.related),
      github: asList(meta.github), people: asList(meta.people).map((n) => String(n).replace(/^\[\[|\]\]$/g, '').replace(/\|.*$/, '').trim()).filter(Boolean), teams: asList(meta.teams), email: asList(meta.email), color: meta.color || null, project: meta.project || null, kind: meta.kind || null, due: meta.due || null, body,
    };
  });
}

// "Needs you" rules: open Todoist items due today or earlier, sessions waiting on the human, open PRs requesting my review
// (`reviewMe`, collectors/reviews.mjs). A dismissed item never needs you.
export const today = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local
export const snoozed = (item, now = Date.now()) => !!item.snoozedUntil && Date.parse(item.snoozedUntil) > now;
// sources.md `waiting_days` (default 7): a session waiting on you longer than this stops counting in Needs you
export const waitingDays = () => { const n = Number(readSources().waiting_days); return n > 0 ? n : 7; };
// A session needs you while it waits on an answer — but not forever, and not when there is nothing left to answer:
// `waiting_days` after it last moved it stops nagging (it stays in its workstream), and a run anchored to a ticket that is
// already merged or closed (a finished code review) never counts. `ctx.byUrl` = canonUrl -> item, built once per /api/state.
function sessionNeedsYou(item, ctx = {}) {
  if (!(item.state === 'waiting' || (item.turn === 'me' && item.state !== 'done'))) return false;
  const days = ctx.waitingDays ?? waitingDays();
  const since = Date.parse(item.waitingSince || item.lastActivity || item.updated || item.created || '');
  if (days > 0 && Number.isFinite(since) && (Date.now() - since) / 864e5 > days) return false;
  const anchor = item.anchor && ctx.byUrl?.get(canonUrl(item.anchor));
  // gone counts as finished: a ticket that left every source (a merged PR's review:/mine: item) is done as far as Plate knows
  if (anchor && (anchor.state === 'done' || anchor.state === 'gone' || /^(merged|closed)$/i.test(anchor.ghState || '') || /^(done|closed|merged|shipped)$/i.test(String(anchor.status || '').trim()))) return false;
  return true;
}
export const needsYou = (item, t = today(), ctx = {}) => !item.dismissed && !snoozed(item) && (
  ((item.source === 'todoist' || item.source === 'tasknotes') && item.state === 'open' && !!item.due && item.due <= t) ||
  (item.source === 'session' && sessionNeedsYou(item, ctx)) ||
  (!!item.activity && item.activity.at > (item.activitySeen || '') && item.state !== 'done') || // a comment by someone else on a ticket of mine, not yet opened
  (!!item.reviewMe && item.state === 'open') ||
  (!!item.remindOn && item.remindOn <= t && item.state !== 'done')); // "remind me on": quiet until that day, then it needs you

// ---------- workstream writes: line-level frontmatter edits, so unknown fields and the body survive ----------
export class BadRequest extends Error {}
const wsFile = (slug) => path.join(DATA_DIR, 'workstreams', `${slug}.md`);
const STATES = ['active', 'paused', 'done', 'archived'];
export const WORKSTREAM_KINDS = ['area', 'project', 'task', 'resource', 'archive'];

const fmt = (v) => {
  if (Array.isArray(v)) return ` [${v.map((x) => JSON.stringify(x)).join(', ')}]`;
  if (v == null || v === '') return '';
  return /^[\w][\w .\/&-]*$/.test(v) ? ` ${v}` : ` ${JSON.stringify(v)}`;
};

function patchFrontmatter(text, patch) {
  const m = text.match(/^---\n([\s\S]*?)\n---([\s\S]*)$/);
  if (!m) throw new BadRequest('workstream file has no frontmatter');
  const lines = m[1].split('\n');
  for (const [k, v] of Object.entries(patch)) {
    const idx = lines.findIndex((l) => l.startsWith(`${k}:`));
    const out = `${k}:${fmt(v)}`;
    if (idx < 0) { lines.push(out); continue; }
    let end = idx + 1;
    while (end < lines.length && /^\s+\S/.test(lines[end])) end++; // drop an old block list / mapping
    lines.splice(idx, end - idx, out);
  }
  return `---\n${lines.join('\n')}\n---${m[2]}`;
}

function writeFileAtomic(file, text) {
  fs.writeFileSync(file + '.tmp', text);
  fs.renameSync(file + '.tmp', file);
}

export function createWorkstream(name, parent, note) {
  name = String(name || '').trim();
  if (!name) throw new BadRequest('name required');
  const all = readWorkstreams();
  if (parent && !all.some((w) => w.slug === parent)) throw new BadRequest('unknown parent');
  const base = name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'workstream';
  let slug = base;
  for (let n = 2; all.some((w) => w.slug === slug); n++) slug = `${base}-${n}`;
  const text = `---\nname:${fmt(name)}\nstate: active\nparent:${fmt(parent || '')}\nrelated: []\ngithub: []\nteams: []\nemail: []\n${note ? `note: ${JSON.stringify(`[[${note}]]`)}\n` : ''}---\n`;
  fs.mkdirSync(path.dirname(wsFile(slug)), { recursive: true });
  fs.writeFileSync(wsFile(slug), text, { flag: 'wx' });
  appendEvent({ source: 'plate', workstream: slug, type: 'workstream.new', title: name, ref: slug });
  return slug;
}

// patch: any of name, state, parent ('' = root), related (slugs), github (anchor strings)
export function updateWorkstream(slug, patch) {
  const all = readWorkstreams();
  const ws = all.find((w) => w.slug === slug);
  if (!ws) throw new BadRequest('unknown workstream');
  const slugs = new Set(all.map((w) => w.slug));
  const out = {};
  if ('name' in patch) {
    const n = String(patch.name).trim();
    if (!n) throw new BadRequest('name required');
    out.name = n;
  }
  if ('state' in patch) {
    if (!STATES.includes(patch.state)) throw new BadRequest(`state must be one of ${STATES}`);
    out.state = patch.state;
  }
  if ('parent' in patch) {
    const p = patch.parent || '';
    if (p) {
      if (!slugs.has(p)) throw new BadRequest('unknown parent');
      const parentOf = new Map(all.map((w) => [w.slug, w.parent]));
      for (let c = p, guard = 0; c && guard < 1000; c = parentOf.get(c), guard++) {
        if (c === slug) throw new BadRequest('that would make a cycle');
      }
    }
    out.parent = p;
  }
  if ('related' in patch) {
    const rel = [...new Set(patch.related)].filter((r) => r !== slug);
    if (rel.some((r) => !slugs.has(r))) throw new BadRequest('unknown related workstream');
    out.related = rel;
  }
  if ('note' in patch) {
    const n = noteName(patch.note);
    if (n && !findNote(n)) throw new BadRequest(`note “${n}” not found in the vault`);
    out.note = n ? `[[${n}]]` : '';
  }
  if ('github' in patch) out.github = patch.github.map((s) => String(s).trim()).filter(Boolean);
  if ('people' in patch) out.people = [...new Set(patch.people.map((s) => String(s).trim().replace(/^\[\[|\]\]$/g, '')).filter(Boolean))].map((n) => `[[${n}]]`);
  if ('kind' in patch) {
    const k = String(patch.kind || '').trim().toLowerCase();
    if (k && !WORKSTREAM_KINDS.includes(k)) throw new BadRequest(`kind must be one of ${WORKSTREAM_KINDS.join(', ')}`);
    out.kind = k;
  }
  if ('due' in patch) {
    const d = String(patch.due || '').trim();
    const dt = d ? new Date(`${d}T00:00:00`) : null;
    if (d && (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(dt.getTime()) || dt.toLocaleDateString('en-CA') !== d)) throw new BadRequest('due must be a valid YYYY-MM-DD date');
    out.due = d;
  }

  writeFileAtomic(wsFile(slug), patchFrontmatter(fs.readFileSync(wsFile(slug), 'utf8'), out));
  // related is an undirected edge: unlinking here also removes the back-reference stored on the other side
  if (out.related) {
    for (const o of all) {
      if (o.slug !== slug && o.related.includes(slug) && !out.related.includes(o.slug)) {
        writeFileAtomic(wsFile(o.slug), patchFrontmatter(fs.readFileSync(wsFile(o.slug), 'utf8'), { related: o.related.filter((r) => r !== slug) }));
      }
    }
  }
  if ('parent' in out && out.parent !== (ws.parent || '')) {
    appendEvent({ source: 'plate', workstream: slug, type: 'workstream.reparented', title: ws.name, ref: slug, from: ws.parent, to: out.parent || null });
  }
}

// A vault note becomes a workstream (named after it) that points at it; one already pointing at that note is returned instead.
export function workstreamFromNote(raw, parent) {
  const n = noteName(raw), f = findNote(n);
  if (!n) throw new BadRequest('note name required');
  if (!f) throw new BadRequest(`note “${n}” not found in the vault`);
  const name = path.basename(f, '.md'), have = readWorkstreams().find((w) => w.note === name);
  if (have) return { slug: have.slug, existing: true };
  return { slug: createWorkstream(name, parent, name), existing: false };
}

// Manual sources have no collector, so nothing ever marks them `gone`; only the UI adds/removes them.
// `ghref` = a pasted GitHub issue/PR; collectors/github.mjs absorbs it when the same url shows up on the board.
export const MANUAL_SOURCES = ['teams', 'link', 'note', 'ghref'];

// Teams web links open the browser; the msteams:// form opens the desktop app on the same chat/meeting.
export const teamsDeepLink = (url) => url.replace(/^https:\/\/(teams\.microsoft\.com|teams\.cloud\.microsoft)\//i, 'msteams://$1/');

// url without fragment/query/trailing slash, so the same ticket or link pasted twice is recognized
export const canonUrl = (u) => String(u || '').replace(/[#?].*$/, '').replace(/\/$/, '');
export const findByUrl = (url) => { const c = canonUrl(url); return c ? readItems().find((i) => i.state !== 'gone' && canonUrl(i.url) === c) : null; };

export function addManualItem({ source, title, url, note, workstream, extra }) {
  if (!MANUAL_SOURCES.includes(source)) throw new BadRequest(`source must be one of ${MANUAL_SOURCES}`);
  title = String(title || '').trim(); url = String(url || '').trim();
  if (source === 'teams') url = teamsDeepLink(url);
  if (source !== 'note' && !url) throw new BadRequest('url required');
  if (source === 'note' && !title) throw new BadRequest('text required');
  const ws = workstream || null;
  if (ws && !readWorkstreams().some((w) => w.slug === ws)) throw new BadRequest('unknown workstream');
  const now = new Date().toISOString();
  const item = {
    id: `${source}:${crypto.randomUUID().slice(0, 8)}`, source, kind: source, url: source === 'note' ? null : url,
    title: title || url, ...(note ? { note: String(note) } : {}), workstream: ws, state: 'open', created: now, updated: now, ...extra,
  };
  writeItems([...readItems(), item]);
  appendEvent({ source, workstream: ws, type: 'item.new', title: item.title, ref: item.id });
  return item.id;
}

export function removeManualItem(id) {
  const items = readItems();
  const item = items.find((i) => i.id === id);
  if (!item) throw new BadRequest('unknown item');
  if (!MANUAL_SOURCES.includes(item.source)) throw new BadRequest('only manual items can be removed');
  writeItems(items.filter((i) => i.id !== id));
  appendEvent({ source: item.source, workstream: item.workstream, type: 'item.removed', title: item.title, ref: id });
}

// Pasted GitHub issue/PR url -> `ghref` item with repo/number/kind, title and state from `gh api` when it can reach it.
const GH_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)/i;
export const isGithubItemUrl = (url) => GH_URL.test(String(url || '').trim());

export async function addGithubItem({ url, workstream }) {
  const m = String(url || '').trim().match(GH_URL);
  if (!m) throw new BadRequest('not a GitHub issue or PR url');
  const [, repo, type, num] = m, canon = `https://github.com/${repo}/${type}/${num}`;
  const dup = findByUrl(canon);
  if (dup) return { id: dup.id, existing: true, workstream: dup.workstream };
  let kind = type === 'pull' ? 'pr' : 'issue', title = `${repo}#${num}`, status = null, state = 'open', parent;
  try {
    const { stdout } = await execFileP('gh', ['api', `repos/${repo}/issues/${num}`], { timeout: 6000 });
    const j = JSON.parse(stdout);
    title = j.title || title;
    if (j.pull_request) kind = j.draft ? 'draft' : 'pr';
    status = j.pull_request?.merged_at ? 'Merged' : j.state === 'closed' ? 'Closed' : null;
    if (status) state = 'done';
    if (j.parent_issue_url) parent = String(j.parent_issue_url).replace('https://api.github.com/repos/', 'https://github.com/'); // sub-issue: nests under its parent when both are in the workstream
  } catch { /* no gh / no access: keep the repo#N title */ }
  const anchor = readWorkstreams().find((w) => w.github.includes(`repo:${repo}`))?.slug;
  const ws = workstream || anchor || null;
  const id = addManualItem({ source: 'ghref', title, url: canon, workstream: ws, extra: { kind, repo, number: Number(num), status, state, ...(parent ? { parent } : {}) } });
  // an attached issue brings the PRs that close it: new ones as ghref, Inbox ones moved next to the issue
  let prs = 0;
  if (kind === 'issue') {
    for (const p of await closingPrs(repo, num)) {
      const have = findByUrl(p.url);
      if (!have) {
        addManualItem({ source: 'ghref', title: p.title, url: p.url, workstream: ws, extra: { kind: p.isDraft ? 'draft' : 'pr', repo: p.repository.nameWithOwner, number: p.number, status: p.state === 'MERGED' ? 'Merged' : null, state: p.state === 'MERGED' ? 'done' : 'open', closes: [canon] } });
        prs++;
      } else if (!have.workstream && ws) {
        const items = readItems(), it = items.find((i) => i.id === have.id);
        it.workstream = ws; it.updated = new Date().toISOString();
        writeItems(items);
        appendEvent({ source: it.source, workstream: ws, type: 'item.moved', title: it.title, ref: it.id, from: null });
        prs++;
      }
    }
  }
  return { id, existing: false, workstream: ws, prs };
}

// open and merged PRs that close an issue (closed-unmerged ones are noise); [] when gh can't reach it
async function closingPrs(repo, num) {
  const [owner, name] = repo.split('/');
  const query = `query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { issue(number: $n) {
    closedByPullRequestsReferences(first: 10, includeClosedPrs: true) { nodes { url number title state isDraft repository { nameWithOwner } } } } } }`;
  try {
    const { stdout } = await execFileP('gh', ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `n=${num}`], { timeout: 8000 });
    return (JSON.parse(stdout).data.repository.issue?.closedByPullRequestsReferences.nodes || []).filter((p) => p.state !== 'CLOSED');
  } catch { return []; }
}

// ---------- per-workstream to-dos: the Markdown checkboxes in the body of workstreams/<slug>.md (or of its `note`) ----------
const splitFile = (slug) => {
  if (!fs.existsSync(wsFile(slug))) throw new BadRequest('unknown workstream');
  const own = parseFrontmatter(fs.readFileSync(wsFile(slug), 'utf8')).meta.note;
  const file = own ? findNote(own) : wsFile(slug);
  if (!file) throw new BadRequest(`note “${noteName(own)}” not found in the vault`);
  const text = fs.readFileSync(file, 'utf8'), m = text.match(/^(---\n[\s\S]*?\n---\n?)([\s\S]*)$/);
  if (!m && !own) throw new BadRequest('workstream file has no frontmatter');
  return { file, head: m ? m[1] : '', lines: (m ? m[2] : text).split('\n') };
};

// n = index among the body's checkbox lines; text must still match, so a stale UI can't tick the wrong line
export function setTodo(slug, n, text, done) {
  const { file, head, lines } = splitFile(slug);
  const at = lines.map((l, i) => (TODO.test(l) ? i : -1)).filter((i) => i >= 0)[n];
  const m = at != null && lines[at].match(TODO);
  if (!m || m[4].trim() !== String(text).trim()) throw new BadRequest('that to-do changed in the file; reload');
  lines[at] = `${m[1]}${done ? 'x' : ' '}${m[3]}${m[4]}`;
  writeFileAtomic(file, head + lines.join('\n'));
  appendEvent({ source: 'plate', workstream: slug, type: done ? 'todo.done' : 'todo.reopened', title: m[4].trim(), ref: slug });
}

// new to-do goes right after the last existing one, else at the end of the body
export function addTodo(slug, text) {
  text = String(text || '').trim().replace(/\s+/g, ' ');
  if (!text) throw new BadRequest('text required');
  const { file, head, lines } = splitFile(slug);
  const last = lines.map((l, i) => (TODO.test(l) ? i : -1)).filter((i) => i >= 0).pop();
  if (last != null) lines.splice(last + 1, 0, `- [ ] ${text}`);
  else {
    while (lines.length && !lines.at(-1).trim()) lines.pop();
    lines.push(...(lines.length ? [''] : []), `- [ ] ${text}`, '');
  }
  writeFileAtomic(file, head + lines.join('\n'));
  appendEvent({ source: 'plate', workstream: slug, type: 'todo.new', title: text, ref: slug });
}

// Data-folder-wide source config: `sources.md` frontmatter (e.g. `github_projects: [owner/N, …]`).
export function readSources() {
  const f = path.join(DATA_DIR, 'sources.md');
  if (!fs.existsSync(f)) return { github_projects: [], people: {}, meeting_values: {} }; // callers read these without guards
  const { meta } = parseFrontmatter(fs.readFileSync(f, 'utf8'));
  // `people:` block list of `- <github login>: <work e-mail>` (Teams chat participants)
  const people = Object.assign({}, ...asList(meta.people).filter((p) => p && typeof p === 'object'));
  // `meeting_values:` block list of `- <QuickAdd variable>: <template with {workstream} {project} {slug} {date}>`
  const meeting_values = Object.assign({}, ...asList(meta.meeting_values).filter((p) => p && typeof p === 'object'));
  return { ...meta, github_projects: asList(meta.github_projects), people, meeting_values };
}

// ---------- sources.md as a settings form ----------
// What the Settings drawer can edit: scalar keys and flat lists. `people:` and `meeting_values:` are mappings, so they stay in the file.
// type: text | number | list (comma-separated in the form, an inline list in the file) | onoff (`off` or unset) | enum:<a|b>
export const SETTINGS = [
  { group: 'Collection', key: 'collect', type: 'enum:|off', def: 'on', help: 'off = no collector runs by itself (Sync now and r d / r g still work)' },
  { group: 'Collection', key: 'github_projects', type: 'list', def: 'none', help: 'GitHub Projects boards, owner/N (e.g. my-org/12, my-org/15)' },
  { group: 'Collection', key: 'github_query', type: 'text', def: 'none (the whole board)', help: 'Projects filter applied to every board server-side, e.g. -label:Stale (same syntax as the board\'s filter box); items it filters out go away from the plate' },
  { group: 'Collection', key: 'github_reviews', type: 'enum:|off', def: 'on', help: 'off = do not collect PRs that request my review' },
  { group: 'Collection', key: 'github_mine', type: 'enum:|off', def: 'on', help: 'off = do not collect tickets I opened, am assigned to or was mentioned in' },
  { group: 'Collection', key: 'mine_days', type: 'number', def: '7', help: 'comments older than this many days never count as new activity' },
  { group: 'Collection', key: 'devin_every_minutes', type: 'number', def: '1', help: 'Devin collector interval' },
  { group: 'Collection', key: 'github_every_minutes', type: 'number', def: '10', help: 'GitHub collector interval' },
  { group: 'Collection', key: 'reviews_every_minutes', type: 'number', def: '10', help: 'review-requests collector interval' },
  { group: 'Collection', key: 'mine_every_minutes', type: 'number', def: '5', help: 'my-tickets collector interval' },
  { group: 'Collection', key: 'tasknotes_every_minutes', type: 'number', def: '5', help: 'TaskNotes collector interval' },
  { group: 'Network', key: 'lan', type: 'enum:|on', def: 'off', help: 'on = also listen on the local network (a phone on the same wifi); other devices need the access token from the server log. Restart required' },
  { group: 'Herdr', key: 'herdr', type: 'enum:|on', def: 'off', help: 'on = the Devin runs (review, O que falta?, setup) and the Claude setup open as interactive agents in the Herdr app, in a space named like the ticket\'s workstream (one tab per session); off = headless Devin / the Claude app. Needs the Herdr app open; if it can\'t be reached the old way runs instead' },
  { group: 'Herdr', key: 'herdr_dir', type: 'text', def: 'devin_review_dir', help: 'folder where the Devin sessions opened in Herdr start (and the folder of a new space); ~ allowed. Empty = devin_review_dir' },
  { group: 'Herdr', key: 'hc_bin', type: 'text', def: 'hc on PATH', help: 'path to the hc command (herdr-core): used to tell which agent session runs in which Herdr terminal (herdr: routes, click on a session)' },
  { group: 'Herdr', key: 'herdr_bin', type: 'text', def: 'herdr-app on PATH', help: 'path to the herdr-app command' },
  { group: 'Devin', key: 'setup_agent', type: 'enum:claude|devin', def: 'claude', help: 'who the "Setup pending" badge opens to apply the CHANGELOG: claude = Claude Code app, devin = a Devin CLI session (set devin on the work machine)' },
  { group: 'Devin', key: 'devin_waiting_minutes', type: 'number', def: '2', help: 'a Devin session untouched this long is waiting on you' },
  { group: 'Devin', key: 'devin_watch', type: 'enum:|off', def: 'on', help: 'off = do not collect Devin the moment its sessions.db changes' },
  { group: 'Devin', key: 'devin_link', type: 'enum:shell|acp', def: 'shell', help: 'Devin Desktop link format: shell (3.11+) or acp (older, e.g. 3.4)' },
  { group: 'Devin', key: 'devin_bin', type: 'text', def: 'the CLI inside Devin.app, else devin on PATH', help: 'path to the devin CLI' },
  { group: 'Devin', key: 'devin_review_dir', type: 'text', def: 'none (the review buttons refuse to run)', help: 'folder where "Review no Devin" and "O que falta?" run the CLI (holds clones of every repo)' },
  { group: 'Devin', key: 'devin_review_multi_prompt', type: 'text', def: 'one consolidated review of related PRs', help: 'prompt for "Review N PRs in Devin"; {urls} is the list of PRs, one per line' },
  { group: 'Claude Code', key: 'claude_sessions', type: 'enum:|off', def: 'on', help: 'off = do not list Claude Code sessions (read from ~/.claude/projects on this machine)' },
  { group: 'Claude Code', key: 'session_routes', type: 'list', def: 'none', help: 'route sessions (Claude, Devin) that are still in the Inbox to a workstream by folder (`<folder> > <workstream slug>`, longest folder prefix wins) or by Herdr space (`herdr:<space name> > <workstream slug>`, needs the `hc` command; wins over folders); a worktree under …/worktrees/<repo>/… matches the route whose folder is named <repo>' },
  { group: 'Claude Code', key: 'claude_projects_dir', type: 'text', def: '~/.claude/projects', help: 'folder with Claude Code transcripts (<folder>/<session>.jsonl)' },
  { group: 'Claude Code', key: 'session_ignore', type: 'list', def: '/tmp, /private/tmp', help: 'folders whose sessions (Claude, Devin) are never listed, by folder prefix (default /tmp and /private/tmp; setting it replaces the default, so keep them if you still want them ignored)' },
  { group: 'Claude Code', key: 'claude_session_days', type: 'number', def: '3', help: 'only sessions with activity in the last N days are listed' },
  { group: 'Claude Code', key: 'claude_active_hours', type: 'number', def: '3', help: 'a session quiet this long is done instead of waiting on you' },
  { group: 'Sessions', key: 'waiting_days', type: 'number', def: '7', help: 'a session (Devin, Claude, sessions dump) waiting on you longer than this many days stops counting in Needs you — it stays in its workstream; a session whose ticket is already merged or closed never counts' },
  { group: 'Devin', key: 'devin_auto_review', type: 'enum:|on', def: 'off', help: 'on = a PR that requests my review (direct request) gets the Devin review started by itself, once, right after the reviews collector (max 3 per pass). Needs github_reviews on' },
  { group: 'Devin', key: 'devin_permission_mode', type: 'enum:auto|accept-edits|smart|dangerous', def: 'smart', help: 'permission mode of the headless runs (review, O que falta?, setup): headless Devin cannot ask, so the default mode (auto, read-only) rejects every command ("Running in non-interactive mode"). smart lets a fast model approve what is safe; dangerous approves everything' },
  { group: 'Devin', key: 'devin_review_model', type: 'text', def: "Devin's own default", help: 'default --model for the review' },
  { group: 'Devin', key: 'devin_review_prompt', type: 'text', def: '/code-review {url}', help: 'prompt for the review; {url} is the PR' },
  { group: 'Devin', key: 'devin_close_prompt', type: 'text', def: 'a plain-words "what is still missing to close this ticket? {url}"', help: 'prompt for "O que falta?" on a ticket; {url} is the ticket (e.g. /my-skill {url})' },
  { group: 'Devin', key: 'devin_close_model', type: 'text', def: 'devin_review_model', help: '--model for "O que falta?"' },
  { group: 'Workstreams', key: 'stale_days', type: 'number', def: '3', help: 'days without events before an active workstream shows as idle' },
  { group: 'Collection', key: 'todoist_inbox', type: 'enum:|off', def: 'on', help: 'off = only Todoist tasks with a date (overdue, today, next 21 days); on also pulls everything in the Todoist Inbox (needs TODOIST_API_TOKEN)' },
  { group: 'Collection', key: 'todoist_ignore_sections', type: 'text', def: 'dump', help: 'Todoist sections (comma-separated names) whose tasks never show up in Plate; empty = none' },
  { group: 'Workstreams', key: 'todoist_link', type: 'enum:|web', def: 'app', help: 'web = open Todoist tasks in the browser instead of the desktop app (todoist://task?id=...)' },
  { group: 'Workstreams', key: 'archive_after_days', type: 'number', def: '14', help: 'an active workstream with nothing open and no event for this many days gets an "archive?" suggestion (never archived on its own)' },
  { group: 'Workstreams', key: 'target_warn_days', type: 'number', def: '7', help: 'a board item whose "Target date" is this close (or past) gets an amber flag and moves to "Needs you / next"; 0 turns the flag off' },
  { group: 'Workstreams', key: 'doing_limit', type: 'number', def: '4', help: 'slots in "Focus now" (1-9): what I am working on right now; adding past the limit asks me to finish or drop one' },
  { group: 'Workstreams', key: 'done_days', type: 'number', def: '7', help: 'days a finished item stays under "Recently done" in a workstream' },
  { group: 'Workstreams', key: 'obsidian_vault', type: 'text', def: 'none', help: 'vault name for "+ Meeting note"' },
  { group: 'Workstreams', key: 'meeting_quickadd', type: 'text', def: 'none (no button)', help: 'QuickAdd choice name that creates a meeting note' },
  { group: 'Vault & people', key: 'tasknotes_dir', type: 'text', def: '<data>/../TaskNotes/Tasks if it exists', help: 'TaskNotes tasks folder; off disables the collector' },
  { group: 'Vault & people', key: 'people_dir', type: 'text', def: '<data>/../../Atlas/People', help: 'folder of the people notes behind a workstream\'s people:' },
  { group: 'Vault & people', key: 'teams_after_review', type: 'enum:|off', def: 'on', help: 'off = do not open the Teams draft to the PR author when I archive its Devin review session' },
  { group: 'Vault & people', key: 'people_directory', type: 'enum:|off', def: 'on (macOS dscl)', help: 'off = do not look people up in the Mac directory when creating them' },
  { group: 'Vault & people', key: 'dscl_node', type: 'text', def: '/Search', help: 'directory node for the dscl lookup' },
];
export function readSettings() {
  const src = readSources();
  return { file: path.join(DATA_DIR, 'sources.md'), schema: SETTINGS, values: Object.fromEntries(SETTINGS.map((s) => [s.key, src[s.key] ?? (s.type === 'list' ? [] : '')])), people: src.people, meeting_values: src.meeting_values };
}
// patch: {key: value}; '' / [] removes the key. Only SETTINGS keys; unknown keys and the body are kept as they are.
export function patchSources(patch) {
  const f = path.join(DATA_DIR, 'sources.md');
  let text = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '---\n\n---\n';
  for (const [k, raw] of Object.entries(patch)) {
    const def = SETTINGS.find((s) => s.key === k);
    if (!def) throw new BadRequest(`unknown setting ${k}`);
    let v = def.type === 'list' ? (Array.isArray(raw) ? raw : String(raw).split(',')).map((x) => String(x).trim()).filter(Boolean) : String(raw ?? '').trim();
    if (def.type === 'number' && v !== '' && !(Number(v) > 0)) throw new BadRequest(`${k} must be a positive number`);
    if (def.type.startsWith('enum:') && !def.type.slice(5).split('|').includes(v)) throw new BadRequest(`${k} must be one of: ${def.type.slice(5).split('|').map((x) => x || '(empty)').join(', ')}`);
    if (/[\n\r]/.test(String(v))) throw new BadRequest(`${k} must be one line`);
    const empty = Array.isArray(v) ? !v.length : v === '';
    if (empty) {
      const m = text.match(/^---\n([\s\S]*?)\n---([\s\S]*)$/);
      if (!m) continue;
      const lines = m[1].split('\n'), i = lines.findIndex((l) => l.startsWith(`${k}:`));
      if (i < 0) continue;
      let end = i + 1;
      while (end < lines.length && /^\s+\S/.test(lines[end])) end++;
      lines.splice(i, end - i);
      text = `---\n${lines.join('\n')}\n---${m[2]}`;
    } else text = patchFrontmatter(text, { [k]: v });
  }
  writeFileAtomic(f, text);
  return readSettings();
}

// Per-item annotations the UI sets on any item and collectors never overwrite (they only assign the fields they pull):
// `alias` (display name instead of `title`), `label` (free text, e.g. what a Teams chat is about), `snoozedUntil` (ISO instant;
// until then the item is not "needs you"), `remindOn` (YYYY-MM-DD: from that day on it needs you). '' / null clears a field.
const ANNOTATIONS = ['alias', 'label', 'snoozedUntil', 'activitySeen', 'remindOn'];
export function patchItem(id, patch) {
  const items = readItems(), item = items.find((i) => i.id === id);
  if (!item) throw new BadRequest('unknown item');
  for (const k of Object.keys(patch)) {
    if (!ANNOTATIONS.includes(k)) throw new BadRequest(`cannot set ${k}`);
    const v = patch[k] == null ? '' : String(patch[k]).trim();
    if ((k === 'snoozedUntil' || k === 'activitySeen') && v && Number.isNaN(Date.parse(v))) throw new BadRequest(`${k} must be an ISO date`);
    if (k === 'remindOn' && v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new BadRequest('remindOn must be YYYY-MM-DD');
    if (v) item[k] = v; else delete item[k];
  }
  item.updated = new Date().toISOString();
  writeItems(items);
  if ('snoozedUntil' in patch) appendEvent({ source: item.source, workstream: item.workstream, type: item.snoozedUntil ? 'item.snoozed' : 'item.unsnoozed', title: item.alias || item.title, ref: id, to: item.snoozedUntil || null });
  if ('remindOn' in patch) appendEvent({ source: item.source, workstream: item.workstream, type: item.remindOn ? 'item.remind' : 'item.unremind', title: item.alias || item.title, ref: id, to: item.remindOn || null });
  return item;
}

// `issue:<owner/repo>#<N>` (or the issue url itself) -> canonical issue url; the epic anchors of the routing rules
export const issueAnchorUrl = (s) => {
  const m = String(s).replace(/^issue:/, '').match(/^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/issues\/)(\d+)/);
  return m ? `https://github.com/${m[1]}/issues/${m[2]}` : null;
};
// canonical issue url -> slug, for workstreams anchored to an epic (`issue:`); archived ones claim nothing. Keys are
// lowercased: GitHub returns canonical casing but anchors and pasted urls vary, and github.com paths are case-insensitive here
export function epicAnchors(ws = readWorkstreams()) {
  const byIssue = new Map();
  for (const w of ws) if (w.state !== 'archived') for (const a of w.github) {
    if (typeof a === 'string' && a.startsWith('issue:')) { const u = issueAnchorUrl(a); if (u && !byIssue.has(u.toLowerCase())) byIssue.set(u.toLowerCase(), w.slug); }
  }
  return byIssue;
}

// Inbox GitHub items whose epic already has a workstream: the `issue:` anchors only saw the live parent chain when the
// collector created the item, so items already here (a pasted ghref, a my-tickets find) get their chain resolved now, live,
// through `gh api graphql`. One batched `resource(url:)` query per 25 items; each item is re-checked at most once a day per
// anchor set (`epicChecked` on the item), and a failed lookup backs off for 5 minutes instead of hitting gh every pass.
// The lookup only reads: applyRules re-reads items.jsonl afterwards and stamps/moves on that fresh copy, so a collector
// write landing during the gh wait is never overwritten.
const GH_ITEM_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)/i;
const EPIC_PARENTS = 'parent { url parent { url parent { url parent { url } } } }'; // same depth as collectors/github.mjs
let epicBackoff = 0;
// the "nothing looked up" result: callers pass it to applyRules(epic) when the lookup failed or was skipped, so the rules
// inside the write lock never fall back to a gh call there
export const EPIC_NONE = { sig: null, at: null, hits: new Map(), checked: new Map() };
async function epicLookup(items, wsList) {
  const none = EPIC_NONE;
  const epicWs = epicAnchors(wsList);
  if (!epicWs.size) return none;
  const sig = crypto.createHash('sha1').update([...epicWs.keys()].sort().join('\n')).digest('hex').slice(0, 12);
  const now = Date.now(), fresh = (i) => i.epicChecked?.s === sig && now - Date.parse(i.epicChecked.at) < (i.epicChecked.u ? 36e5 : 24 * 36e5); // a null result is re-checked hourly, a resolved chain daily
  const todo = items.filter((i) => !i.workstream && !i.dismissed && i.state !== 'gone' && GH_ITEM_URL.test(i.url || '') && !fresh(i));
  if (!todo.length || now < epicBackoff) return none;
  const parents = (n) => { const p = []; for (let x = n?.parent; x; x = x.parent) p.push(x.url); return p; };
  // a PR belongs to the epics of the issues it closes, an issue to its own parent chain — collectors/github.mjs semantics
  const lineage = (n) => ('closingIssuesReferences' in (n || {}) ? (n.closingIssuesReferences?.nodes || []).flatMap((c) => [c.url, ...parents(c)]) : parents(n));
  const hits = new Map(), checked = new Map(); // checked: item id -> resolved? (a null node gets the shorter re-check)
  try {
    for (let k = 0; k < todo.length; k += 25) {
      const chunk = todo.slice(k, k + 25);
      const query = `query { ${chunk.map((i, j) => `r${j}: resource(url: ${JSON.stringify(i.url)}) { ... on Issue { url ${EPIC_PARENTS} } ... on PullRequest { url closingIssuesReferences(first: 5) { nodes { url ${EPIC_PARENTS} } } } }`).join(' ')} }`;
      let stdout;
      try {
        ({ stdout } = await execFileP(process.env.PLATE_GH_BIN || 'gh', ['api', 'graphql', '-f', `query=${query}`], { timeout: 20e3, maxBuffer: 16e6 }));
      } catch (e) {
        // gh exits non-zero on partial errors (a url it can't resolve): the data is still on stdout, like gqlSafe in collectors/github.mjs
        try { const j = JSON.parse(String(e.stdout || '')); if (!j.data) throw e; stdout = JSON.stringify(j); } catch { throw e; }
      }
      const data = JSON.parse(stdout).data || {};
      chunk.forEach((i, j) => {
        const n = data[`r${j}`];
        checked.set(i.id, !!n);
        const hit = n && [canonUrl(i.url), ...lineage(n).map(canonUrl)].find((u) => epicWs.has(u.toLowerCase()));
        if (hit) hits.set(i.id, epicWs.get(hit.toLowerCase()));
      });
    }
  } catch (e) {
    epicBackoff = now + 5 * 60e3;
    log.warn(`rules: epic lookup failed (${String(e.message).split('\n')[0]}); retrying in 5 min`);
  }
  return { sig, at: new Date(now).toISOString(), hits, checked };
}
// The gh part of applyRules, for callers that can run it BEFORE taking the write lock (collector runs, Sync now):
// pass the result to applyRules(epic) and the lock is only held for the fresh read + write.
export const lookupEpicRoutes = () => epicLookup(readItems(), readWorkstreams());

// Routing rules for items already on the plate: an Inbox item whose repo matches a workstream's `repo:` anchor moves there, an
// Inbox GitHub item whose epic (`issue:` anchor, parent chain resolved live) has a workstream moves there too, and an Inbox
// session anchored to a classified item (a Devin review of a PR) follows it. Collectors only route NEW items, so this runs
// after every collector run, on Sync now, when a workstream's anchors change, and from the Inbox button. Returns the count.
// `repo:owner/name` anchors, lowercase repo -> workstream slug (first workstream wins). Also the list of repos the GitHub collector pulls.
export function repoAnchors(ws = readWorkstreams()) {
  const byRepo = new Map();
  for (const w of ws) if (w.state !== 'archived') for (const a of w.github) { const m = (typeof a === 'object' && a ? `repo:${a.repo ?? ''}` : String(a)).trim().match(/^repo:\s*([\w.-]+\/[\w.-]+)$/); if (m && !byRepo.has(m[1].toLowerCase())) byRepo.set(m[1].toLowerCase(), w.slug); }
  return byRepo;
}

// sources.md `session_routes`: `- <folder> > <workstream slug>`. A session goes to the route with the longest folder prefix of its
// `cwd` (or Devin's `devinFolder`); a Shepherdr/git worktree (`…/worktrees/<repo>/<task>`) also matches the route whose folder is named <repo>.
export function sessionRoutes() {
  const home = process.env.HOME || '';
  return asList(readSources().session_routes)
    .map((r) => (r && typeof r === 'object' ? Object.entries(r).map(([k, v]) => `${k}:${v}`)[0] : r)) // the tiny YAML reader takes `herdr:Space > slug` for a one-key map
    .map((r) => String(r).split(/\s+>\s+/)).filter((p) => p.length === 2 && p[0].trim() && p[1].trim())
    .map(([d, w]) => (/^herdr:/i.test(d.trim()) ? { herdr: d.trim().replace(/^herdr:\s*/i, '').toLowerCase(), ws: w.trim() }
      : { dir: d.trim().replace(/^~(?=$|\/)/, home).replace(/\/+$/, ''), ws: w.trim() }));
}
// sources.md `session_ignore` (default /tmp): sessions whose folder is under one of these are not listed by the collectors.
export function sessionIgnored(...folders) {
  const home = process.env.HOME || '';
  const raw = readSources().session_ignore;
  const dirs = (raw == null ? ['/tmp', '/private/tmp'] : asList(raw)).map((d) => String(d).trim().replace(/^~(?=$|\/)/, home).replace(/\/+$/, '')).filter(Boolean);
  return folders.filter(Boolean).some((f) => { f = String(f).replace(/\/+$/, ''); return dirs.some((d) => f === d || f.startsWith(d + '/')); });
}
// `herdr:<space> > <slug>` routes by the Herdr space the session was last seen in (`herdrSpace`, set by the session collectors); it beats folders.
export function routeSession(i, routes, byName = new Map()) {
  const hs = String(i.herdrSpace || '').trim().toLowerCase();
  const byHerdr = hs && routes.find((r) => r.herdr && r.herdr === hs);
  if (byHerdr) return byHerdr.ws;
  if (hs && byName.has(hs)) return byName.get(hs); // a Herdr space named like a workstream needs no route
  routes = routes.filter((r) => r.dir);
  let best = null;
  for (const folder of [i.cwd, i.devinFolder].filter(Boolean)) {
    const f = String(folder).replace(/\/+$/, '');
    for (const r of routes) if ((f === r.dir || f.startsWith(r.dir + '/')) && (!best || r.dir.length > best.dir.length)) best = r;
    if (best) break;
    const wt = f.match(/\/worktrees\/([^/]+)\//);
    if (wt) best = routes.find((r) => path.basename(r.dir) === wt[1]) || null;
    if (best) break;
  }
  if (best) return best.ws;
  // no route: a folder (or ancestor, below the home folder's direct children) named like a workstream
  const home = (process.env.HOME || '').replace(/\/+$/, '');
  for (const folder of [i.cwd, i.devinFolder].filter(Boolean)) {
    let f = String(folder).replace(/\/+$/, '');
    while (f.length > 1 && path.dirname(f) !== home && f !== home) {
      const w = byName.get(path.basename(f).toLowerCase());
      if (w) return w;
      f = path.dirname(f);
    }
  }
  return null;
}
export async function applyRules(epic) {
  const wsList = readWorkstreams();
  // the gh lookup can take seconds: callers that can run it BEFORE the write lock pass its result in (lookupEpicRoutes);
  // everyone else looks up here. Either way the fresh read below happens after the wait, so the write never sits on a stale
  // snapshot. An explicit null/EPIC_NONE skips the lookup (the caller already tried outside the lock and it failed).
  const e = epic === undefined ? await epicLookup(readItems(), wsList) : epic || EPIC_NONE;
  const items = readItems(), slugs = new Set(wsList.map((w) => w.slug));
  const byRepo = repoAnchors(wsList), routes = sessionRoutes();
  const byName = new Map(); // lowercase slug / name / project -> slug (state active only, first wins)
  for (const w of wsList) if (w.state === 'active' || !w.state) for (const k of [w.slug, w.name, w.project]) if (k && !byName.has(String(k).toLowerCase())) byName.set(String(k).toLowerCase(), w.slug);
  const byUrl = new Map(items.filter((i) => i.url && i.workstream).map((i) => [canonUrl(i.url), i.workstream]));
  let n = 0, stamped = 0;
  for (const i of items) {
    const resolved = e.checked.get(i.id);
    if (resolved !== undefined) { i.epicChecked = { s: e.sig, at: e.at, ...(resolved ? {} : { u: 1 }) }; stamped++; }
    if (i.workstream || i.dismissed || i.state === 'gone') continue; // closed/merged ones route too: a known merged PR belongs to its repo's workstream
    let target = e.hits.get(i.id) || (i.repo && byRepo.get(i.repo.toLowerCase())) || (i.anchor && byUrl.get(canonUrl(i.anchor))) || null;
    if (!target && i.source === 'session') { const w = routeSession(i, routes, byName); if (w && slugs.has(w)) target = w; }
    if (!target) continue;
    i.workstream = target; i.updated = new Date().toISOString(); n++;
    appendEvent({ source: i.source, workstream: target, type: 'item.moved', title: i.alias || i.title, ref: i.id, from: null, rule: true });
  }
  if (n || stamped) writeItems(items);
  return n;
}

// Mini-CRM: a workstream's `people: ["[[Name]]"]` are notes in the people folder (sources.md `people_dir`; default Atlas/People
// two levels above the data folder, i.e. the vault root when the data lives in x/Plate). Optional frontmatter on the note:
// `role`, `email`, `teams` (e-mail or chat url), `github`, `company`. Missing note = just the name.
export function readContacts(names) {
  const src = readSources();
  const dir = peopleDir();
  const vault = src.obsidian_vault || path.basename(path.resolve(DATA_DIR, '../..'));
  const out = {};
  for (const name of new Set(names)) {
    const f = path.join(dir, `${name.replace(/[\\/]/g, '')}.md`);
    const c = { name, vault, note: fs.existsSync(f) };
    if (c.note) {
      const { meta } = parseFrontmatter(fs.readFileSync(f, 'utf8'));
      for (const k of ['role', 'department', 'email', 'teams', 'github', 'company', 'photo']) if (meta[k]) c[k] = String(asList(meta[k])[0]);
    }
    out[name] = c;
  }
  return out;
}

// TaskNotes (Obsidian plugin) tasks folder: sources.md `tasknotes_dir` (`off` disables), else x/TaskNotes/Tasks next to the data
// folder when it exists. null = no TaskNotes here.
export function tasknotesDir() {
  const v = readSources().tasknotes_dir;
  if (String(v).toLowerCase() === 'off') return null;
  const d = v ? String(v).replace(/^~(?=$|\/)/, process.env.HOME || '') : path.resolve(DATA_DIR, '../TaskNotes/Tasks');
  return fs.existsSync(d) ? d : null;
}

const peopleDir = () => { const v = readSources().people_dir; return v ? String(v).replace(/^~(?=$|\/)/, process.env.HOME || '') : path.resolve(DATA_DIR, '../../Atlas/People'); };
const fileName = (n) => String(n).replace(/[\\/:*?"<>|#^\[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
const yaml = (v) => JSON.stringify(String(v));

// New person note in the people folder (and nothing else: linking it to a workstream is a `people` patch). Never overwrites.
// Standard properties: role, department, company, email, teams, photo (an attachment link), directory_synced (date of the last directory read).
const PERSON_KEYS = ['role', 'department', 'company', 'email', 'teams', 'photo', 'directory_synced'];
export function createPerson({ name, ...fields }) {
  const n = fileName(name);
  if (!n) throw new BadRequest('name required (or an e-mail the directory knows)');
  const dir = peopleDir();
  if (!fs.existsSync(dir)) throw new BadRequest(`people folder not found: ${dir} (set people_dir in sources.md)`);
  const f = path.join(dir, `${n}.md`);
  if (fs.existsSync(f)) throw new BadRequest(`${n} already exists`);
  const fm = PERSON_KEYS.filter((k) => fields[k] && String(fields[k]).trim()).map((k) => `${k}:${fmt(String(fields[k]).trim())}`);
  writeFileAtomic(f, `---\nin:\n  - "[[People]]"\n${fm.length ? fm.join('\n') + '\n' : ''}---\n`);
  return n;
}

// Update the standard properties of an existing person note in place (body and other properties untouched; a note without
// frontmatter gets one with its home, `in: [[People]]`).
export function patchPerson(name, fields) {
  const f = path.join(peopleDir(), `${fileName(name)}.md`);
  if (!fs.existsSync(f)) throw new BadRequest('no note for this person');
  let text = fs.readFileSync(f, 'utf8');
  if (!/^---\n[\s\S]*?\n---/.test(text)) text = `---\nin:\n  - "[[People]]"\n---\n${text}`;
  const patch = Object.fromEntries(PERSON_KEYS.filter((k) => fields[k]).map((k) => [k, String(fields[k]).trim()]));
  writeFileAtomic(f, patchFrontmatter(text, patch));
  return patch;
}

// Attachments live in <vault>/x/Attachments; returns the file name
export function saveAttachment(fileBase, buf, ext = 'jpg') {
  const dir = path.resolve(DATA_DIR, '../Attachments');
  fs.mkdirSync(dir, { recursive: true });
  const name = `${fileName(fileBase)}.${ext}`;
  fs.writeFileSync(path.join(dir, name), buf);
  return name;
}

// New TaskNotes task (the plugin's own format: tag `task`, status open, `projects: ["[[Project]]"]`), written into the tasks folder;
// the tasknotes collector then brings it in. `workstream` picks the project link (its `project:` or name).
export function createTask({ title, due, workstream }) {
  const t = String(title || '').trim();
  if (!t) throw new BadRequest('title required');
  if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) throw new BadRequest('due must be YYYY-MM-DD');
  const dir = tasknotesDir();
  if (!dir) throw new BadRequest('no TaskNotes folder here (set tasknotes_dir in sources.md)');
  const ws = workstream ? readWorkstreams().find((w) => w.slug === workstream) : null;
  if (workstream && !ws) throw new BadRequest('unknown workstream');
  let f = path.join(dir, `${fileName(t) || 'Task'}.md`);
  for (let n = 2; fs.existsSync(f); n++) f = path.join(dir, `${fileName(t)} ${n}.md`);
  const now = new Date().toISOString();
  writeFileAtomic(f, ['---', `title: ${yaml(t)}`, 'status: open', 'priority: normal', ...(due ? [`due: ${due}`, `scheduled: ${due}`] : []),
    `dateCreated: ${now}`, `dateModified: ${now}`, 'tags:', '  - task', ...(ws ? ['projects:', `  - ${yaml(`[[${ws.project || ws.name}]]`)}`] : []), '---', ''].join('\n'));
  appendEvent({ source: 'tasknotes', workstream: ws?.slug ?? null, type: 'task.new', title: t, ref: path.basename(f, '.md') });
  return path.basename(f);
}

// ---------- lifecycle: active -> paused -> done -> archived ----------
// paused/done/archived workstreams stay out of "Needs you"; done hide from the map ("Show done"); archived leave every view
// (map, Inbox, counts, search) and are listed in the Archive, where they can be restored. New GitHub items never route into one.
const descendants = (all, slug) => { const out = []; const walk = (s) => all.filter((w) => w.parent === s).forEach((c) => { if (!out.includes(c.slug) && c.slug !== slug) { out.push(c.slug); walk(c.slug); } }); walk(slug); return out; };
const OPEN = (i) => i.state !== 'done' && i.state !== 'gone' && !i.dismissed;
// what archiving has to ask about: things that can still be done (tasks, open tickets/PRs, sessions). A pasted link, Teams chat or
// note is a reference, not a pending item: it stays in the archived workstream instead of being offered for moving.
const PENDING = (i) => OPEN(i) && !(MANUAL_SOURCES.includes(i.source) && i.source !== 'ghref');
// what archiving this workstream would touch, for the confirmation dialog
export function archivePreview(slug) {
  const all = readWorkstreams(), ws = all.find((w) => w.slug === slug);
  if (!ws) throw new BadRequest('unknown workstream');
  const kids = descendants(all, slug).filter((s) => all.find((w) => w.slug === s).state !== 'archived');
  const ids = new Set([slug, ...kids]), items = readItems().filter((i) => ids.has(i.workstream) && PENDING(i));
  return { slug, name: ws.name, children: kids.map((s) => ({ slug: s, name: all.find((w) => w.slug === s).name })), open: items.length, kinds: items.reduce((m, i) => { const k = i.source === 'session' ? 'sessions' : i.source === 'todoist' || i.source === 'tasknotes' ? 'tasks' : /\/pull\//.test(i.url || '') ? 'PRs' : 'other'; m[k] = (m[k] || 0) + 1; return m; }, {}) };
}
// items: 'inbox' (default) | 'keep' (stay in the archived workstream, hidden with it) | 'ws' + `to` (another workstream)
export function archiveWorkstream(slug, { items: what = 'inbox', to, cascade = true } = {}) {
  const all = readWorkstreams(), ws = all.find((w) => w.slug === slug);
  if (!ws) throw new BadRequest('unknown workstream');
  if (ws.state === 'archived') throw new BadRequest('already archived');
  const kids = descendants(all, slug), targets = new Set(cascade ? [slug, ...kids] : [slug]);
  let dest = null;
  if (what === 'ws') {
    dest = all.find((w) => w.slug === to);
    if (!dest || targets.has(dest.slug) || dest.state === 'archived') throw new BadRequest('pick another workstream to move the open items to');
  } else if (what !== 'inbox' && what !== 'keep') throw new BadRequest('items must be inbox, keep or ws');
  const moved = [];
  if (what !== 'keep') {
    const items = readItems();
    for (const i of items) {
      if (!targets.has(i.workstream) || !PENDING(i)) continue;
      moved.push({ id: i.id, from: i.workstream }); i.workstream = dest ? dest.slug : null; i.updated = new Date().toISOString();
      appendEvent({ source: i.source, workstream: i.workstream, type: 'item.moved', title: i.title, ref: i.id, from: moved[moved.length - 1].from });
    }
    if (moved.length) writeItems(items);
  }
  const day = today();
  for (const s of targets) {
    const w = all.find((x) => x.slug === s);
    if (w.state === 'archived') continue;
    writeFileAtomic(wsFile(s), patchFrontmatter(fs.readFileSync(wsFile(s), 'utf8'), { state: 'archived', archivedAt: day, archivedFrom: w.state, ...(s !== slug ? { archivedWith: slug } : {}) }));
    appendEvent({ source: 'plate', workstream: s, type: 'workstream.archived', title: w.name, ref: s });
    try { setDoing('ws', s, false); setTop3(day, 'ws', s, false); } catch { /* not pinned */ }
  }
  if (!cascade) for (const c of all.filter((w) => w.parent === slug)) writeFileAtomic(wsFile(c.slug), patchFrontmatter(fs.readFileSync(wsFile(c.slug), 'utf8'), { parent: ws.parent || '' })); // the children move up one level
  return { archived: [...targets], moved, reparented: !cascade ? all.filter((w) => w.parent === slug).map((w) => w.slug) : [] };
}
export function restoreWorkstream(slug) {
  const all = readWorkstreams(), ws = all.find((w) => w.slug === slug);
  if (!ws || ws.state !== 'archived') throw new BadRequest('not an archived workstream');
  const back = [slug, ...all.filter((w) => w.state === 'archived' && w.archivedWith === slug).map((w) => w.slug)];
  for (const s of back) {
    const w = all.find((x) => x.slug === s), prev = ['active', 'paused', 'done'].includes(w.archivedFrom) ? w.archivedFrom : 'active';
    const parent = w.parent && all.find((x) => x.slug === w.parent)?.state === 'archived' && !back.includes(w.parent) ? '' : undefined; // a parent that stays archived: come back as a root
    writeFileAtomic(wsFile(s), patchFrontmatter(fs.readFileSync(wsFile(s), 'utf8'), { state: prev, archivedAt: '', archivedFrom: '', archivedWith: '', ...(parent !== undefined ? { parent } : {}) }));
    appendEvent({ source: 'plate', workstream: s, type: 'workstream.restored', title: w.name, ref: s });
  }
  return { restored: back };
}

// Mark a TaskNotes task done (or reopen it) in its own .md, like the plugin does: `status` + `completedDate`. A recurring
// task instead records one occurrence in `complete_instances` and moves `scheduled`/`due` to the next one — the series
// stays open (lib/taskrecurrence.mjs ports the plugin's recurrence math). The item flips at once; the collector confirms.
const YAML_PLAIN = /^[A-Za-z0-9][A-Za-z0-9_.\/+&()=;,:@-]*$/;
const yamlScalar = (v) => { const s = String(v); return YAML_PLAIN.test(s) && !s.includes(': ') ? s : JSON.stringify(s); };
// line-level frontmatter patch for task files: scalars stay on one line, string arrays become block lists (`key: []` when empty)
function patchTaskFrontmatter(head, tail, patch) {
  const lines = head.split('\n');
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    const idx = lines.findIndex((l) => l.startsWith(`${k}:`));
    // drop an old block list: `- ` items at any indent plus blank/comment lines between them; trailing blanks stay
    let end = idx + 1, lastItem = -1;
    if (idx >= 0) for (let j = idx + 1; j < lines.length; j++) {
      if (/^\s*-\s/.test(lines[j])) { lastItem = j; continue; }
      if (/^\s*(#.*)?$/.test(lines[j])) continue;
      break;
    }
    if (lastItem >= 0) end = lastItem + 1;
    const out = Array.isArray(v)
      ? (v.length ? [`${k}:`, ...v.map((x) => `  - ${yamlScalar(x)}`)] : [`${k}: []`])
      : [`${k}: ${yamlScalar(v)}`];
    if (idx < 0) lines.push(...out); else lines.splice(idx, end - idx, ...out);
  }
  return `---\n${lines.join('\n')}\n---${tail}`;
}
export function setTaskDone(id, done) {
  const items = readItems(), item = items.find((i) => i.id === id && i.source === 'tasknotes');
  const dir = tasknotesDir();
  if (!item || !dir) throw new BadRequest('not a TaskNotes task');
  const f = path.resolve(dir, id.slice('tasknotes:'.length));
  if (!f.startsWith(path.resolve(dir) + path.sep) || !f.endsWith('.md') || !fs.existsSync(f)) throw new BadRequest('task file not found');
  const text = fs.readFileSync(f, 'utf8');
  const m = text.match(/^---\n([\s\S]*?)\n---(\n?[\s\S]*)$/);
  if (!m) throw new BadRequest('task has no frontmatter');
  const now = new Date().toISOString();
  // the file decides, not the cached item: recurrence added in Obsidian since the last collect must not close the series
  const { meta } = parseFrontmatter(text);
  if (meta.recurrence) {
    item.recurring = true;
    // a rescheduled occurrence (by hand or Google Calendar sync) carries its own fields; Plate does not model that, so leave it to Obsidian
    if (meta.recurrence_original_date || meta.googleCalendarExceptionOriginalScheduled || asList(meta.googleCalendarMovedOriginalDates).length) {
      throw new BadRequest('this recurring task has a rescheduled occurrence: complete it in Obsidian');
    }
    let r;
    try { r = recurringInstancePatch(meta, !!done, today()); } catch (e) { throw new BadRequest(e.message); }
    if (!r) throw new BadRequest('no occurrence of this series to update');
    writeFileAtomic(f, patchTaskFrontmatter(m[1], m[2], { ...r.fm, dateModified: now }));
    const effDue = r.fm.due ?? meta.due, effSched = r.fm.scheduled ?? meta.scheduled;
    const nd = datePart(effSched) || datePart(effDue); // recurring: scheduled is the occurrence
    if (nd) item.due = nd; else delete item.due;
    const st = r.fm.status ?? meta.status;
    item.state = /^(done|completed|cancelled|canceled|resolved)$/i.test(String(st || '')) ? 'done' : 'open';
    item.updated = now;
    writeItems(items);
    appendEvent({ source: 'tasknotes', workstream: item.workstream, type: done ? 'task.done' : 'task.reopened', title: item.title, ref: id, instance: r.instance });
    return item;
  }
  const keep = m[1].split('\n').filter((l) => !/^(status|completedDate|dateModified):/.test(l));
  const head = [...keep, `status: ${done ? 'done' : 'open'}`, ...(done ? [`completedDate: ${today()}`] : []), `dateModified: ${now}`];
  writeFileAtomic(f, `---\n${head.join('\n')}\n---${m[2]}`);
  item.state = done ? 'done' : 'open'; item.updated = now;
  writeItems(items);
  appendEvent({ source: 'tasknotes', workstream: item.workstream, type: 'item.state', title: item.title, ref: id, from: done ? 'open' : 'done', to: done ? 'done' : 'open' });
  return item;
}

// Closes (or reopens) a Todoist task through the REST API; needs TODOIST_API_TOKEN in the server's environment. A recurring task moves to its next date on Todoist's side: the next Sync shows it again.
export async function setTodoistDone(id, done) {
  const items = readItems(), item = items.find((i) => i.id === id && i.source === 'todoist');
  if (!item) throw new BadRequest('not a Todoist task');
  const token = process.env.TODOIST_API_TOKEN;
  if (!token) throw new BadRequest('TODOIST_API_TOKEN is not set in the environment of the Plate server');
  const base = process.env.TODOIST_API_BASE || 'https://api.todoist.com/api/v1';
  const r = await fetch(`${base}/tasks/${encodeURIComponent(id.slice('todoist:'.length))}/${done ? 'close' : 'reopen'}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new BadRequest(`Todoist answered ${r.status}`);
  const now = new Date().toISOString(), fresh = readItems(), cur = fresh.find((i) => i.id === id) || item;
  cur.state = done ? 'done' : 'open'; cur.updated = now;
  writeItems(fresh);
  appendEvent({ source: 'todoist', workstream: cur.workstream, type: 'item.state', title: cur.title, ref: id, from: done ? 'open' : 'done', to: done ? 'done' : 'open' });
  return cur;
}

// Backlog of bug/feature requests about Plate itself: `<data>/requests.md`, one `- [ ]` entry per request (continuation lines indented).
// The Submit button appends; the `plate` skill reads the open ones and ticks them off when implemented.
const requestsFile = () => path.join(DATA_DIR, 'requests.md');
const REQ = /^- \[( |x)\] (\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?) · (bug|feature) · (.*)$/;
export function readRequests() {
  let txt = '';
  try { txt = fs.readFileSync(requestsFile(), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of txt.split('\n')) {
    const m = line.match(REQ);
    if (m) out.push({ index: out.length, done: m[1] === 'x', at: m[2], kind: m[3], text: m[4] });
    else if (out.length && /^ {2}\S/.test(line)) out[out.length - 1].text += '\n' + line.slice(2);
  }
  return out;
}
export function addRequest({ kind, text }) {
  const t = String(text || '').trim();
  if (!t) throw new BadRequest('text required');
  if (!['bug', 'feature'].includes(kind)) throw new BadRequest('kind must be bug or feature');
  const f = requestsFile(), now = new Date(), at = `${today()} ${now.toTimeString().slice(0, 5)}`;
  const [first, ...rest] = t.split('\n').map((l) => l.trimEnd());
  const entry = [`- [ ] ${at} · ${kind} · ${first}`, ...rest.filter((l) => l.trim()).map((l) => `  ${l}`)].join('\n') + '\n';
  let cur = '';
  try { cur = fs.readFileSync(f, 'utf8'); } catch { cur = `---\ntags:\n  - ai-generated\n---\nBug reports e feature requests do Plate, mais novo embaixo. \`- [ ]\` = aberto; a skill \`plate\` lê os abertos, implementa e marca \`[x]\`. Entram pelo botão Submit do Plate ou à mão.\n\n`; }
  writeFileAtomic(f, cur.replace(/\n*$/, '\n') + entry);
  appendEvent({ source: 'note', workstream: null, type: 'request.new', title: first, ref: kind });
  return readRequests().pop();
}
export function toggleRequest(index, done) {
  const f = requestsFile();
  let lines;
  try { lines = fs.readFileSync(f, 'utf8').split('\n'); } catch { throw new BadRequest('no requests yet'); }
  let n = -1;
  for (let i = 0; i < lines.length; i++) if (REQ.test(lines[i]) && ++n === Number(index)) {
    lines[i] = lines[i].replace(/^- \[[ x]\]/, done ? '- [x]' : '- [ ]');
    writeFileAtomic(f, lines.join('\n'));
    return true;
  }
  throw new BadRequest('unknown request');
}

// Evidence images for a request: `<data>/requests-img/req-<stamp>-<n>.<ext>`, referenced in the request text as `![[req-….png]]`
// (Obsidian resolves the embed by file name; an agent reads the file from that folder).
const IMG_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const imgDir = () => path.join(DATA_DIR, 'requests-img');
export function saveRequestImage(dataUrl) {
  const m = String(dataUrl || '').match(/^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!m || !IMG_EXT[m[1]]) throw new BadRequest('png, jpeg, gif or webp image required');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 6e6) throw new BadRequest('image larger than 6 MB');
  fs.mkdirSync(imgDir(), { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  let n = 1, name;
  do name = `req-${stamp}-${n++}.${IMG_EXT[m[1]]}`; while (fs.existsSync(path.join(imgDir(), name)));
  fs.writeFileSync(path.join(imgDir(), name), buf);
  return name;
}
export function readRequestImage(name) {
  if (!/^req-\d{12}-\d+\.(png|jpg|gif|webp)$/.test(String(name))) throw new BadRequest('bad image name');
  const f = path.join(imgDir(), name);
  if (!fs.existsSync(f)) throw new BadRequest('no such image');
  return { buf: fs.readFileSync(f), type: Object.entries(IMG_EXT).find(([, e]) => e === name.split('.').pop())[0] };
}

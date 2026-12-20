// PLAT-9 prototype: snapshot of the REAL plate data, read-only, into data.js (gitignored: personal data).
// Usage: node prototype/plat-9/build.mjs   (PLATE_DATA_DIR=… to pick another folder)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const { readItems, readWorkstreams, needsYou, today, waitingDays, readSources } = await import('../../lib/store.mjs');
const t = today(), all = readItems();
const quiet = new Set(readWorkstreams().filter((w) => w.state !== 'active').map((w) => w.slug));
const wsName = Object.fromEntries(readWorkstreams().map((w) => [w.slug, w.name]));
const byUrl = new Map(all.filter((i) => i.url).map((i) => [i.url, i]));
const src = readSources();
const items = all.filter((i) => i.state !== 'gone' && i.state !== 'done' && !i.dismissed).map((i) => ({
  id: i.id, source: i.source, kind: i.kind, tool: i.tool, title: i.alias || i.title, due: i.due || null, target: i.target || null,
  state: i.state, turn: i.turn, repo: i.repo, number: i.number, ghState: i.ghState, status: i.status, reviewMe: !!i.reviewMe,
  activity: i.activity && i.activity.at > (i.activitySeen || '') ? { at: i.activity.at, by: i.activity.by || i.activity.user || null } : null, recurring: !!i.recurring, snoozed: !!i.snoozedUntil && Date.parse(i.snoozedUntil) > Date.now(),
  priority: i.priority || null, lastActivity: i.lastActivity || null, waitingSince: i.waitingSince || null,
  workstream: i.workstream ? wsName[i.workstream] || i.workstream : null,
  needsYou: needsYou(i, t, { byUrl, waitingDays: waitingDays() }) && !quiet.has(i.workstream),
})).filter((i) => !i.workstream || !quiet.has(Object.keys(wsName).find((k) => wsName[k] === i.workstream)));
fs.writeFileSync(path.join(here, 'data.js'), `window.PLATE = ${JSON.stringify({ today: t, targetWarnDays: Number(src.target_warn_days) || 7, builtAt: new Date().toISOString(), items })};\n`);
console.log(`${items.length} open items, ${items.filter((i) => i.needsYou).length} need you → data.js`);

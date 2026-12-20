// shared by both drawings: what counts as "time sensitive" (the rule is the same, only the presentation differs)
const P = window.PLATE, T = P.today;
const days = (d) => Math.round((Date.parse(d) - Date.parse(T)) / 864e5);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
// time sensitive = a clock is running (due / target within 7d, overdue) or a person is waiting on you (review request, new comment)
function ts(i) {
  const out = [];
  if (i.snoozed) return null;
  if (i.due && (i.source === 'todoist' || i.source === 'tasknotes')) { const d = days(i.due); if (d <= 7) out.push({ lvl: d <= 0 ? 'now' : d <= 2 ? 'soon' : 'week', d, why: d < 0 ? `overdue ${-d}d` : d === 0 ? 'due today' : `due in ${d}d`, kind: 'clock' }); }
  if (i.target) { const d = days(i.target); if (d <= P.targetWarnDays) out.push({ lvl: d <= 0 ? 'now' : d <= 2 ? 'soon' : 'week', d, why: d < 0 ? `${-d}d past target` : d === 0 ? 'target today' : `target in ${d}d`, kind: 'clock' }); }
  if (i.reviewMe) out.push({ lvl: 'soon', d: 0, why: 'review requested of you', kind: 'person' });
  if (i.activity) out.push({ lvl: 'soon', d: 0, why: `${i.activity.by || 'someone'} commented`, kind: 'person' });
  if (!out.length) return null;
  const rank = { now: 0, soon: 1, week: 2 };
  return out.sort((a, b) => rank[a.lvl] - rank[b.lvl] || a.d - b.d)[0];
}
const STALE = 14; // overdue by more than this = probably not urgent any more, a decision (do / drop / reschedule)
const KIND = { todoist: 'Todoist', tasknotes: 'TaskNote', session: 'Session', github: 'GitHub', note: 'Note' };
const label = (i) => KIND[i.source] || i.source;
const sessionAge = (i) => { const s = Date.parse(i.waitingSince || i.lastActivity || 0); return s ? Math.max(0, Math.round((Date.parse(T) - s) / 864e5)) : null; };
// today's Needs-you order in Plate (public/index.html byDue): kind order (sessions first), then due date
const ORDER = { session: 0, github: 4, note: 3 };
const todayOrder = (a, b) => (ORDER[a.source] ?? 7) - (ORDER[b.source] ?? 7) || (a.due || '9').localeCompare(b.due || '9');
const BASE_CSS = `
:root{--bg:#07100f;--surface:rgba(255,255,255,.035);--surface-2:rgba(255,255,255,.06);--line:rgba(255,255,255,.08);--line-2:rgba(255,255,255,.14);--text:#eef3f1;--text-2:#b7c4c0;--text-3:#7f8e8a;--accent:#ffa56e;--accent-soft:rgba(255,165,110,.14);--accent-line:rgba(255,165,110,.45);--late:#ff6b6b;--today:#ffd166;--todo:#7bd88f;--sess:#b69cf5}
*{box-sizing:border-box}body{margin:0;font:14px/1.4 -apple-system,system-ui,sans-serif;color:var(--text);min-height:100vh;background:radial-gradient(900px 500px at 10% -10%,rgba(123,216,143,.10),transparent 60%),radial-gradient(800px 500px at 110% 0%,rgba(255,165,110,.08),transparent 60%),var(--bg)}
header{padding:14px 20px;border-bottom:1px solid var(--line);display:flex;gap:14px;align-items:center;flex-wrap:wrap}header h1{font-size:15px;margin:0}header a{color:var(--text-2)}
main{padding:16px 20px 60px;max-width:980px}.note{color:var(--text-2);max-width:760px;margin:0 0 14px}.note b{color:var(--text)}
.warn{font-size:12px;color:var(--text-3)}
.btns{display:flex;gap:6px;margin:0 0 14px}.btns button{font:inherit;color:var(--text-2);background:var(--surface);border:1px solid var(--line);border-radius:999px;padding:5px 12px;cursor:pointer}.btns button.on{color:var(--text);border-color:var(--accent-line);background:var(--accent-soft)}
.chip{display:inline-block;font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--line-2);color:var(--text-2);white-space:nowrap}
.chip.late{color:var(--late);border-color:rgba(255,107,107,.5)}.chip.today{color:var(--today);border-color:rgba(255,209,102,.5)}.chip.need{color:var(--accent);border-color:var(--accent-line)}.chip.dim{color:var(--text-3)}
.card{background:var(--surface-2);border:1px solid var(--line);border-left:3px solid var(--line-2);border-radius:10px;padding:9px 12px;margin:0 0 7px;display:flex;gap:10px;align-items:flex-start}
.card.k-todoist,.card.k-tasknotes{border-left-color:var(--todo)}.card.k-session{border-left-color:var(--sess)}
.card .body{flex:1;min-width:0}.card .kind{font-size:11px;color:var(--text-3);text-transform:uppercase;letter-spacing:.04em}.card .t{font-weight:550;margin:1px 0 5px}.chips{display:flex;gap:5px;flex-wrap:wrap;align-items:center}
.why{font-size:12px;color:var(--text-3);margin-top:4px}
h2{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--text-3);margin:20px 0 8px;font-weight:600}
`;

document.addEventListener('DOMContentLoaded',()=>{const e=document.getElementById('snap');if(e)e.textContent=`prototype · real data snapshot of ${P.today} (built ${P.builtAt.slice(0,16).replace('T',' ')}Z), read-only · not the app`});

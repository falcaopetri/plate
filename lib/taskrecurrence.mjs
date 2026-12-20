// Recurring TaskNotes tasks: completing one occurrence writes `complete_instances`, never `status: done` on the
// series. This is a compact port of the plugin's own model (@tasknotes/model + rrule, TaskNotes
// src/services/task-service/taskRecurringPlanning.ts) covering the RRULE subset the plugin's presets write
// (DTSTART;FREQ=DAILY|WEEKLY|MONTHLY|YEARLY;INTERVAL;BYDAY;BYMONTHDAY;BYMONTH;COUNT;UNTIL;WKST). Occurrences are
// UTC calendar dates, like the plugin's. Materialized occurrence notes and Google Calendar exception fields are
// out of scope: the file keeps working, the plugin reconciles them on its next read.
const DAY = 864e5;
const WK = { MO: 0, TU: 1, WE: 2, TH: 3, FR: 4, SA: 5, SU: 6 };
const CLOSED = /^(done|completed|cancelled|canceled|resolved)$/i;

export const datePart = (v) => (String(v || '').match(/^\d{4}-\d{2}-\d{2}/) || [null])[0];
const s2d = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const d2s = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => d2s(new Date(s2d(s).getTime() + n * DAY));
const strList = (v) => (Array.isArray(v) ? v : v ? [v] : []).map((x) => datePart(x)).filter(Boolean);

function rruleDate(v, endOfDay = false) {
  const y = +v.slice(0, 4), mo = +v.slice(4, 6) - 1, d = +v.slice(6, 8);
  if (v.length === 8) return new Date(Date.UTC(y, mo, d, endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0));
  return new Date(Date.UTC(y, mo, d, +(v.slice(9, 11) || 0), +(v.slice(11, 13) || 0), +(v.slice(13, 15) || 0)));
}

// "DTSTART:20261114;FREQ=WEEKLY;INTERVAL=1;BYDAY=SA" (also RRULE: prefixed or multi-line iCal style)
export function parseRecurrence(recurrence) {
  if (typeof recurrence !== 'string' || !recurrence.includes('FREQ=')) return null;
  let text = recurrence, dtstart = null;
  const dm = text.match(/DTSTART(?:;[^:;\n]+)?:(\d{8}(?:T\d{6}Z?)?)/);
  if (dm) { dtstart = dm[1]; text = text.replace(dm[0], ''); }
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('RRULE:'));
  if (line) text = line.slice(6);
  const parts = {};
  for (const p of text.split(';')) {
    const i = p.indexOf('=');
    if (i > 0) parts[p.slice(0, i).trim().toUpperCase()] = p.slice(i + 1).trim();
  }
  const freq = (parts.FREQ || '').toUpperCase();
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) return null;
  const SUPPORTED = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'BYMONTHDAY', 'BYMONTH', 'BYSETPOS', 'COUNT', 'UNTIL', 'WKST']);
  if (Object.keys(parts).some((k) => !SUPPORTED.has(k))) return null; // BYHOUR, BYYEARDAY, RDATE…: refuse, never guess
  const byday = [];
  for (const t of (parts.BYDAY || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = t.match(/^(-?\d+)?([A-Z]{2})$/i);
    if (!m || WK[m[2].toUpperCase()] == null) return null;
    byday.push({ ord: m[1] ? parseInt(m[1], 10) : 0, wd: WK[m[2].toUpperCase()] });
  }
  const nums = (v) => (v || '').split(',').map((s) => parseInt(s, 10)).filter(Number.isFinite);
  const bymonthday = nums(parts.BYMONTHDAY), bymonth = nums(parts.BYMONTH), bysetpos = nums(parts.BYSETPOS);
  // combinations this port does not model: refuse them so ✓ never writes a wrong date
  if ((freq === 'DAILY' || freq === 'WEEKLY') && (bymonth.length || bymonthday.length || bysetpos.length)) return null;
  if (freq === 'YEARLY' && ((bymonthday.length && !bymonth.length) || (byday.length && !bymonth.length))) return null;
  if (bysetpos.length && !((freq === 'MONTHLY' || freq === 'YEARLY') && byday.length && !bymonthday.length && byday.every((b) => !b.ord))) return null;
  const count = parts.COUNT ? parseInt(parts.COUNT, 10) : null;
  const until = parts.UNTIL ? rruleDate(parts.UNTIL, true) : null;
  return {
    freq, interval: Math.max(1, parseInt(parts.INTERVAL, 10) || 1), byday,
    bymonthday, bymonth, bysetpos,
    count: count > 0 ? count : null, untilMs: until ? until.getTime() : null,
    wkst: (parts.WKST || 'MO').toUpperCase() === 'SU' ? 6 : 0,
    hasDtstart: !!dtstart,
    dtstart: dtstart ? d2s(rruleDate(dtstart)) : null, dt: dtstart ? rruleDate(dtstart) : null,
  };
}

// the plugin falls back to scheduled/dateCreated when the rule has no DTSTART
function getRule(task) {
  const rule = parseRecurrence(task.recurrence);
  if (rule && !rule.dtstart) {
    const fb = datePart(task.scheduled) || datePart(task.dateCreated);
    if (fb) { rule.dtstart = fb; rule.dt = s2d(fb); }
  }
  return rule;
}

const lookAheadDays = (rule) => {
  const i = rule.interval;
  if (rule.freq === 'DAILY') return Math.max(30, i * 2);
  if (rule.freq === 'WEEKLY') return Math.max(90, i * 14);
  if (rule.freq === 'MONTHLY') return Math.max(400, i * 62);
  return Math.max(800, i * 732); // YEARLY
};

const weekday = (d) => (d.getUTCDay() + 6) % 7; // MO=0
function weekStart(d, wkst) {
  return new Date(d.getTime() - ((weekday(d) - wkst + 7) % 7) * DAY);
}
// does `dom` of month (y, mo 1-based) match the BYDAY list? ord: 0 = every, n = nth, -n = nth from end
function bydayDomHit(y, mo, dom, wd, entries) {
  for (const e of entries) {
    if (e.wd !== wd) continue;
    if (!e.ord) return true;
    const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    let idx = 0, tot = 0;
    for (let dd = 1; dd <= dim; dd++) if (weekday(new Date(Date.UTC(y, mo - 1, dd))) === e.wd) { tot++; if (dd <= dom) idx++; }
    if (e.ord > 0 ? idx === e.ord : idx === tot + e.ord + 1) return true;
  }
  return false;
}
const dimOf = (y, mo) => new Date(Date.UTC(y, mo, 0)).getUTCDate();
// BYSETPOS picks inside the frequency period (the month for MONTHLY, the year for YEARLY) from the days the
// BYDAY list generates. Only the plugin's own shape is supported (BYDAY without ordinals, no BYMONTHDAY);
// anything else matches nothing, so the task is refused instead of rescheduled to a wrong date.
function bysetPosHit(rule, y, mo, d) {
  if (!rule.byday.length || rule.byday.some((e) => e.ord) || rule.bymonthday.length) return false;
  const wds = new Set(rule.byday.map((b) => b.wd)), cands = [];
  if (rule.freq === 'MONTHLY') {
    for (let dd = 1; dd <= dimOf(y, mo); dd++) { const cd = new Date(Date.UTC(y, mo - 1, dd)); if (wds.has(weekday(cd))) cands.push(d2s(cd)); }
  } else {
    for (let mm = 1; mm <= 12; mm++) {
      if (rule.bymonth.length && !rule.bymonth.includes(mm)) continue;
      for (let dd = 1; dd <= dimOf(y, mm); dd++) { const cd = new Date(Date.UTC(y, mm - 1, dd)); if (wds.has(weekday(cd))) cands.push(d2s(cd)); }
    }
  }
  const s = d2s(d);
  return rule.bysetpos.some((p) => p > 0 ? cands[p - 1] === s : cands[cands.length + p] === s);
}
function domMatch(rule, base, y, mo, dom, wd, d) {
  if (rule.bysetpos.length) return bysetPosHit(rule, y, mo, d);
  if (rule.bymonthday.length) { const dim = dimOf(y, mo); return rule.bymonthday.some((n) => (n > 0 ? dom === n : dom === dim + n + 1)); }
  if (rule.byday.length) return bydayDomHit(y, mo, dom, wd, rule.byday);
  return dom === base.getUTCDate();
}
function matchDay(rule, base, d) {
  if (rule.bysetpos.length && (rule.freq === 'DAILY' || rule.freq === 'WEEKLY')) return false; // unsupported: refuse, never guess
  const y = d.getUTCFullYear(), mo = d.getUTCMonth() + 1, dom = d.getUTCDate(), wd = weekday(d);
  switch (rule.freq) {
    case 'DAILY': {
      if (rule.byday.length && !rule.byday.some((b) => b.wd === wd)) return false;
      return Math.round((d - base) / DAY) % rule.interval === 0;
    }
    case 'WEEKLY': {
      const wds = rule.byday.length ? new Set(rule.byday.map((b) => b.wd)) : new Set([weekday(base)]);
      if (!wds.has(wd)) return false;
      return Math.round((weekStart(d, rule.wkst) - weekStart(base, rule.wkst)) / (7 * DAY)) % rule.interval === 0;
    }
    case 'MONTHLY': {
      if (rule.bymonth.length && !rule.bymonth.includes(mo)) return false;
      if (((y * 12 + mo) - (base.getUTCFullYear() * 12 + base.getUTCMonth() + 1)) % rule.interval !== 0) return false;
      return domMatch(rule, base, y, mo, dom, wd, d);
    }
    case 'YEARLY': {
      if ((y - base.getUTCFullYear()) % rule.interval !== 0) return false;
      // with BYSETPOS the candidate set spans the year, so BYMONTH/default-month gating happens inside it
      if (!rule.bysetpos.length && (rule.bymonth.length ? !rule.bymonth.includes(mo) : mo !== base.getUTCMonth() + 1)) return false;
      return domMatch(rule, base, y, mo, dom, wd, d);
    }
  }
  return false;
}

// occurrence dates (YYYY-MM-DD, UTC) in [fromStr, toStr]; COUNT/UNTIL are enforced from DTSTART, like rrule
export function occurrences(rule, fromStr, toStr) {
  if (!rule || !fromStr || !toStr || fromStr > toStr) return [];
  const from = s2d(fromStr), to = s2d(toStr);
  const dtDay = rule.dtstart ? s2d(rule.dtstart) : null;
  const base = dtDay || from;
  // COUNT counts from DTSTART, so a windowed query still walks from it when it is older than `from`
  const d = new Date(dtDay && dtDay < from ? dtDay.getTime() : from.getTime());
  const out = [];
  let seen = 0;
  for (; d <= to; d.setUTCDate(d.getUTCDate() + 1)) {
    if (dtDay && d < dtDay) continue;
    if (rule.untilMs != null && d.getTime() > rule.untilMs) break; // no occurrence can come after UNTIL
    if (!matchDay(rule, base, d)) continue;
    seen++;
    if (rule.count && seen > rule.count) break;
    const s = d2s(d);
    if (s >= fromStr && s <= toStr) out.push(s);
  }
  return out;
}

// first occurrence on/after minStr that is not in complete_instances/skipped_instances (scheduled anchor),
// or the plugin's completion-anchor rule (first after DTSTART, >= min, not skipped)
export function nextUncompleted(task, minStr) {
  const rule = getRule(task), min = datePart(minStr);
  if (!rule || !min) return null;
  const look = lookAheadDays(rule);
  if ((task.recurrence_anchor || 'scheduled') === 'completion') {
    const start = rule.dtstart || min, skipped = new Set(strList(task.skipped_instances));
    for (const s of occurrences(rule, start, addDays(start, look))) {
      if (s >= min && s2d(s).getTime() > (rule.dt ? rule.dt.getTime() : -Infinity) && !skipped.has(s)) return s;
    }
    return null;
  }
  const processed = new Set([...strList(task.complete_instances), ...strList(task.skipped_instances)]);
  for (const s of occurrences(rule, min, addDays(min, look))) if (s >= min && !processed.has(s)) return s;
  return null;
}

// the series date an action on `targetStr` records (the plugin's resolveRecurringInstanceDate), or null
export function resolveInstanceDate(task, targetStr) {
  const rule = getRule(task), target = datePart(targetStr);
  if (!rule || !target) return null;
  const scheduledAnchor = task.recurrence_anchor !== 'completion';
  if (scheduledAnchor) {
    if (occurrences(rule, target, target).includes(target)) return target;
    const processed = new Set([...strList(task.complete_instances), ...strList(task.skipped_instances)]);
    const past = occurrences(rule, addDays(target, -lookAheadDays(rule)), target);
    for (let i = past.length - 1; i >= 0; i--) if (!processed.has(past[i])) return past[i];
    const nxt = nextUncompleted(task, target);
    if (nxt) return nxt;
  }
  if (!scheduledAnchor) return target;
  const recorded = strList(task.complete_instances).includes(target) || strList(task.skipped_instances).includes(target);
  return recorded ? target : null;
}

// a COUNT/UNTIL series ends once every occurrence it generates is completed or skipped
function seriesEnded(task) {
  const rule = getRule(task);
  if (!rule || (rule.count == null && rule.untilMs == null)) return false;
  const all = occurrences(rule, rule.dtstart || '1970-01-01', addDays(rule.dtstart || '1970-01-01', 366 * 200)); // bounded walk even if the rule never matches
  if (!all.length) return false;
  const processed = new Set([...strList(task.complete_instances), ...strList(task.skipped_instances)]);
  return all.every((s) => processed.has(s));
}

const withTime = (old, next) => (old && String(old).includes('T') ? `${next}T${String(old).split('T')[1]}` : next);
// plugin default maintainDueDateOffsetInRecurring=false: due only follows when it would land before the next schedule
function nextDue(task, next) {
  const os = datePart(task.scheduled), od = datePart(task.due);
  if (!os || !od || !(s2d(od) < s2d(next))) return undefined;
  let out = d2s(new Date(s2d(next).getTime() + (s2d(od) - s2d(os))));
  if (String(task.due).includes('T')) out += `T${String(task.due).split('T')[1]}`;
  return out;
}
function updateDtstart(recurrence, dateStr) {
  const val = dateStr.replace(/-/g, '');
  if (/DTSTART(?:;[^:;\n]+)?:[^;\n]+/.test(recurrence)) {
    return recurrence.replace(/DTSTART((?:;[^:;\n]+)?):[^;\n]+/, (m, p) => {
      const clock = !dateStr.includes('T') ? m.match(/T\d{6}Z?$/)?.[0] || '' : '';
      return `DTSTART${p}:${val}${clock}`;
    });
  }
  return `DTSTART:${val};${recurrence}`;
}
function addDtstart(recurrence, source) {
  const d = datePart(source);
  return d ? `DTSTART:${d.replace(/-/g, '')};${recurrence}` : recurrence;
}

// The frontmatter patch for toggling one occurrence. Returns { fm, instance } or null when the series has no
// occurrence to act on (ended COUNT/UNTIL series, or a date outside the rule); throws on an unsupported rule.
// `task` is the parsed frontmatter.
export function recurringInstancePatch(task, done, todayStr) {
  const rule = getRule(task);
  if (!rule) throw new Error('unsupported recurrence rule');
  const scheduledAnchor = task.recurrence_anchor !== 'completion';
  const target = scheduledAnchor ? (datePart(task.scheduled) || datePart(task.due) || todayStr) : todayStr;
  let instance = resolveInstanceDate(task, target);
  if (!instance) return null;
  if (!done) {
    // reopen undoes a completion: when the target day itself was never recorded, take the latest one
    const comp = strList(task.complete_instances);
    if (comp.length && !comp.includes(instance)) instance = comp.sort().at(-1);
  }

  const complete = strList(task.complete_instances);
  const nextComplete = done ? [...complete, ...(!complete.includes(instance) ? [instance] : [])] : complete.filter((d) => d !== instance);
  const nextSkipped = strList(task.skipped_instances).filter((d) => d !== instance);

  // the plugin rewrites the rule first (a completion anchor moves DTSTART, a rule without one gains it) and only
  // then looks for the next occurrence — the anchor decides where the series continues from
  let recurrence = task.recurrence;
  if (done && scheduledAnchor && !rule.hasDtstart) recurrence = addDtstart(task.recurrence, task.scheduled || task.dateCreated);
  if (done && !scheduledAnchor) recurrence = updateDtstart(task.recurrence, instance);
  const t2 = { ...task, recurrence, complete_instances: nextComplete, skipped_instances: nextSkipped };
  const wasEnded = seriesEnded(task), isEnded = seriesEnded(t2);
  const floor = instance > todayStr ? instance : todayStr;
  let next = nextUncompleted(t2, floor);
  // a bounded series whose last date is done but that still has a missed one: show that one, or it stays stuck on today
  if (done && !next && !isEnded) {
    const r2 = getRule(t2), start = r2.dtstart || instance;
    const processed = new Set([...nextComplete, ...nextSkipped]);
    next = occurrences(r2, start, addDays(start, 366 * 200)).find((d) => !processed.has(d));
  }

  const fm = { complete_instances: nextComplete, skipped_instances: nextSkipped };
  if (recurrence !== task.recurrence) fm.recurrence = recurrence;
  if (next) {
    fm.scheduled = withTime(task.scheduled, next);
    const due = nextDue(task, next);
    if (due !== undefined) fm.due = due;
    else if (!datePart(task.scheduled) && datePart(task.due)) fm.due = withTime(task.due, next); // due-only: due is the occurrence
  }
  const status = String(task.status || 'open');
  if (next && CLOSED.test(status)) fm.status = 'open'; // the status described the finished occurrence
  else if (isEnded && !wasEnded) fm.status = 'done';
  else if (wasEnded && !isEnded && CLOSED.test(status)) fm.status = 'open';
  return { fm, instance };
}

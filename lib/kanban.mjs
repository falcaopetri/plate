// Kanban placements on top of the file-backed store. `doing.json` stays the source of truth for the
// "Fazendo" slots (the old Focus now file, notes included); `kanban.json` holds the other pulled cards
// (Próximo / Esperando / Feito) plus children pulled inside a workstream that is already doing.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, BadRequest, appendEvent, doingLimit, readDoing, readItems, readWorkstreams, setDoing } from './store.mjs';

export const KANBAN_COLS = ['next', 'waiting', 'done'];
const kanbanFile = () => path.join(DATA_DIR, 'kanban.json');

const writeJson = (file, value) => {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 1) + '\n');
  fs.renameSync(file + '.tmp', file);
};

const cleanCard = (c) => {
  if (!c || (c.type !== 'ws' && c.type !== 'item') || typeof c.ref !== 'string' || !c.ref) return null;
  const col = c.col === 'doing' ? 'doing' : KANBAN_COLS.includes(c.col) ? c.col : null;
  if (!col) return null;
  return {
    type: c.type, ref: c.ref, col,
    ...(col === 'doing' ? { inside: c.inside === true, parent: c.parent || undefined } : {}),
    since: c.since || new Date().toISOString(),
    ...(c.note ? { note: String(c.note).slice(0, 200) } : {}),
    ...(c.doneAt ? { doneAt: c.doneAt } : {}),
  };
};

export function readKanban() {
  try {
    const j = JSON.parse(fs.readFileSync(kanbanFile(), 'utf8'));
    return (Array.isArray(j) ? j : j.cards || []).map(cleanCard).filter(Boolean);
  } catch { return []; }
}

function writeKanban(cards) { writeJson(kanbanFile(), { cards }); }

const findCard = (cards, type, ref) => cards.findIndex((c) => c.type === type && c.ref === ref);
const entity = (type, ref) => type === 'ws' ? readWorkstreams().find((w) => w.slug === ref) : readItems().find((i) => i.id === ref);
const entityDone = (type, ref) => {
  const e = entity(type, ref);
  if (!e) return true;
  return type === 'ws' ? e.state === 'done' || e.state === 'archived' : e.state === 'done' || e.state === 'gone';
};
const doingRefs = () => new Set(readDoing().filter((p) => p.type === 'ws').map((p) => p.ref));
const activeDoing = () => readDoing().filter((p) => !entityDone(p.type, p.ref));

// the doing workstream an item/workstream hangs under, if any (a pulled child rides inside it, no extra slot)
function doingParent(type, ref) {
  const doing = doingRefs();
  if (!doing.size) return null;
  const parentOf = new Map(readWorkstreams().map((w) => [w.slug, w.parent]));
  let slug = null;
  if (type === 'ws') slug = parentOf.get(ref);
  else slug = readItems().find((i) => i.id === ref)?.workstream || null;
  for (let n = 0; slug && n < 100; n++) {
    if (doing.has(slug)) return slug;
    slug = parentOf.get(slug) || null;
  }
  return null;
}

const upsert = (cards, card) => {
  const at = findCard(cards, card.type, card.ref);
  const merged = at >= 0 ? { ...cards[at], ...card } : card;
  if (merged.col !== 'doing') { delete merged.inside; delete merged.parent; }
  if (merged.col !== 'done') delete merged.doneAt;
  if (at >= 0) cards[at] = merged; else cards.push(merged);
};
const dropCard = (cards, type, ref) => { const at = findCard(cards, type, ref); if (at >= 0) cards.splice(at, 1); };

// col: next | waiting | done | doing | all (all = take it off the board). Returns where it landed.
export function kanbanMove(type, ref, col, note) {
  if (type !== 'ws' && type !== 'item') throw new BadRequest('type must be ws or item');
  if (!entity(type, ref)) throw new BadRequest(`unknown ${type}: ${ref}`);
  if (![...KANBAN_COLS, 'doing', 'all'].includes(col)) throw new BadRequest(`col must be one of ${[...KANBAN_COLS, 'doing', 'all']}`);
  const cards = readKanban(), now = new Date().toISOString();
  const slot = readDoing().find((p) => p.type === type && p.ref === ref);
  const doing = !!slot;
  const oldCard = cards[findCard(cards, type, ref)];

  if (col === 'doing') {
    const parent = doingParent(type, ref);
    if (parent) {
      const prev = cards[findCard(cards, type, ref)];
      const keep = note !== undefined ? String(note).trim().slice(0, 200) || undefined : (prev?.note || slot?.note || undefined);
      if (doing) setDoing(type, ref, false);
      upsert(cards, { type, ref, col: 'doing', inside: true, parent, since: prev?.since || slot?.since || now, ...(note !== undefined || keep ? { note: keep } : {}) });
      writeKanban(cards);
      appendEvent({ source: 'plate', workstream: type === 'ws' ? ref : entity(type, ref)?.workstream || null, type: 'kanban.move', title: entity(type, ref)?.name || entity(type, ref)?.title || ref, ref: `${type}:${ref}`, to: `doing:${parent}` });
      return { col: 'doing', inside: parent };
    }
    if (doing) { if (note !== undefined) setDoing(type, ref, null, note); return { col: 'doing' }; }
    dropCard(cards, type, ref);
    if (activeDoing().length >= doingLimit()) {
      const keep = note !== undefined ? String(note).trim().slice(0, 200) : oldCard?.note;
      upsert(cards, { type, ref, col: 'next', since: now, ...(keep ? { note: keep } : {}) });
      writeKanban(cards);
      appendEvent({ source: 'plate', workstream: type === 'ws' ? ref : entity(type, ref)?.workstream || null, type: 'kanban.move', title: entity(type, ref)?.name || entity(type, ref)?.title || ref, ref: `${type}:${ref}`, to: 'next', fallback: 'doing-full' });
      return { col: 'next', fallback: 'doing-full' };
    }
    writeKanban(cards);
    setDoing(type, ref, true);
    const keep = note !== undefined ? String(note).trim().slice(0, 200) : oldCard?.note;
    if (keep) setDoing(type, ref, null, keep);
    appendEvent({ source: 'plate', workstream: type === 'ws' ? ref : entity(type, ref)?.workstream || null, type: 'kanban.move', title: entity(type, ref)?.name || entity(type, ref)?.title || ref, ref: `${type}:${ref}`, to: 'doing' });
    return { col: 'doing' };
  }

  if (doing) setDoing(type, ref, false);
  if (col === 'all') {
    dropCard(cards, type, ref);
    writeKanban(cards);
    appendEvent({ source: 'plate', workstream: type === 'ws' ? ref : entity(type, ref)?.workstream || null, type: 'kanban.move', title: entity(type, ref)?.name || entity(type, ref)?.title || ref, ref: `${type}:${ref}`, to: null });
    return { col: 'all' };
  }
  const keepNote = note !== undefined ? String(note).trim().slice(0, 200) : (oldCard?.note || slot?.note);
  upsert(cards, {
    type, ref, col, since: oldCard?.since || slot?.since || now,
    ...(col === 'done' ? { doneAt: oldCard?.col === 'done' && oldCard.doneAt ? oldCard.doneAt : now } : {}),
    ...(note !== undefined ? { note: keepNote || undefined } : keepNote ? { note: keepNote } : {}),
  });
  writeKanban(cards);
  appendEvent({ source: 'plate', workstream: type === 'ws' ? ref : entity(type, ref)?.workstream || null, type: 'kanban.move', title: entity(type, ref)?.name || entity(type, ref)?.title || ref, ref: `${type}:${ref}`, to: col });
  return { col };
}

export function kanbanNote(type, ref, note) {
  if (type !== 'ws' && type !== 'item') throw new BadRequest('type must be ws or item');
  const text = String(note ?? '').trim().slice(0, 200);
  if (readDoing().some((p) => p.type === type && p.ref === ref)) { setDoing(type, ref, null, text); return { note: text || undefined }; }
  const cards = readKanban(), at = findCard(cards, type, ref);
  if (at < 0) throw new BadRequest('not on the board');
  cards[at] = { ...cards[at], ...(text ? { note: text } : { note: undefined }) };
  if (!text) delete cards[at].note;
  writeKanban(cards);
  return { note: text || undefined };
}

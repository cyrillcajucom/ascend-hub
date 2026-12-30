import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { roomError } from './paths.mjs';

export const TRACKERS = ['calories', 'gym', 'weight'];
const NEEDED = { food: ['at', 'day', 'description', 'kcal', 'source'], water: ['at', 'day', 'ml'] };

const pad = n => String(n).padStart(2, '0');
export const dayOf = ms => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const stampOf = ms => { const d = new Date(ms); return `${dayOf(ms)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; }; // Vision writes local times
const number = text => Number(text.replace(',', '.'));
const within = (value, min, max) => typeof value === 'number' && value >= min && value <= max;
const whole = (value, min, max) => Number.isInteger(value) && within(value, min, max);

// The values of one entry, or null when they are missing or impossible.
function cleanValues(kind, values) {
  if (kind === 'weight') return within(values?.kg, 20, 400) ? { kg: values.kg } : null;
  if (kind === 'gym') {
    const { exercise, kg = null, sets, reps } = values ?? {};
    const name = typeof exercise === 'string' ? exercise.replace(/\s+/g, ' ').trim() : '';
    return name && name.length <= 60 && (kg === null || within(kg, 0.5, 1000)) && whole(sets, 1, 50) && whole(reps, 1, 500) ? { exercise: name, kg, sets, reps } : null;
  }
  if (kind !== 'calories') return null;
  if (values?.ml !== undefined) return within(values.ml, 1, 5000) ? { ml: Math.round(values.ml) } : null;
  const what = typeof values?.what === 'string' ? values.what.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  return what && within(values.kcal, 1, 10_000) ? { what, kcal: Math.round(values.kcal) } : null;
}

export function entryText(kind, v) {
  if (kind === 'weight') return `${v.kg} kg`;
  if (kind === 'gym') return `${v.exercise}${v.kg === null ? '' : `, ${v.kg} kg`}, ${v.sets}x${v.reps}`;
  return v.ml === undefined ? `${v.what}, ${v.kcal} kcal` : `water, ${v.ml} ml`;
}

// "gym squat 80kg 3x5" typed by the owner. Null when it is not clearly an entry, so a normal sentence goes to the AI.
export function readEntry(kind, text) {
  const said = text.replace(/\s+/g, ' ').trim();
  if (kind === 'weight') {
    const m = /^(weight )?(\d{2,3}(?:[.,]\d{1,2})?) ?(kg)?$/i.exec(said);
    return m && (m[1] || m[3]) ? cleanValues(kind, { kg: number(m[2]) }) : null;
  }
  if (kind === 'gym') {
    const kg = String.raw`(\d{1,4}(?:[.,]\d{1,2})?) ?kg`;
    const m = new RegExp(String.raw`^(?:gym )?((?:[^\s\d]\S*)(?: \S+){0,3}?)(?:,? (?:at |@ ?)?${kg})?,? (\d{1,2}) ?[x×] ?(\d{1,3})(?:,? (?:at |@ ?)?${kg})?$`, 'i').exec(said);
    if (!m || (m[2] && m[5])) return null;
    const load = m[2] ?? m[5];
    return cleanValues(kind, { exercise: m[1], kg: load ? number(load) : null, sets: Number(m[3]), reps: Number(m[4]) });
  }
  if (kind !== 'calories') return null;
  const water = /^(?:i )?(?:(?:had|drank) )?(?:water,? )?(\d+(?:[.,]\d+)?) ?(ml|l|liters?|litres?)(?: (?:of )?water)?$/i.exec(said);
  if (water) return /\bwater\b/i.test(said) ? cleanValues(kind, { ml: number(water[1]) * (water[2].toLowerCase() === 'ml' ? 1 : 1000) }) : null;
  const meal = /^(?:i )?(?:ate|had|drank) (.+?)[\s,:(~-]+(?:about |around )?(\d{1,5}) ?(?:kcal|cal|calories)\)?$/i.exec(said);
  return meal ? cleanValues(kind, { what: meal[1], kcal: Number(meal[2]) }) : null;
}

// Gym and weight entries stay in the path's own folder. Calories go into the diary Vision already keeps, so both show the
// same day; every path with that tracker therefore shows the same entries.
export class Trackers {
  constructor(brain, settings) {
    Object.assign(this, { brain, settings });
  }

  get diary() { return join(this.settings.visionData, 'nutrition.db'); }

  // The paths that keep their meals in the one diary. It does not say which path a meal was typed in, so every entry is as
  // private as all of them.
  sharing() { return this.brain.list().filter(p => p.tracker === 'calories').map(p => p.id); }

  // Why this tracker cannot be used, or null.
  problem(kind) {
    if (kind !== 'calories') return null;
    if (!existsSync(this.diary)) return 'Vision\'s food diary was not found on this PC, so calories cannot be kept yet. Vision makes it the first time it runs.';
    try {
      const fits = this.withDiary(true, db => Object.entries(NEEDED).every(([table, columns]) => {
        const has = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
        return columns.every(c => has.includes(c));
      }));
      return fits ? null : 'Vision\'s food diary has a format this app does not know, so it is left alone.';
    } catch (error) {
      return `Vision's food diary cannot be opened (${error.message}).`;
    }
  }

  withDiary(readOnly, work) {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(this.diary, { readOnly, timeout: 2000 }); // Vision may be writing
    try {
      return work(db);
    } finally {
      db.close();
    }
  }

  checkDiary() {
    const problem = this.problem('calories');
    if (problem) throw roomError('TRACKER_UNAVAILABLE', problem);
  }

  add(id, kind, values, { now = Date.now(), sources = [], estimate = false } = {}) {
    const clean = cleanValues(kind, values);
    if (!clean) throw roomError('ENTRY_INVALID', 'The numbers of this entry are missing or not possible.');
    const entry = { at: new Date(now).toISOString(), text: entryText(kind, clean), values: clean, ...(estimate ? { estimate } : {}), sources };
    if (kind !== 'calories') return this.addLine(id, { ref: `e-${randomBytes(6).toString('hex')}`, kind, ...entry });
    this.checkDiary();
    const ref = this.withDiary(false, db => (clean.ml === undefined
      ? `food:${db.prepare('INSERT INTO food (at, day, description, kcal, source) VALUES (?, ?, ?, ?, ?)').run(stampOf(now), dayOf(now), clean.what, clean.kcal, estimate ? 'ai' : 'owner').lastInsertRowid}`
      : `water:${db.prepare('INSERT INTO water (at, day, ml) VALUES (?, ?, ?)').run(stampOf(now), dayOf(now), clean.ml).lastInsertRowid}`));
    return { ref, ...entry };
  }

  remove(id, kind, ref) {
    const gone = () => roomError('ENTRY_UNKNOWN', 'This entry is no longer there.');
    if (kind !== 'calories') {
      if (!this.lines(id, kind).some(e => e.ref === ref)) throw gone();
      this.addLine(id, { remove: ref });
      return;
    }
    const [, table, row] = /^(food|water):(\d+)$/.exec(ref) ?? [];
    if (!table) throw gone();
    this.checkDiary();
    if (!this.withDiary(false, db => db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(Number(row)).changes)) throw gone();
  }

  // Changes today's last meal, as Vision does for "correct 500".
  correct(id, kcal, now = Date.now()) {
    if (!whole(kcal, 1, 10_000)) throw roomError('ENTRY_INVALID', 'A meal has 1 to 10000 kcal.');
    this.checkDiary();
    const last = this.withDiary(false, db => {
      const row = db.prepare('SELECT id FROM food WHERE day = ? ORDER BY at DESC, id DESC LIMIT 1').get(dayOf(now));
      if (row) db.prepare('UPDATE food SET kcal = ?, source = \'owner\' WHERE id = ?').run(kcal, row.id);
      return row;
    });
    if (!last) throw roomError('ENTRY_UNKNOWN', 'No meal is logged today.');
    return this.today(id, 'calories', now).find(e => e.ref === `food:${last.id}`);
  }

  // Newest first.
  recent(id, kind, limit = 10) {
    if (kind !== 'calories') return this.lines(id, kind).reverse().slice(0, limit);
    return this.problem(kind) ? [] : this.withDiary(true, db => this.rows(db, 'ORDER BY at DESC, id DESC LIMIT ?', limit)).slice(0, limit);
  }

  today(id, kind, now = Date.now()) {
    if (kind !== 'calories') return this.lines(id, kind).reverse().filter(e => dayOf(e.at) === dayOf(now));
    return this.problem(kind) ? [] : this.withDiary(true, db => this.rows(db, 'WHERE day = ? ORDER BY at DESC, id DESC', dayOf(now)));
  }

  rows(db, rest, value) {
    const sources = this.sharing();
    const entry = (ref, row, values, estimate) => {
      const at = new Date(row.at);
      return Number.isNaN(at.getTime()) ? [] : [{ ref, at: at.toISOString(), text: entryText('calories', values), values, ...(estimate ? { estimate } : {}), sources }];
    };
    return [
      ...db.prepare(`SELECT id, at, description, kcal, source FROM food ${rest}`).all(value).flatMap(r => entry(`food:${r.id}`, r, { what: r.description, kcal: r.kcal }, r.source === 'ai')),
      ...db.prepare(`SELECT id, at, ml FROM water ${rest}`).all(value).flatMap(r => entry(`water:${r.id}`, r, { ml: r.ml })),
    ].sort((a, b) => b.at.localeCompare(a.at));
  }

  // The file only grows, as chats do: a removed entry is one more line. A line cut off by a crash is skipped.
  lines(id, kind) {
    const file = this.brain.file(id, 'tracker.jsonl');
    const entries = new Map();
    for (const line of existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []) {
      let value = null;
      try { value = JSON.parse(line); } catch { continue; }
      if (value?.remove) entries.delete(value.remove);
      else if (typeof value?.ref === 'string' && typeof value.text === 'string' && typeof value.at === 'string') entries.set(value.ref, value);
    }
    return [...entries.values()].filter(e => e.kind === kind);
  }

  addLine(id, value) {
    this.brain.known(id);
    appendFileSync(this.brain.file(id, 'tracker.jsonl'), `\n${JSON.stringify(value)}`, 'utf8');
    return value;
  }
}

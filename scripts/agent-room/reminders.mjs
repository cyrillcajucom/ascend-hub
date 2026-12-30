import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { roomError } from './paths.mjs';
import { nextRun } from './queue.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';

export const REMINDER_REPEATS = ['once', 'daily', 'weekdays', 'weekly'];
const MAX_TEXT = 300;
const MAX_OPEN = 200;
const KEEP_DONE_MS = 30 * 24 * 60 * 60_000;
const LATE_MS = 5 * 60_000;

const iso = ms => new Date(ms).toISOString();
const isTime = value => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const isReminder = r => typeof r?.id === 'string' && typeof r.text === 'string' && typeof r.path === 'string' && isTime(r.at) && REMINDER_REPEATS.includes(r.repeat);

const invalid = why => roomError('REMINDER_INVALID', why);
function cleanText(value) {
  const clean = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!clean || clean.length > MAX_TEXT) throw invalid(`A reminder is 1 to ${MAX_TEXT} characters.`);
  return clean;
}
function cleanRepeat(value) {
  if (!REMINDER_REPEATS.includes(value)) throw invalid('A reminder repeats once, daily, weekdays or weekly.');
  return value;
}
function ahead(at, now) {
  if (!isTime(at) || Date.parse(at) <= now) throw invalid('A reminder needs a time that is still ahead.');
  return iso(Date.parse(at));
}
function firstTime(at, repeat) {
  const first = new Date(at);
  while (repeat === 'weekdays' && (first.getDay() === 0 || first.getDay() === 6)) first.setDate(first.getDate() + 1);
  return first.toISOString();
}

// Every reminder of the Desk, in one file of the brain. at: when it is due, or was. dueSince: set when that time came
// and until it is done; a repeating one then moves to its next time. rhythm: the own time of one that was moved once, which
// its next times are counted from. Read from disk each time, like the brain.
export class Reminders {
  constructor(brain) {
    this.brain = brain;
  }

  get file() { return join(this.brain.settings.brainRoot, 'reminders.json'); }

  read() {
    let items;
    try {
      items = readJson(this.file, []);
    } catch { /* reported below */ }
    // One bad entry stops all of it: writing the rest back would lose what the owner has in it.
    if (!Array.isArray(items) || !items.every(isReminder)) throw roomError('REMINDERS_UNREADABLE', 'reminders.json in the brain folder is damaged, so reminders are stopped. Repair or remove that file.');
    return items;
  }

  write(items, now) {
    writeJsonAtomic(this.file, items.filter(r => !r.doneAt || now - Date.parse(r.doneAt) < KEEP_DONE_MS));
  }

  // Open ones by time, then done ones, the latest first.
  list() {
    const items = this.read();
    return [...items.filter(r => !r.doneAt).sort((a, b) => a.at.localeCompare(b.at)), ...items.filter(r => r.doneAt).sort((a, b) => b.doneAt.localeCompare(a.doneAt))];
  }

  add({ path, text, at, repeat = 'once', sources = [] }, now = Date.now()) {
    const items = this.read();
    const clean = cleanText(text);
    cleanRepeat(repeat);
    if (items.filter(r => !r.doneAt).length >= MAX_OPEN) throw invalid(`At most ${MAX_OPEN} reminders can be open.`);
    const reminder = { id: `r-${randomBytes(6).toString('hex')}`, path, text: clean, at: firstTime(ahead(at, now), repeat), repeat, dueSince: null, late: false, doneAt: null, sources };
    this.write([...items, reminder], now);
    return reminder;
  }

  // Not now, but then: only the one that is open moves. dueSince: as in done, so a second click does not move it again.
  later(id, { at, dueSince = null }, now = Date.now()) {
    const items = this.read();
    const r = this.open(items, id);
    const time = ahead(at, now);
    if (r.dueSince !== dueSince) return r;
    Object.assign(r, { at: time, dueSince: null, late: false }, r.repeat === 'once' ? {} : { rhythm: r.rhythm ?? r.at });
    this.write(items, now);
    return r;
  }

  // The owner's own correction. What is not named stays; a new time also is the one it repeats at.
  change(id, { at, text, repeat }, now = Date.now()) {
    const items = this.read();
    const r = this.open(items, id);
    if (at === undefined && text === undefined && repeat === undefined) throw invalid('Say what to change: the time, the words or how often.');
    const next = { ...r, ...(text === undefined || cleanText(text) === r.text ? {} : { text: cleanText(text), sources: [] }), ...(repeat === undefined ? {} : { repeat: cleanRepeat(repeat) }) };
    if (at !== undefined) Object.assign(next, { at: ahead(at, now), dueSince: null, late: false, rhythm: undefined });
    if ((at !== undefined || repeat !== undefined) && !next.dueSince) next.at = firstTime(next.at, next.repeat);
    Object.assign(r, next);
    this.write(items, now);
    return r;
  }

  // The ones the owner has to answer now. An archived path rests, and so do its reminders.
  due() {
    const open = this.list().filter(r => !r.doneAt && r.dueSince);
    const archived = open.length ? this.archived() : null;
    return open.filter(r => !archived.has(r.path));
  }

  archived() { return new Set(this.brain.list().filter(p => p.archived).map(p => p.id)); }

  // When the next one comes, in ms, or null. One that is due already counts only when it repeats.
  next(now) {
    const open = this.list().filter(r => !r.doneAt && !(r.dueSince && r.repeat === 'once'));
    const archived = open.length ? this.archived() : null;
    const times = open.filter(r => !archived.has(r.path)).map(r => Date.parse(r.dueSince ? nextRun({ nextRun: r.rhythm ?? r.at, repeat: r.repeat }, now) : r.at));
    return times.length ? Math.min(...times) : null;
  }

  // The ones that became due just now. Times missed while the PC was off count once, as the latest of them.
  tick(now) {
    const items = this.read();
    if (!items.some(r => !r.doneAt && Date.parse(r.at) <= now)) return [];
    const archived = this.archived();
    const due = [];
    for (const r of items) {
      if (r.doneAt || Date.parse(r.at) > now || archived.has(r.path)) continue;
      let latest = r.at;
      const after = time => nextRun({ nextRun: time, repeat: r.repeat }, Date.parse(time));
      for (let next = after(r.rhythm ?? r.at); next && Date.parse(next) <= now; next = after(next)) if (Date.parse(next) > Date.parse(latest)) latest = next;
      if (r.dueSince && latest === r.at) continue;
      if (latest !== r.at) delete r.rhythm;
      Object.assign(r, { at: latest, dueSince: iso(now), late: now - Date.parse(latest) > LATE_MS });
      due.push(r);
    }
    if (due.length) this.write(items, now);
    return due;
  }

  // dueSince: the due time the owner answered, so a second "done" for the same one does not skip the next.
  done(id, dueSince, now = Date.now()) {
    const items = this.read();
    const r = this.find(items, id);
    if (r.doneAt || (r.repeat !== 'once' && (!r.dueSince || r.dueSince !== dueSince))) return r;
    Object.assign(r, { dueSince: null, late: false, lastDone: iso(now) }, r.repeat === 'once' ? { doneAt: iso(now) } : { at: nextRun({ nextRun: r.rhythm ?? r.at, repeat: r.repeat }, now) });
    delete r.rhythm;
    this.write(items, now);
    return r;
  }

  remove(id) {
    const items = this.read();
    this.find(items, id);
    this.write(items.filter(r => r.id !== id), Date.now());
  }

  dropPath(pathId) {
    const items = this.read();
    if (items.some(r => r.path === pathId)) this.write(items.filter(r => r.path !== pathId), Date.now());
  }

  find(items, id) {
    const found = items.find(r => r.id === id);
    if (!found) throw roomError('REMINDER_UNKNOWN', 'This reminder is no longer there.');
    return found;
  }

  open(items, id) {
    const found = this.find(items, id);
    if (found.doneAt) throw invalid('This reminder is already done.');
    return found;
  }
}

// What the owner told Vision itself. Vision owns that file, so Hub only looks.
export function visionReminders(dir) {
  try {
    return readJson(join(dir, 'promises.json'), [])
      .filter(p => p?.status === 'open' && typeof p.what === 'string' && isTime(p.next))
      .map(p => ({ text: p.what, at: iso(Date.parse(p.next)) })).sort((a, b) => a.at.localeCompare(b.at));
  } catch {
    return [];
  }
}

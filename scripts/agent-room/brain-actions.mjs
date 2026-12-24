import { AGENT_IDS } from './parse.mjs';
import { roomError } from './paths.mjs';
import { readShort } from './short-entry.mjs';
import { entryText } from './trackers.mjs';

// Problems the owner reads as the reason under an action; anything else is a real error.
const REFUSALS = new Set(['NOTES_TOO_LONG', 'TASK_INVALID', 'TASK_UNKNOWN', 'TASKS_UNREADABLE', 'REMINDER_INVALID', 'REMINDERS_UNREADABLE', 'ENTRY_INVALID', 'ENTRY_UNKNOWN', 'TRACKER_UNAVAILABLE']);
const THEN = { daily: ', then every day', weekdays: ', then every weekday', weekly: ', then every week' };

const refuse = why => { throw Object.assign(new Error(why), { refused: true }); };
const reason = error => error.message.replace(/^[A-Z_]+: /, '');
const closed = why => roomError('ACTION_CLOSED', why);
const pieces = text => String(text).toLowerCase().match(/\p{L}+|\p{N}+/gu) ?? [];
const time = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const dayAndTime = (iso, month = 'short') => { const d = new Date(iso); return `${d.toLocaleDateString('en-GB', { weekday: month, day: 'numeric', month }).replace(',', '')}, ${time(d)}`; };

// Whether the owner said all of this. Only words of one or two plain letters, such as "to", do not count.
function isOwn(text, said) {
  const known = new Set(pieces(said));
  return pieces(text).filter(p => p.length > 2 || /[^a-z]/.test(p)).every(p => known.has(p));
}

// The one place that carries out what the owner or an AI asks for in a chat, and takes it back. The AIs only ask; Hub checks
// and writes. Words that did not come from the owner stay as private as the paths the AI had read (sources).
export class DeskActions {
  constructor({ brain, tasks, reminders, trackers }) {
    Object.assign(this, { brain, tasks, reminders, trackers });
  }

  // Does one action that needs no click and returns it as it turned out. said: the owner's own messages the AI was shown.
  // drew: the ids of the paths behind the answer.
  perform(pathId, action, { said = '', drew = [], now = Date.now() } = {}) {
    if (action.state !== 'done') return action;
    const sourcesOf = text => (isOwn(text, said) ? [] : drew);
    try {
      return { ...action, ...this.carryOut(pathId, action, { said, sourcesOf, now }) };
    } catch (error) {
      if (!error.refused && !REFUSALS.has(error.code)) throw error;
      return { ...action, state: 'refused', why: error.code === 'NOTES_TOO_LONG' ? 'The notes of this path are full.' : reason(error) };
    }
  }

  carryOut(pathId, { type, text, ref, at, repeat, values, kcal }, { said, sourcesOf, now }) {
    if (type === 'note') return this.brain.addNote(pathId, text) ? { sources: sourcesOf(text) } : refuse('It is already in the notes.');
    if (type === 'task' || type === 'bug') {
      if (this.tasks.list(pathId).some(t => !t.doneAt && t.text.toLowerCase() === text.toLowerCase())) refuse('It is already in the list.');
      return { ref: this.tasks.add(pathId, { text, kind: type, sources: sourcesOf(text) }, now).n };
    }
    if (type === 'done') {
      if (this.tasks.list(pathId).find(t => t.n === ref)?.doneAt) refuse('It was already done.');
      return { text: this.tasks.set(pathId, ref, true, now).text };
    }
    if (type === 'remind') {
      if (this.reminders.list().some(r => !r.doneAt && r.path === pathId && r.at === at && r.text === text)) refuse('This reminder is already set.');
      const set = this.reminders.add({ path: pathId, text, at, repeat, sources: sourcesOf(text) }, now);
      return { ref: set.id, at: set.at };
    }
    if (type === 'correct') return { text: this.trackers.correct(pathId, kcal, now).text };
    const { tracker } = this.brain.get(pathId);
    // The number of a meal may be the AI's own guess, so only the words count.
    const sources = sourcesOf(tracker === 'calories' ? values?.what ?? '' : pieces(JSON.stringify(values)).join(' ').replace(/\b(?:exercise|kg|sets|reps|null)\b/g, ''));
    // Vision's diary has no place for sources, and every path with this tracker shows it.
    if (tracker === 'calories' && this.isPrivate(sources)) refuse('Tell me in your own words what you ate.');
    const estimate = tracker === 'calories' && values?.kcal !== undefined && !pieces(said).includes(String(values.kcal));
    const entry = this.trackers.add(pathId, tracker, values, { now, sources, estimate });
    return { ref: entry.ref, text: entry.text, values: entry.values, tracker, ...(estimate ? { estimate } : {}) };
  }

  isPrivate(sources) {
    const allowedBy = this.brain.allowedBy();
    return sources.some(id => !AGENT_IDS.every(agent => allowedBy.get(id)?.includes(agent)));
  }

  // Hub's answer to a message that plain rules can handle, already carried out; null when an AI must read it.
  short(pathId, text, now = Date.now()) {
    const path = this.brain.get(pathId);
    let entry;
    try {
      entry = readShort(text, { path, now: new Date(now), findTasks: words => this.tasks.find(pathId, words) });
    } catch (error) {
      if (!REFUSALS.has(error.code)) throw error;
      return { text: `That did not work: ${reason(error)}` };
    }
    if (!entry) return null;
    const { matches = [], ...rest } = entry;
    if (matches.length > 1) {
      const from = [...new Set(matches.flatMap(t => t.sources ?? []))];
      return { text: `Which one? Type more of its text, or tick it in the list.\n${matches.map(t => `- ${t.text}`).join('\n')}`, ...(from.length ? { sources: from } : {}) };
    }
    const action = this.perform(pathId, { n: 1, text: '', ...rest, ...(matches.length ? { ref: matches[0].n } : {}), state: 'done' }, { said: text, now });
    return { text: this.answerFor(action), actions: [action] };
  }

  answerFor(action) {
    if (action.state === 'refused') return `That did not work: ${action.why}`;
    if (action.type === 'remind') return `I will remind you ${dayAndTime(action.at, 'long')}${THEN[action.repeat] ?? ''}.`;
    return { done: 'Done.', log: 'Logged.', correct: 'Corrected.' }[action.type] ?? 'Added.';
  }

  // Takes an action back, or says no to a suggestion. Returns what changes on it.
  undo(pathId, action) {
    if (action.state === 'waiting') return { state: 'undone' };
    if (action.state !== 'done' || action.type === 'correct') throw closed('This was already answered.');
    const { type, ref, text } = action;
    try {
      if (type === 'note' && !this.brain.dropNote(pathId, text)) throw roomError('NOTE_GONE', 'This note was already changed or removed in the notes.');
      if (type === 'task' || type === 'bug') this.tasks.remove(pathId, ref);
      if (type === 'done') this.tasks.set(pathId, ref, false);
      if (type === 'remind') this.reminders.remove(ref);
      if (type === 'log') this.trackers.remove(pathId, action.tracker, ref);
    } catch (error) {
      if (!['TASK_UNKNOWN', 'REMINDER_UNKNOWN', 'ENTRY_UNKNOWN', 'PATH_UNKNOWN'].includes(error.code)) throw error;
      throw closed('It was already changed or removed.');
    }
    return { state: 'undone' };
  }

  // The owner's click on something that waited for it.
  accept(pathId, action) {
    if (action.state !== 'waiting' || action.type !== 'new-path') throw closed('This was already answered.');
    const path = this.brain.get(pathId);
    const parent = path.kind === 'mix' ? null : path.parent ?? path.id;
    return { state: 'accepted', made: this.brain.create({ name: action.text, parent }).id };
  }

  // What Hub keeps for a path besides its notes, one line each, for a prompt. mayUse: whether this AI may see an item that
  // came from these paths. hidden: how many it may not.
  facts(path, mayUse) {
    const lines = [];
    let hidden = 0;
    const list = (name, items, line) => {
      let read;
      try { read = items(); } catch { read = null; }
      if (!read) lines.push(`(The ${name} of this path cannot be read right now.)`);
      for (const item of read ?? []) {
        if (mayUse(item.sources ?? [])) lines.push(`- ${line(item)}`);
        else hidden++;
      }
    };
    list('task list', () => this.tasks.list(path.id).filter(t => !t.doneAt), t => `${t.kind} ${t.n}: ${t.text}`);
    if (path.tracker) list('tracker', () => this.trackers.recent(path.id, path.tracker).reverse(), e => `${path.tracker}, ${dayAndTime(e.at)}: ${entryText(path.tracker, e.values)}`);
    list('reminders', () => this.reminders.list().filter(r => r.path === path.id && !r.doneAt), r => `reminder${r.repeat === 'once' ? '' : ` (${r.repeat})`}${r.dueSince ? ', due now' : ''}, ${dayAndTime(r.at)}: ${r.text}`);
    return { text: lines.join('\n'), hidden };
  }
}

import { APP } from './brain-prompt.mjs';
import { EXECUTIVE, fullName, pathNamed } from './brain.mjs';
import { AGENT_IDS } from './parse.mjs';
import { resolveRepo, roomError } from './paths.mjs';
import { visionReminders } from './reminders.mjs';
import { readShort } from './short-entry.mjs';
import { entryText } from './trackers.mjs';
import { newBuild } from './tray.mjs';

// Problems the owner reads as the reason under an action; anything else is a real error.
const REFUSALS = new Set(['NOTES_TOO_LONG', 'TASK_INVALID', 'TASK_UNKNOWN', 'TASKS_UNREADABLE', 'REMINDER_INVALID', 'REMINDERS_UNREADABLE', 'ENTRY_INVALID', 'ENTRY_UNKNOWN', 'TRACKER_UNAVAILABLE', 'PATH_BUSY', 'PATH_ARCHIVED', 'VAULT_GONE']);
const IN_A_PATH = ['task', 'bug', 'done', 'log', 'correct']; // the Executive has no list or tracker of its own
const MAX_OFFERS = 8;
const THEN = { daily: ', then every day', weekdays: ', then every weekday', weekly: ', then every week' };

const refuse = why => { throw Object.assign(new Error(why), { refused: true }); };
const reason = error => error.message.replace(/^[A-Z_]+: /, '');
const closed = why => roomError('ACTION_CLOSED', why);
const pieces = text => String(text).toLowerCase().match(/\p{L}+|\p{N}+/gu) ?? [];
// Whether the owner gave this number themselves, and not as an amount such as "200 g".
const saysCalories = (text, kcal) => new RegExp(`(?<![\\d.,])${Number(kcal)}(?!\\d|[.,]\\d|\\s*(?:g|gr|grams?|kg|ml|l)\\b)`, 'i').test(text);
export const time = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
export const dayAndTime = (iso, month = 'short') => { const d = new Date(iso); return `${d.toLocaleDateString('en-GB', { weekday: month, day: 'numeric', month }).replace(',', '')}, ${time(d)}`; };

// Whether the owner said all of this. Only words of one or two plain letters, such as "to", do not count.
function isOwn(text, said) {
  const known = new Set(pieces(said));
  return pieces(text).filter(p => p.length > 2 || /[^a-z]/.test(p)).every(p => known.has(p));
}

// The one place that carries out what the owner or an AI asks for in a chat, and takes it back. The AIs only ask; Hub checks
// and writes. Words that did not come from the owner stay as private as the paths the AI had read (sources).
export class DeskActions {
  // room: the Agent Room, as { start(body), folders(), status() }. handOver: set by DeskChat, sends a message to a path.
  constructor({ brain, tasks, reminders, trackers, room }) {
    Object.assign(this, { brain, tasks, reminders, trackers, room, handOver: null });
  }

  // Does one action that needs no click and returns it as it turned out. said: the owner's own messages the AI was shown.
  // asked: the owner's message it answers. drew: the ids of the paths behind the answer. keep: when saving fails, refuse
  // this one action instead of throwing, so an AI's answer and its other actions are not lost.
  perform(pathId, action, { said = '', asked = said, drew = [], keep = false, now = Date.now() } = {}) {
    if (action.state !== 'done') return action;
    const sourcesOf = text => (isOwn(text, said) ? [] : drew);
    try {
      const path = action.path ?? (pathId === EXECUTIVE && IN_A_PATH.includes(action.type) ? this.onlyPlace(action) : undefined);
      return { ...action, ...(path ? { path } : {}), ...this.carryOut(path ?? pathId, action, { asked, sourcesOf, own: isOwn(action.text ?? '', said), now }) };
    } catch (error) {
      if (!error.refused && !REFUSALS.has(error.code)) {
        if (!keep) throw error;
        console.warn(`Desk: ${action.type} in ${pathId} was not saved (${error.message}).`);
        return { ...action, state: 'refused', why: `${APP.self} could not save it. Another program may have the file open.` };
      }
      return { ...action, state: 'refused', why: error.code === 'NOTES_TOO_LONG' ? 'The notes of this path are full.' : reason(error) };
    }
  }

  carryOut(pathId, action, { asked, sourcesOf, own, now }) {
    const { type, text, ref, at, repeat, values, kcal } = action;
    if (type === 'start') {
      this.startBody(action); // says now what would fail after the click
      return { state: 'waiting' };
    }
    if (type === 'ask') return this.mayRead([action.agent], sourcesOf(text)) ? { sources: sourcesOf(text) } : { state: 'waiting' };
    if (type === 'handoff') {
      const readers = this.brain.readers(pathId);
      if (!readers.length) refuse('No AI is allowed by every path that one reads.');
      if (this.brain.settings.house) return { state: 'waiting' }; // the chats of the paths are the house's own
      if (!this.mayRead(readers, sourcesOf(text))) return { state: 'waiting' };
      this.handOver(pathId, text, sourcesOf(text));
      return {};
    }
    if (type === 'bug' && !this.brain.get(pathId).repo) refuse('A bug list belongs to a path with a project folder.');
    // The house checks what an AI would keep. The owner's own sentence needs no check.
    if (type === 'note' && this.brain.settings.house && pathId !== EXECUTIVE && !own) return { state: 'waiting' };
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
    if (!tracker) refuse('That path has no tracker.');
    // The number of a meal may be the AI's own guess, so only the words count.
    const sources = sourcesOf(tracker === 'calories' ? values?.what ?? '' : pieces(JSON.stringify(values)).join(' ').replace(/\b(?:exercise|kg|sets|reps|null)\b/g, ''));
    // Vision's diary has no place for sources, so the words must be fit for every AI that may read it.
    const readers = tracker === 'calories' ? AGENT_IDS.filter(agent => this.mayRead([agent], this.trackers.sharing())) : [];
    if (!this.mayRead(readers, sources)) refuse('Tell me in your own words what you ate.');
    const estimate = tracker === 'calories' && values?.kcal !== undefined && !saysCalories(asked, values.kcal);
    const entry = this.trackers.add(pathId, tracker, values, { now, sources, estimate });
    return { ref: entry.ref, text: entry.text, values: entry.values, tracker, ...(estimate ? { estimate } : {}) };
  }

  mayRead(agents, sources) {
    const allowedBy = this.brain.allowedBy();
    return sources.every(id => agents.every(agent => allowedBy.get(id)?.includes(agent)));
  }

  // The active paths, which the Executive can name.
  targets() {
    const all = this.brain.list();
    return all.filter(p => !p.archived).map(p => ({ ...p, full: fullName(p, all) }));
  }

  // Where an entry without a named path can belong: the paths that already have such a list, else every path that could.
  places(type, tracker, targets) {
    if (type === 'log' || type === 'correct') {
      const fits = targets.filter(p => p.tracker && (!tracker || p.tracker === tracker));
      return tracker === 'calories' ? fits.slice(0, 1) : fits; // they all share one diary
    }
    const able = type === 'bug' ? targets.filter(p => p.repo) : targets;
    const lists = able.filter(p => this.hasTasks(p.id));
    return lists.length ? lists : able;
  }

  // A damaged list is still a list: writing to it then says what is wrong.
  hasTasks(id) {
    try { return this.tasks.list(id).length > 0; } catch { return true; }
  }

  onlyPlace({ type }) {
    const places = this.places(type, null, this.targets());
    return places.length === 1 ? places[0].id : refuse('It did not say which path.');
  }

  startBody({ mode, text, path: id }) {
    const repo = id ? this.brain.get(id).repo : null;
    if (mode === 'debate') return { mode, question: text, folder: repo ?? this.room.folders()[0] ?? refuse('The Agent Room has no folder to debate in.') };
    const build = { ...newBuild(text), ...(mode === 'team' ? { way: 'team' } : {}) };
    if (!repo) return build;
    try {
      resolveRepo(repo, this.brain.settings);
    } catch {
      refuse(`The Agent Room cannot build in ${repo}. It builds in the git repositories its settings name.`);
    }
    return { ...build, repo };
  }

  // Hub's answer to a message that plain rules can handle, already carried out; null when an AI must read it. about: for the
  // Executive, the paths the message belongs to, because it is as private as they are.
  short(pathId, text, now = Date.now()) {
    const executive = pathId === EXECUTIVE;
    const targets = executive ? this.targets() : [this.brain.get(pathId)];
    const read = (said, among) => {
      for (const tracker of new Set([null, ...among.map(p => p.tracker)])) {
        const entry = readShort(said, { path: { repo: among.some(p => p.repo), tracker }, now: new Date(now), findTasks: words => this.findTasks(among, words, executive) });
        if (entry) return { ...entry, tracker };
      }
      return null;
    };
    let entry;
    let named = null; // "... in Tasks", at the end of the message or of the text in it
    try {
      entry = read(text, targets);
      if (executive) named = this.namedAtEnd(entry ? entry.text ?? '' : text, targets);
      if (named && entry) entry.text = named.text;
      if (named && !entry) entry = read(named.text, [named.path]);
    } catch (error) {
      if (!REFUSALS.has(error.code)) throw error;
      return { text: `That did not work: ${reason(error)}` };
    }
    if (!entry) return null;
    const { matches = [], tracker, ...rest } = entry;
    const answer = (value, paths, from = []) => {
      const about = executive ? paths : [];
      const sources = [...new Set([...about, ...from])];
      return { ...value, ...(sources.length ? { sources } : {}), ...(about.length ? { about } : {}) };
    };
    if (matches.length > 1) {
      return answer({ text: `Which one? Type more of its text, or tick it in the list.\n${matches.map(t => `- ${t.text}${executive ? ` (${t.path.full})` : ''}`).join('\n')}` },
        [...new Set(matches.map(t => t.path.id))], matches.flatMap(t => t.sources ?? []));
    }
    const action = { n: 1, text: '', ...rest, ...(matches.length ? { ref: matches[0].n } : {}), state: 'done' };
    const places = !executive ? targets : matches.length ? [matches[0].path] : named ? [named.path] : rest.type === 'remind' ? [this.brain.get(EXECUTIVE)] : this.places(rest.type, tracker, targets);
    if (!places.length) return { text: 'Add a path first.' };
    if (places.length > 1) {
      const offers = places.slice(0, MAX_OFFERS);
      return answer({ text: 'Which path is it for? You can also name it at the end of your message, such as "… in Tasks".', actions: offers.map((p, i) => ({ ...action, n: i + 1, ...(rest.type === 'log' ? { text: entryText(tracker, rest.values) } : {}), state: 'waiting', path: p.id })) }, offers.map(p => p.id));
    }
    const [place] = places;
    const elsewhere = place.id !== pathId;
    const done = this.perform(place.id, elsewhere ? { ...action, path: place.id } : action, { said: text, now });
    return answer({ text: this.answerFor(done, elsewhere ? place.full : null), actions: [done] }, elsewhere ? [place.id] : []);
  }

  // The open tasks these words can mean. A damaged list among several is skipped, else the owner is told.
  findTasks(paths, words, skipDamaged) {
    return paths.flatMap(path => {
      try {
        return this.tasks.find(path.id, words).map(t => ({ ...t, path }));
      } catch (error) {
        if (!skipDamaged || error.code !== 'TASKS_UNREADABLE') throw error;
        return [];
      }
    });
  }

  namedAtEnd(text, targets) {
    for (const { index } of text.matchAll(/ in (?=\S)/gi)) {
      const path = pathNamed(targets, text.slice(index + 4).replace(/[.!]+$/, ''), this.brain.list());
      if (path) return { path, text: text.slice(0, index).trim() };
    }
    return null;
  }

  answerFor(action, place) {
    if (action.state === 'refused') return `That did not work: ${action.why}`;
    if (action.type === 'remind') return `I will remind you ${dayAndTime(action.at, 'long')}${THEN[action.repeat] ?? ''}.`;
    const word = { done: 'Done', log: 'Logged', correct: 'Corrected' }[action.type] ?? 'Added';
    return place ? `${word} ${word === 'Added' ? 'to' : 'in'} ${place}.` : `${word}.`;
  }

  // Takes an action back, or says no to a suggestion. Returns what changes on it.
  undo(pathId, action) {
    if (action.state === 'waiting') return { state: 'undone' };
    if (action.state !== 'done' || action.type === 'correct') throw closed('This was already answered.');
    const { type, ref, text, path = pathId } = action;
    if (type === 'ask' || type === 'handoff') throw closed('This was already sent.');
    if (type === 'entry') return { state: 'undone' }; // the house has taken it out of its list
    try {
      if (type === 'note' && !this.brain.dropNote(path, text)) throw roomError('NOTE_GONE', 'This note was already changed or removed in the notes.');
      if (type === 'task' || type === 'bug') this.tasks.remove(path, ref);
      if (type === 'done') this.tasks.set(path, ref, false);
      if (type === 'remind') this.reminders.remove(ref);
      if (type === 'log') this.trackers.remove(path, action.tracker, ref);
    } catch (error) {
      if (!['TASK_UNKNOWN', 'REMINDER_UNKNOWN', 'ENTRY_UNKNOWN', 'PATH_UNKNOWN'].includes(error.code)) throw error;
      throw closed('It was already changed or removed.');
    }
    return { state: 'undone' };
  }

  // What the house wrote down with an assistant, or why it could not.
  kept(action, { state, text, ref, why }) {
    if (action.type !== 'entry' || action.state !== 'waiting') throw closed('This was already answered.');
    return state === 'done' ? { state, text: String(text).slice(0, 500), ref } : { state: 'refused', why: String(why ?? '').slice(0, 500) };
  }

  // The owner's click on something that waited for it. What they have read and sent on is their own message from then on.
  accept(pathId, action, now = Date.now()) {
    if (action.state !== 'waiting') throw closed('This was already answered.');
    const { type, text } = action;
    if (type === 'entry') throw closed('The house writes this down.');
    if (type === 'new-path') {
      const path = this.brain.get(pathId);
      const parent = path.kind === 'path' ? path.parent ?? path.id : null;
      return { state: 'accepted', made: this.brain.create({ name: text, parent }).id };
    }
    if (type === 'start') {
      let body;
      try {
        body = this.startBody(action);
      } catch (error) {
        throw error.refused ? roomError('ACTION_IMPOSSIBLE', error.message) : error;
      }
      this.room.start(body);
    }
    if (type === 'handoff' && !this.brain.settings.house) this.handOver(action.path, text, []);
    if (['ask', 'handoff', 'start', 'assistant'].includes(type)) return { state: 'accepted' }; // the house sets an assistant up itself
    const { n: _n, ...done } = this.perform(pathId, { ...action, state: 'done' }, { said: `${text} ${JSON.stringify(action.values ?? '')}`, now });
    return done;
  }

  // What the Executive's prompt knows of the whole Desk besides the notes and lists of the paths it may read.
  overview() {
    const targets = this.targets(), leader = this.brain.leader();
    let reminders = [];
    try { reminders = this.reminders.list().filter(r => !r.doneAt); } catch { /* its own lists say so */ }
    const keeps = p => [this.hasTasks(p.id) && 'task list', p.tracker && `${p.tracker} tracker`, p.repo && 'project folder'].filter(Boolean).join(', ') || 'notes';
    return {
      paths: targets.filter(p => p.agents.includes(leader)).map(p => `${p.id} | ${p.full} | ${keeps(p)}`),
      closed: targets.filter(p => !p.agents.includes(leader)).map(p => {
        const times = reminders.filter(r => r.path === p.id).map(r => dayAndTime(r.at));
        return `${p.id} | ${p.full}${times.length ? ` | reminders: ${times.join('; ')}` : ''}`;
      }),
      vision: visionReminders(this.brain.settings.visionData).slice(0, 20).map(r => `${dayAndTime(r.at)}: ${r.text}`),
      room: this.room.status(),
    };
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
        if (mayUse((item.sources ?? []).filter(id => id !== path.id))) lines.push(`- ${line(item)}`);
        else hidden++;
      }
    };
    list('task list', () => this.tasks.list(path.id).filter(t => !t.doneAt), t => `${t.kind} ${t.n}: ${t.text}`);
    if (path.tracker) list('tracker', () => this.trackers.recent(path.id, path.tracker).reverse(), e => `${path.tracker}, ${dayAndTime(e.at)}: ${entryText(path.tracker, e.values)}`);
    list('reminders', () => this.reminders.list().filter(r => r.path === path.id && !r.doneAt), r => `reminder${r.repeat === 'once' ? '' : ` (${r.repeat})`}${r.dueSince ? ', due now' : ''}, ${dayAndTime(r.at)}: ${r.text}`);
    return { text: lines.join('\n'), hidden };
  }
}

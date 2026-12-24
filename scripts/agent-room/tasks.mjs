import { roomError } from './paths.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';

const MAX_TEXT = 300;
const MAX_TASKS = 500;
const KINDS = ['task', 'bug'];

// Words that fit any sentence, so on their own they do not say which task is meant.
const FILLERS = new Set('a an the it its that this these those them all everything with for from of to in on at by and or is are was be my me i we you now today tonight tomorrow then already here there so far ok okay thanks please'.split(' '));
const words = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const isTask = t => Number.isInteger(t?.n) && typeof t.text === 'string';

// A path's task or bug list, in its folder: { next, items }. A number is never used twice, so a chip in an old message
// can never reach another task. Read from disk each time, like the rest of the brain.
export class Tasks {
  constructor(brain) {
    this.brain = brain;
  }

  read(id) {
    let saved;
    try {
      saved = readJson(this.brain.file(id, 'tasks.json'), { next: 1, items: [] });
    } catch (error) {
      if (error.code === 'PATH_UNKNOWN') throw error;
    }
    if (!Number.isInteger(saved?.next) || !Array.isArray(saved.items) || !saved.items.every(isTask)) throw roomError('TASKS_UNREADABLE', `${id}/tasks.json in the brain folder is damaged. Repair or remove that file.`);
    return saved;
  }

  write(id, saved) {
    this.brain.known(id);
    writeJsonAtomic(this.brain.file(id, 'tasks.json'), saved);
  }

  list(id) { return this.read(id).items; }

  add(id, { text, kind = 'task', sources = [] }, now = Date.now()) {
    const saved = this.read(id);
    const clean = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
    if (!clean || clean.length > MAX_TEXT || !KINDS.includes(kind)) throw roomError('TASK_INVALID', `A task is 1 to ${MAX_TEXT} characters.`);
    if (saved.items.length >= MAX_TASKS) {
      const oldest = saved.items.filter(t => t.doneAt).sort((a, b) => a.doneAt.localeCompare(b.doneAt))[0];
      if (!oldest) throw roomError('TASK_INVALID', `At most ${MAX_TASKS} tasks can be open in one path.`);
      saved.items = saved.items.filter(t => t !== oldest);
    }
    const task = { n: saved.next, text: clean, kind, at: new Date(now).toISOString(), doneAt: null, sources };
    this.write(id, { next: saved.next + 1, items: [...saved.items, task] });
    return task;
  }

  set(id, n, done, now = Date.now()) {
    const saved = this.read(id);
    const task = this.pick(saved, n);
    task.doneAt = done ? task.doneAt ?? new Date(now).toISOString() : null;
    this.write(id, saved);
    return task;
  }

  remove(id, n) {
    const saved = this.read(id);
    const task = this.pick(saved, n);
    this.write(id, { ...saved, items: saved.items.filter(t => t !== task) });
  }

  pick(saved, n) {
    const task = saved.items.find(t => t.n === n);
    if (!task) throw roomError('TASK_UNKNOWN', 'This task is no longer in the list.');
    return task;
  }

  // The open tasks the owner can mean: the ones with exactly this text, else the ones with every one of these words.
  // "done for today" means no task.
  find(id, said) {
    const asked = words(said);
    if (!asked.length) return [];
    const open = this.list(id).filter(t => !t.doneAt);
    const same = open.filter(t => words(t.text).join(' ') === asked.join(' '));
    return same.length || asked.every(w => FILLERS.has(w)) ? same : open.filter(t => asked.every(w => words(t.text).includes(w)));
  }
}

import { dayAndTime, time } from './brain-actions.mjs';
import { GOAL } from './brain-prompt.mjs';
import { EXECUTIVE, fullName } from './brain.mjs';
import { roomError } from './paths.mjs';
import { visionReminders } from './reminders.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { dayOf } from './trackers.mjs';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const WINDOW_MS = 4 * 60 * 60_000; // how late a brief may still come, such as when the PC was off
const WEEK_MS = 7 * 24 * 60 * 60_000;
const MAX_NEXT = 10;
const MAX_TASKS = 50;
const MAX_BRIEF_TASKS = 20;
const MAX_GOALS = 3;
const MAX_GOAL = 200;
const AWAY_MS = 36 * 60 * 60_000; // nobody opened the house since the last brief, and that one is this old
const PARTS = { needs: 'Needs you', changed: 'What changed', looked: 'Looked at', missed: 'Could not look at', next: 'Next', goals: 'Goals' };

const lastMidnight = now => new Date(now).setHours(0, 0, 0, 0);
const byTime = (a, b) => a.at.localeCompare(b.at);

// What the whole Desk holds for today: the lists beside the Executive's chat, and the facts of its two daily briefs.
// Hub collects all of it, so a brief cannot name work that was never recorded. sessions(sinceMs): the Agent Room sessions
// that ended since then, as { title, stage }.
export class Briefs {
  constructor({ brain, tasks, reminders, trackers, sessions }) {
    Object.assign(this, { brain, tasks, reminders, trackers, sessions });
  }

  get file() { return this.brain.file(EXECUTIVE, 'briefs.json'); }

  // Two times, what was sent today and the owner's goals. A damaged file means "off", and new times replace it.
  read() {
    let saved = null;
    try { saved = readJson(this.file, {}); } catch { /* damaged */ }
    const damaged = !saved || typeof saved !== 'object' || Array.isArray(saved);
    const { morning, evening, sent, goals, sentAt } = damaged ? {} : saved;
    const valid = value => (TIME.test(value) ? value : null);
    return { times: { morning: valid(morning), evening: valid(evening) }, sent: { ...sent }, sentAt: Number(sentAt) || 0,
      goals: (Array.isArray(goals) ? goals : []).filter(g => typeof g === 'string' && g).slice(0, MAX_GOALS), damaged };
  }

  // Everything in the file at once, so that no change drops the rest.
  write(change) {
    const { times, sent, goals, sentAt } = this.read();
    writeJsonAtomic(this.file, { ...times, sent, goals, ...(sentAt ? { sentAt } : {}), ...change });
  }

  times() { return this.read().times; }

  goals() { return this.read().goals; }

  // What the owner wants to reach. They stand on top of Today and stay until the owner changes them.
  setGoals(list) {
    const goals = (Array.isArray(list) ? list : [null]).map(g => (typeof g === 'string' ? g.replace(/\s+/g, ' ').trim() : ''));
    if (goals.length > MAX_GOALS || goals.some(g => !g || g.length > MAX_GOAL)) throw roomError('GOALS_INVALID', `You can have up to three goals, each 1 to ${MAX_GOAL} characters.`);
    this.write({ goals });
    return goals;
  }

  setTimes({ morning, evening } = {}) {
    const clean = value => {
      if (value === null || value === undefined || value === '') return null;
      if (typeof value !== 'string' || !TIME.test(value)) throw roomError('BRIEF_TIME_INVALID', 'The time of a brief looks like 08:00.');
      return value;
    };
    const times = { morning: clean(morning), evening: clean(evening) };
    this.write(times);
    return times;
  }

  // What the house knows and Hub does not: what needs the owner, what its assistants did, and when somebody last had it open.
  house() {
    if (!this.brain.settings.house) return null;
    try { const own = readJson(this.brain.file(EXECUTIVE, 'house.json'), null); return own && typeof own === 'object' ? own : null; } catch { return null; }
  }

  // After some days away there is one brief, not one for each day: the next one waits until somebody is there again.
  away(now) {
    const { sentAt } = this.read(), here = Number(this.house()?.here);
    if (!sentAt || !here) return null;
    return here < sentAt ? 'away' : now - sentAt > AWAY_MS && now - here < WINDOW_MS ? 'back' : null;
  }

  due(now) {
    const { times, sent } = this.read(), away = this.away(now);
    if (away === 'away') return null;
    if (away === 'back' && !Object.values(sent).includes(dayOf(now))) { const kind = ['morning', 'evening'].find(k => times[k]); if (kind) return kind; }
    const late = kind => { const [h, m] = times[kind].split(':'); return now - new Date(now).setHours(h, m, 0, 0); };
    return ['evening', 'morning'].find(kind => times[kind] && sent[kind] !== dayOf(now) && late(kind) >= 0 && late(kind) <= WINDOW_MS) ?? null;
  }

  // When the next one comes, in ms, or null. A time that is over but still within its window counts as now.
  next(now) {
    const { times, sent } = this.read(), away = this.away(now);
    if (away === 'away') return null;
    const on = (kind, days) => { const d = new Date(now); d.setDate(d.getDate() + days); const [h, m] = times[kind].split(':'); return d.setHours(h, m, 0, 0); };
    const all = ['morning', 'evening'].filter(kind => times[kind]).map(kind => (sent[kind] !== dayOf(now) && now - on(kind, 0) <= WINDOW_MS ? on(kind, 0) : on(kind, 1)));
    return all.length ? Math.min(...all) : null;
  }

  sent(kind, now) {
    this.write({ sent: { ...this.read().sent, [kind]: dayOf(now) }, sentAt: now });
  }

  // The reminders and tasks of every active path. A file that cannot be read is named in `problems` and skipped.
  collect() {
    const all = this.brain.list();
    const paths = all.filter(p => !p.archived).map(p => ({ ...p, full: fullName(p, all) }));
    const names = new Map([[EXECUTIVE, 'Executive'], ...paths.map(p => [p.id, p.full])]);
    const problems = [];
    const read = work => {
      try {
        return work();
      } catch (error) {
        problems.push(error.message);
        return [];
      }
    };
    const reminders = read(() => this.reminders.list()).filter(r => names.has(r.path)).map(r => ({ ...r, pathName: names.get(r.path) }));
    const tasks = paths.flatMap(p => read(() => this.tasks.list(p.id)).map(t => ({ ...t, path: p.id, pathName: p.full })));
    return { paths, reminders, tasks, problems, read };
  }

  today(now) {
    const { reminders, tasks, problems } = this.collect();
    const { times, goals, damaged } = this.read();
    if (damaged) problems.push('executive/briefs.json in the brain folder is damaged, so briefs are off. Set their times again.');
    const soon = r => Date.parse(r.at) <= now + WEEK_MS;
    const open = reminders.filter(r => !r.doneAt);
    const openTasks = tasks.filter(t => !t.doneAt);
    const coming = open.filter(r => !r.dueSince && soon(r));
    return { problems, today: {
      goals,
      due: open.filter(r => r.dueSince),
      next: coming.slice(0, MAX_NEXT),
      moreNext: coming.slice(MAX_NEXT).filter(r => r.path !== EXECUTIVE).length, // its own are on its page
      vision: visionReminders(this.brain.settings.visionData).filter(soon).slice(0, MAX_NEXT),
      tasks: openTasks.slice(0, MAX_TASKS).map(({ path, pathName, n, text, kind }) => ({ path, pathName, n, text, kind })),
      moreTasks: Math.max(0, openTasks.length - MAX_TASKS),
      briefs: times,
    } };
  }

  // One line each. sources: every path its words came from; an AI that one of them refuses may not read the line.
  facts(kind, now, since = this.read().sentAt) {
    const own = this.house();
    if (own) return this.parts(kind, now, own, since);
    const { paths, reminders, tasks, read } = this.collect();
    const place = item => (item.path === EXECUTIVE ? '' : ` (${item.pathName})`);
    const from = (...items) => [...new Set(items.flatMap(i => [i.path, ...(i.sources ?? [])]))].filter(id => id !== EXECUTIVE);
    const fact = (text, ...items) => ({ text, sources: from(...items) });
    if (kind === 'morning') {
      const today = r => Date.parse(r.at) < lastMidnight(now) + 24 * 60 * 60_000;
      const when = at => (dayOf(at) === dayOf(now) ? time(new Date(at)) : dayAndTime(at));
      const open = reminders.filter(r => !r.doneAt);
      const openTasks = tasks.filter(t => !t.doneAt);
      const more = openTasks.slice(MAX_BRIEF_TASKS);
      return [
        ...open.filter(r => r.dueSince).map(r => fact(`Reminder, due since ${when(r.at)}: ${r.text}${place(r)}`, r)),
        ...open.filter(r => !r.dueSince && today(r)).map(r => fact(`Reminder at ${when(r.at)}: ${r.text}${place(r)}`, r)),
        ...visionReminders(this.brain.settings.visionData).filter(today).map(r => ({ text: `Vision reminds you at ${when(r.at)}: ${r.text}`, sources: [] })),
        ...openTasks.slice(0, MAX_BRIEF_TASKS).map(t => fact(`${t.kind === 'bug' ? 'Bug' : 'Task'}: ${t.text}${place(t)}`, t)),
        ...(more.length ? [fact(`And ${more.length} more open ${more.length === 1 ? 'task' : 'tasks'}.`, ...more)] : []),
      ];
    }
    const isToday = at => Boolean(at) && dayOf(at) === dayOf(now);
    const diary = paths.find(p => p.tracker === 'calories'); // these paths all share one
    const logged = paths.filter(p => p.tracker && (p.tracker !== 'calories' || p === diary))
      .flatMap(p => read(() => this.trackers.today(p.id, p.tracker, now)).map(e => ({ ...e, path: p.id, pathName: p.full }))).sort(byTime);
    return [
      ...this.goals().map(text => ({ text: `${GOAL}${text}`, sources: [] })),
      ...tasks.filter(t => isToday(t.doneAt)).map(t => fact(`${t.kind === 'bug' ? 'Bug' : 'Task'} done: ${t.text}${place(t)}`, t)),
      ...reminders.filter(r => isToday(r.lastDone)).sort((a, b) => a.lastDone.localeCompare(b.lastDone)).map(r => fact(`Reminder done: ${r.text}${place(r)}`, r)),
      ...logged.map(e => fact(`Logged: ${e.text}${place(e)}`, e)),
      ...read(() => this.sessions(lastMidnight(now))).map(s => ({ text: `Agent Room, ${s.stage}: ${s.title}`, sources: [] })),
    ];
  }

  // In the house a brief has five parts, what needs the owner first. A part without anything is left out.
  parts(kind, now, own, since) {
    const { paths, reminders, tasks, problems } = this.collect(), from = since || lastMidnight(now);
    const place = item => (item.path === EXECUTIVE ? '' : ` (${item.pathName})`), when = at => (dayOf(at) === dayOf(now) ? time(new Date(at)) : dayAndTime(at));
    const sources = item => [...new Set([item.path, ...(item.sources ?? [])])].filter(id => id !== EXECUTIVE);
    const lines = list => (Array.isArray(list) ? list : []).filter(l => typeof l?.text === 'string' && l.text).map(l => ({ text: l.text, sources: Array.isArray(l.sources) ? l.sources : [], at: Number(l.at) || 0 }));
    const few = (all, most, word) => [...all.slice(0, most), ...(all.length > most ? [{ text: `And ${all.length - most} more ${word}.`, sources: [] }] : [])];
    const open = reminders.filter(r => !r.doneAt), openTasks = tasks.filter(t => !t.doneAt), names = new Set(paths.map(p => p.id));
    const today = r => Date.parse(r.at) < lastMidnight(now) + 24 * 60 * 60_000, fresh = at => Boolean(at) && Date.parse(at) >= from;
    const made = {
      needs: few([...open.filter(r => r.dueSince).map(r => ({ text: `Reminder, due since ${when(r.at)}: ${r.text}${place(r)}`, sources: sources(r) })), ...lines(own.needs)], 3, 'on Today'),
      changed: [
        ...tasks.filter(t => fresh(t.doneAt)).map(t => ({ text: `${t.kind === 'bug' ? 'Bug' : 'Task'} done: ${t.text}${place(t)}`, sources: sources(t) })),
        ...reminders.filter(r => fresh(r.lastDone)).map(r => ({ text: `Reminder done: ${r.text}${place(r)}`, sources: sources(r) })),
        ...lines(own.changed).filter(l => l.at >= from),
        ...this.sessionLines(from, problems),
      ],
      looked: [{ text: `${paths.length} ${paths.length === 1 ? 'path' : 'paths'}, ${openTasks.length} open ${openTasks.length === 1 ? 'task' : 'tasks'}, ${open.length} ${open.length === 1 ? 'reminder' : 'reminders'}`, sources: [] }, ...lines(own.looked)],
      missed: [...problems.map(text => ({ text, sources: [] })), ...lines(own.missed)],
      next: [...open.filter(r => !r.dueSince && today(r)).sort(byTime).map(r => ({ text: `${when(r.at)}: ${r.text}${place(r)}`, sources: sources(r) })), ...openTasks.map(t => ({ text: `${t.text}${place(t)}`, sources: sources(t) }))].slice(0, 3),
      goals: kind === 'evening' ? this.goals().map(text => ({ text: `${GOAL}${text}`, sources: [] })) : [],
    };
    return Object.entries(PARTS).flatMap(([part, title]) => made[part].map(({ text, sources }) => ({ text, sources: sources.filter(id => names.has(id)).length === sources.length ? sources : [...sources, 'gone'], part: title })));
  }

  sessionLines(since, problems) {
    try { return this.sessions(since).map(s => ({ text: `Agent Room, ${s.stage}: ${s.title}`, sources: [] })); } catch (error) { problems.push(error.message); return []; }
  }
}

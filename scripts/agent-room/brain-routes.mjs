import { readOffer } from './brain-prompt.mjs';
import { EXECUTIVE } from './brain.mjs';
import { listDebateFolders, roomError } from './paths.mjs';
import { projectKey } from './project-page.mjs';

const PATHS = /^\/desk\/paths\/([a-z0-9-]+)(?:\/(notes|chat|retry|act|items|do|undo|delete))?$/;
const FILE = /^\/desk\/paths\/([a-z0-9-]+)\/files\/(m-[0-9a-f]{12})\/(\d{1,3})$/;
const MAX_MESSAGES = 200;
const invalid = () => roomError('ITEM_INVALID', 'An item is changed with its list, its ref and what to do: done, open, remove, later or change.');

// The Desk's requests as { status, body }, an attached file as { file }, or null when the request is not one of them. Errors are thrown with a code.
// Everything the owner changes here also goes into the brain's local history. agentRoom: what the Agent Room does now;
// quota: the plan limits read last; now: the time in ms.
export function deskRoute({ brain, desk, settings, tasks, reminders, trackers, briefs, agentRoom, quota, now }, method, pathname, body) {
  const route = `${method} ${pathname}`;
  if (route === 'GET /desk') {
    const all = brain.list();
    // shortcut: every list reads each path's whole chat to count what waits for the owner; keep a count if that gets slow.
    const waiting = id => brain.chat(id).reduce((sum, m) => {
      const open = (m.actions ?? []).filter(a => a.state === 'waiting').length;
      return sum + (m.short ? Math.min(open, 1) : open); // one entry offered for several paths is one question
    }, 0);
    const { today, problems } = briefs.today(now);
    const state = id => ({ waiting: waiting(id), thinking: desk.thinking(id), due: today.due.filter(r => r.path === id).length });
    return { status: 200, body: {
      paths: all.map(p => ({ ...p, readers: brain.readers(p.id, all), ...state(p.id) })), folders: listDebateFolders(settings),
      executive: state(EXECUTIVE), today: { ...today, room: agentRoom, quota }, problems,
    } };
  }
  // For Vision, which says them aloud. Hub's own page never asks for this, and Hub does not pass it on.
  if (route === 'GET /desk/due') return { status: 200, body: { due: reminders.due().map(({ id, text, at, dueSince }) => ({ id, text, at, dueSince })) } };
  // Only in the house: it takes the brain, or gives it back to version 1.
  if (settings.house && ['POST /desk/enter', 'POST /desk/leave'].includes(route)) {
    if (route.endsWith('enter')) brain.enter();
    else brain.leave();
    brain.save(`desk: ${route.slice(11)}`);
    return { status: 200, body: { ok: true } };
  }
  if (route === 'POST /desk/briefs') {
    const times = briefs.setTimes(body);
    brain.save('desk: brief times');
    return { status: 200, body: { briefs: times } };
  }
  if (route === 'POST /desk/goals') {
    const goals = briefs.setGoals(body?.goals);
    brain.save('desk: goals');
    return { status: 200, body: { goals } };
  }
  if (route === 'POST /desk/paths') {
    const path = brain.create(body);
    brain.save(`desk: new path ${path.id}`);
    return { status: 201, body: { path } };
  }
  const [, holder, message, n] = (method === 'GET' && FILE.exec(pathname)) || [];
  if (holder) return { file: desk.files.read(brain.get(holder).id, message, Number(n)) };
  const [, id, verb] = PATHS.exec(pathname) ?? [];
  if (!id) return null;
  if (method === 'GET' && !verb) {
    const all = brain.list();
    const path = brain.get(id, all);
    const problems = [];
    const read = work => { try { return work(); } catch (error) { problems.push(error.message); return []; } };
    const { tracker } = path;
    return { status: 200, body: {
      path, sources: brain.sources(id, all).map(s => ({ id: s.id, name: s.name })), readers: brain.readers(id, all),
      notes: brain.notes(id), messages: brain.chat(id).slice(-MAX_MESSAGES), thinking: desk.thinking(id),
      tasks: read(() => tasks.list(id)), reminders: read(() => reminders.list().filter(r => r.path === id)),
      tracker: tracker && { kind: tracker, today: read(() => trackers.today(id, tracker, now)), recent: read(() => trackers.recent(id, tracker)), problem: trackers.problem(tracker) }, problems,
      page: path.repo ? projectKey({ projectDir: path.repo }) : null,
    } };
  }
  if (method !== 'POST') return null;
  if (!verb) {
    if (id === EXECUTIVE && desk.thinking(id)) throw roomError('PATH_BUSY', 'The Executive is still answering.');
    const path = brain.update(id, body);
    brain.save(`desk: ${id} changed`);
    return { status: 200, body: { path } };
  }
  if (verb === 'notes') {
    try {
      const notes = brain.writeNotes(id, body.text, body.version);
      brain.save(`desk: ${id} notes`);
      return { status: 200, body: { notes } };
    } catch (error) {
      if (error.code !== 'NOTES_CHANGED') throw error;
      return { status: 409, body: { error: error.code, message: error.message, notes: brain.notes(id) } };
    }
  }
  if (verb === 'chat') return { status: 202, body: { message: desk.ask(id, body) } };
  if (verb === 'retry') {
    desk.retry(id, { fresh: body?.fresh === true, along: body?.along, alongFor: body?.alongFor });
    return { status: 202, body: { ok: true } };
  }
  if (verb === 'act') return { status: 200, body: { message: desk.act(id, body) } };
  if (verb === 'items') {
    changeItem({ brain, tasks, reminders, trackers, now }, id, body);
    brain.save(`desk: ${id} ${body.list}`);
    return { status: 200, body: { ok: true } };
  }
  // What a chat outside of the Desk offers for this path, by the same rules. said: the owner's own words there. from: the
  // paths whose notes the AI had read.
  if (verb === 'do') {
    const path = brain.get(id);
    if (path.archived) throw roomError('PATH_ARCHIVED', 'Restore this path first.');
    const action = desk.actions.perform(id, readOffer(body, path), { said: typeof body.said === 'string' ? body.said : '', drew: Array.isArray(body.from) ? body.from.filter(f => f !== id) : [], now });
    brain.save(`desk: ${id}`);
    return { status: 200, body: { action } };
  }
  if (verb === 'undo') {
    const { path: _path, ...action } = body.action ?? {};
    if (!['task', 'done', 'bug', 'remind', 'log'].includes(action.type)) throw roomError('ACTION_UNKNOWN');
    const change = desk.actions.undo(brain.get(id).id, action);
    brain.save(`desk: ${id}`);
    return { status: 200, body: { action: { ...action, ...change } } };
  }
  // Deleting cannot be undone in the Desk, so the owner types the path's name.
  if (brain.get(id).name !== body.name) throw roomError('PATH_NAME_MISMATCH', 'Type the name of this path exactly to delete it.');
  if (desk.thinking(id)) throw roomError('PATH_BUSY', 'This path is still answering.');
  brain.remove(id);
  try {
    reminders.dropPath(id);
  } catch (error) {
    if (error.code !== 'REMINDERS_UNREADABLE') throw error; // damaged: nothing in it is shown or due either way
  }
  brain.save(`desk: ${id} deleted`);
  return { status: 200, body: { ok: true } };
}

// The owner ticks, reopens or removes one thing that Hub keeps for this path.
function changeItem({ brain, tasks, reminders, trackers, now }, id, { list, ref, do: what, dueSince, at, text, repeat }) {
  if (list === 'tasks' && ['done', 'open'].includes(what)) tasks.set(id, ref, what === 'done', now);
  else if (list === 'tasks' && what === 'remove') tasks.remove(id, ref);
  else if (list === 'reminders' && ['done', 'remove', 'later', 'change'].includes(what)) {
    if (!reminders.list().some(r => r.id === ref && r.path === id)) throw roomError('REMINDER_UNKNOWN', 'This reminder is no longer there.');
    if (what === 'done') reminders.done(ref, dueSince, now);
    else if (what === 'later') reminders.later(ref, { at, dueSince }, now);
    else if (what === 'change') reminders.change(ref, { at, text, repeat }, now);
    else reminders.remove(ref);
  } else if (list === 'tracker' && what === 'remove') {
    const { tracker } = brain.get(id);
    if (!tracker) throw roomError('ENTRY_UNKNOWN', 'This path has no tracker.');
    trackers.remove(id, tracker, String(ref));
  } else throw invalid();
}

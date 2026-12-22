import { listDebateFolders, roomError } from './paths.mjs';

const PATHS = /^\/desk\/paths\/([a-z0-9-]+)(?:\/(notes|chat|retry|act|delete))?$/;
const MAX_MESSAGES = 200;

// The Desk's requests as { status, body }, or null when the request is not one of them. Errors are thrown with a code.
// Everything the owner changes here also goes into the brain's local history.
export function deskRoute({ brain, desk, settings }, method, pathname, body) {
  const route = `${method} ${pathname}`;
  if (route === 'GET /desk') {
    const all = brain.list();
    // shortcut: every list reads each path's whole chat to count what waits for the owner; keep a count if that gets slow.
    const waiting = id => brain.chat(id).flatMap(m => m.actions ?? []).filter(a => a.state === 'waiting').length;
    return { status: 200, body: { paths: all.map(p => ({ ...p, readers: brain.readers(p.id, all), waiting: waiting(p.id), thinking: desk.thinking(p.id) })), folders: listDebateFolders(settings) } };
  }
  if (route === 'POST /desk/paths') {
    const path = brain.create(body);
    brain.save(`desk: new path ${path.id}`);
    return { status: 201, body: { path } };
  }
  const [, id, verb] = PATHS.exec(pathname) ?? [];
  if (!id) return null;
  if (method === 'GET' && !verb) {
    const all = brain.list();
    return { status: 200, body: {
      path: brain.get(id, all), sources: brain.sources(id, all).map(s => ({ id: s.id, name: s.name })), readers: brain.readers(id, all),
      notes: brain.notes(id), messages: brain.chat(id).slice(-MAX_MESSAGES), thinking: desk.thinking(id),
    } };
  }
  if (method !== 'POST') return null;
  if (!verb) {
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
    desk.retry(id);
    return { status: 202, body: { ok: true } };
  }
  if (verb === 'act') return { status: 200, body: { message: desk.act(id, body) } };
  // Deleting cannot be undone in the Desk, so the owner types the path's name.
  if (brain.get(id).name !== body.name) throw roomError('PATH_NAME_MISMATCH', 'Type the name of this path exactly to delete it.');
  if (desk.thinking(id)) throw roomError('PATH_BUSY', 'This path is still answering.');
  brain.remove(id);
  brain.save(`desk: ${id} deleted`);
  return { status: 200, body: { ok: true } };
}

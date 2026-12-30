import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AGENT_IDS } from './parse.mjs';
import { resolveDebateFolder, roomError } from './paths.mjs';
import { commitAll, initRepo } from './project.mjs';
import { readJson, writeFileAtomic, writeJsonAtomic } from './store.mjs';
import { TRACKERS } from './trackers.mjs';

export const MAX_NOTES = 20_000;
const MAX_VAULT_NOTES = 200_000; // a note of the owner's own vault may be longer than what this page takes
// The assistant at the top of the Desk. It has a chat and notes like a path, but it is not one: it is never listed, cannot
// change, and only Claude answers there.
export const EXECUTIVE = 'executive';
const EXECUTIVE_CHAT = Object.freeze({ id: EXECUTIVE, name: 'Executive', kind: EXECUTIVE, parent: null, looks: [], repo: null, tracker: null, archived: false });
const MAX_NAME = 40;
const MAX_LOOKS = 8;
const PATH_ID = /^[a-z0-9-]{1,40}-[0-9a-f]{6}$/;

const slug = name => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '') || 'path';
const hex = bytes => randomBytes(bytes).toString('hex');
const GONE = 'Your brain’s folder is not there.';
const versionOf = text => createHash('sha256').update(text).digest('hex').slice(0, 12);

// "Work / Tasks"
export function fullName(path, all) {
  const parent = path.parent && all.find(p => p.id === path.parent);
  return parent ? `${parent.name} / ${path.name}` : path.name;
}

// The one path someone means by its id, name or full name; undefined when there is none, or more than one.
export function pathNamed(paths, said, all = paths) {
  const plain = text => String(text).toLowerCase().replace(/\s*\/\s*/g, '/').trim();
  const wanted = plain(said);
  const fits = paths.filter(p => [p.id, plain(p.name), plain(fullName(p, all))].includes(wanted));
  return fits.length === 1 ? fits[0] : undefined;
}

function cleanName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > MAX_NAME || /[\r\n]/.test(name)) throw roomError('PATH_NAME_INVALID', `A name is 1 to ${MAX_NAME} characters on one line.`);
  return name;
}

// The Desk's paths, notes and chats: plain files under brainRoot, one folder per path (path.json, notes.md, chat.jsonl).
// Everything is read from disk each time, so the files are the only truth. Only Hub writes here; the AIs never do.
// settings.vault: the owner's folder of notes. A path with a folder in it keeps its notes there, as wiki/Notes.md.
export class Brain {
  constructor(settings) {
    this.settings = settings;
  }

  // Version 1 and the house can both read this folder, and only one of them has it: the marker says which.
  // settings.house: this engine is the house's.
  get elsewhere() { return existsSync(join(this.settings.brainRoot, 'in-the-house.json')) !== Boolean(this.settings.house); }

  file(id, name = '') {
    if (id === EXECUTIVE) return join(this.settings.brainRoot, EXECUTIVE, name);
    if (typeof id !== 'string' || !PATH_ID.test(id)) throw roomError('PATH_UNKNOWN', String(id));
    return join(this.settings.brainRoot, 'paths', id, name);
  }

  // Every path, oldest first. A damaged path.json costs only its own path.
  list() {
    const root = join(this.settings.brainRoot, 'paths');
    const paths = (existsSync(root) ? readdirSync(root) : []).filter(id => PATH_ID.test(id)).flatMap(id => {
      try {
        const saved = readJson(this.file(id, 'path.json'));
        return saved ? [{ id, tracker: null, ...(this.settings.vault ? { folder: null } : {}), ...saved }] : [];
      } catch (error) {
        console.warn(`Desk: ${id}/path.json cannot be read (${error.message}).`);
        return [];
      }
    });
    const byId = new Map(paths.map(p => [p.id, p]));
    return paths.map(p => ({ ...p, archived: p.archived || Boolean(byId.get(p.parent)?.archived) }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  // all: a list the caller already has, so one request reads the files once.
  get(id, all = this.list()) {
    if (id === EXECUTIVE) return { ...EXECUTIVE_CHAT, agents: [this.leader()] };
    this.file(id);
    const path = all.find(p => p.id === id);
    if (!path) throw roomError('PATH_UNKNOWN', id);
    return path;
  }

  // Which AI is the Executive. The owner chooses it; Claude when nothing was chosen.
  leader() {
    let ai;
    try { ({ ai } = readJson(this.file(EXECUTIVE, 'leader.json')) ?? {}); } catch { /* damaged: as if nothing was chosen */ }
    return AGENT_IDS.includes(ai) ? ai : 'claude';
  }

  known(id) {
    if (id !== EXECUTIVE && !existsSync(this.file(id, 'path.json'))) throw roomError('PATH_UNKNOWN', id);
  }

  create({ name, parent = null, looks = [], kind = 'path', folder } = {}) {
    const all = this.list();
    if (kind !== 'path' && kind !== 'mix') throw roomError('PATH_KIND_INVALID', String(kind));
    const cleaned = cleanName(name);
    if (parent !== null) {
      const main = all.find(p => p.id === parent);
      if (kind === 'mix' || !main || main.archived || main.parent || main.kind === 'mix') throw roomError('PATH_PARENT_INVALID', 'A sub path goes under an active main path.');
    }
    const id = `${slug(cleaned)}-${hex(3)}`;
    // Two paths made in the same millisecond still keep their order.
    const createdAt = new Date(Math.max(Date.now(), ...all.map(p => Date.parse(p.createdAt) + 1))).toISOString();
    this.write(id, { name: cleaned, kind, parent, looks: this.cleanLooks(looks, { id, kind, looks: [] }, all), agents: parent ? this.get(parent, all).agents : [...AGENT_IDS], repo: null, archived: false, ...(folder === undefined ? {} : { folder: this.cleanFolder(folder, id, all) }), createdAt });
    return this.get(id);
  }

  // Only the fields named here can change; the rest of `change` is ignored.
  update(id, change = {}) {
    if (id === EXECUTIVE) {
      if (!AGENT_IDS.includes(change.ai)) throw roomError('PATH_FIXED', 'Only the AI of the Executive can be changed.');
      mkdirSync(this.file(id), { recursive: true });
      writeJsonAtomic(this.file(id, 'leader.json'), { ai: change.ai });
      return this.get(id);
    }
    const all = this.list();
    const path = this.get(id, all);
    const next = { ...readJson(this.file(id, 'path.json')) };
    if (change.name !== undefined) next.name = cleanName(change.name);
    if (change.looks !== undefined) next.looks = this.cleanLooks(change.looks, path, all);
    if (change.agents !== undefined) {
      if (!Array.isArray(change.agents) || !change.agents.every(a => AGENT_IDS.includes(a))) throw roomError('PATH_AGENTS_INVALID');
      next.agents = AGENT_IDS.filter(a => change.agents.includes(a));
    }
    if (change.repo !== undefined) next.repo = change.repo === null ? null : resolveDebateFolder(change.repo, this.settings);
    if (change.tracker !== undefined) {
      if (change.tracker !== null && (path.kind === 'mix' || !TRACKERS.includes(change.tracker))) throw roomError('PATH_TRACKER_INVALID', 'A path can track calories, gym or weight. A mix cannot.');
      next.tracker = change.tracker;
    }
    if (change.archived !== undefined) {
      if (typeof change.archived !== 'boolean') throw roomError('PATH_ARCHIVED_INVALID');
      next.archived = change.archived;
    }
    if (change.folder !== undefined) next.folder = this.cleanFolder(change.folder, id, all);
    this.write(id, next);
    if (change.folder !== undefined) this.bringNotes(id);
    return this.get(id);
  }

  remove(id) {
    if (id === EXECUTIVE) throw roomError('PATH_FIXED', 'The Executive cannot be deleted.');
    const path = this.get(id);
    const others = this.list().filter(p => p.id !== id);
    if (!path.archived) throw roomError('PATH_NOT_ARCHIVED', 'Archive this path before deleting it.');
    if (others.some(p => p.parent === id)) throw roomError('PATH_HAS_CHILDREN', 'Delete its sub paths first.');
    try {
      this.commit(`desk: before deleting ${id}`); // its last version stays in the local history
    } catch (error) {
      throw roomError('HISTORY_NOT_SAVED', `Nothing was deleted, because its last version could not be saved in the history first (${error.message.replace(/\s+/g, ' ')}).`);
    }
    writeJsonAtomic(this.deletedFile, { ...readJson(this.deletedFile), [id]: path.agents });
    for (const other of others.filter(p => p.looks.includes(id))) {
      const saved = readJson(this.file(other.id, 'path.json'));
      this.write(other.id, { ...saved, looks: saved.looks.filter(l => l !== id) });
    }
    rmSync(this.file(id), { recursive: true, force: true });
  }

  get deletedFile() { return join(this.settings.brainRoot, 'deleted.json'); }

  // The AIs each path allows, by id. A deleted path keeps the ones it had, for the notes and answers it left in other paths.
  allowedBy(all = this.list()) {
    return new Map([...Object.entries(readJson(this.deletedFile, {})), ...all.map(p => [p.id, p.agents])]);
  }

  write(id, path) {
    writeJsonAtomic(this.file(id, 'path.json'), path);
  }

  // A look that points at a path archived meanwhile may stay: it counts again once that path is restored.
  cleanLooks(value, path, all) {
    const looks = Array.isArray(value) ? [...new Set(value)] : null;
    const valid = looks && looks.length <= MAX_LOOKS && looks.length >= (path.kind === 'mix' ? 2 : 0)
      && looks.every(id => id !== path.id && all.some(p => p.id === id && p.kind !== 'mix' && (!p.archived || path.looks.includes(id))));
    if (!valid) throw roomError('PATH_LOOKS_INVALID', `A path looks at up to ${MAX_LOOKS} other active paths; a mix needs at least two.`);
    return looks;
  }

  // A folder inside the vault, with "/" between its parts. No other path has it.
  cleanFolder(value, id, all) {
    const parts = typeof value === 'string' ? value.split('/') : [];
    const { vault } = this.settings;
    if (!vault || !parts.length || parts.some(p => !p.trim() || p.startsWith('.') || /[\\:]/.test(p))) throw roomError('PATH_FOLDER_INVALID', 'Choose a folder inside your brain.');
    const same = p => p.folder && resolve(vault, p.folder).toLowerCase() === resolve(vault, value).toLowerCase();
    if (all.some(p => p.id !== id && same(p))) throw roomError('PATH_FOLDER_INVALID', 'This folder belongs to another path.');
    return value;
  }

  // What a path reads besides itself: its own sub paths and the paths it looks at. Their own looks do not come along.
  // The Executive reads every path that allows the AI it is.
  sources(id, all = this.list()) {
    if (id === EXECUTIVE) return all.filter(p => !p.archived && p.agents.includes(this.leader()));
    const path = this.get(id, all);
    return all.filter(p => !p.archived && (p.parent === id || path.looks.includes(p.id)));
  }

  // The AIs that every path in the answer allows.
  readers(id, all = this.list()) {
    const involved = [this.get(id, all), ...this.sources(id, all)];
    return AGENT_IDS.filter(agent => involved.every(p => p.agents.includes(agent)));
  }

  // The path's folder in the vault, or null.
  home(id) {
    if (!this.settings.vault || id === EXECUTIVE) return null;
    const folder = readJson(this.file(id, 'path.json'))?.folder;
    return folder ? join(this.settings.vault, ...folder.split('/')) : null;
  }

  // gone: the vault is not there right now, such as on a drive that is not plugged in.
  notes(id) {
    this.known(id);
    const home = this.home(id);
    const file = home ? join(home, 'wiki', 'Notes.md') : this.file(id, 'notes.md');
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    return { text, version: versionOf(text), ...(home && !existsSync(this.settings.vault) ? { gone: true } : {}) };
  }

  // What the path's list of notes says, or ''.
  index(id) {
    const home = this.home(id);
    const file = home && join(home, 'wiki', 'Index.md');
    return file && existsSync(file) ? readFileSync(file, 'utf8') : '';
  }

  // Notes written before the path had a folder, or in version 1 since, come along. The old file stays as it is.
  bringNotes(id) {
    const old = this.file(id, 'notes.md');
    if (!this.home(id) || !existsSync(old)) return;
    const text = readFileSync(old, 'utf8');
    const saved = readJson(this.file(id, 'path.json'));
    if (saved.notesFrom === versionOf(text)) return;
    const now = this.notes(id);
    const there = new Set(now.text.split('\n').map(l => l.trimEnd()));
    const missing = text.split('\n').filter(l => l.trim() && !there.has(l.trimEnd())).join('\n');
    if (missing) this.writeNotes(id, `${now.text}${now.text && !now.text.endsWith('\n') ? '\n' : ''}${missing}\n`, now.version);
    this.write(id, { ...saved, notesFrom: versionOf(text) });
  }

  // The house takes the brain, or gives it back with the notes as they are now.
  enter() { for (const { id, folder } of this.list()) if (folder) this.bringNotes(id); }

  leave() {
    for (const { id, folder } of this.list()) {
      if (!folder) continue;
      const { text, version, gone } = this.notes(id);
      if (gone) throw roomError('VAULT_GONE', GONE);
      writeFileAtomic(this.file(id, 'notes.md'), text);
      this.write(id, { ...readJson(this.file(id, 'path.json')), notesFrom: version });
    }
  }

  // version: what the writer last read. A stale one is refused, so two hands never overwrite each other silently.
  writeNotes(id, text, version) {
    if (typeof text !== 'string') throw roomError('NOTES_INVALID');
    const now = this.notes(id);
    if (now.gone) throw roomError('VAULT_GONE', GONE);
    if (now.version !== version) throw roomError('NOTES_CHANGED', 'These notes changed since you opened them.');
    const home = this.home(id);
    const clean = home ? text : text.replace(/\r\n?/g, '\n'); // a file of the vault keeps the line ends it has
    const most = home ? MAX_VAULT_NOTES : MAX_NOTES;
    if (clean.length > most) throw roomError('NOTES_TOO_LONG', `Notes hold up to ${most} characters.`);
    if (home) {
      const file = join(home, 'wiki', 'Notes.md');
      (this.settings.writeNote ?? writeFileAtomic)(file, clean, existsSync(file) ? now.text : null);
    } else writeFileAtomic(this.file(id, 'notes.md'), clean);
    return this.notes(id);
  }

  // False when the notes already hold this line.
  addNote(id, line) {
    const { text, version } = this.notes(id);
    if (text.split('\n').some(l => l.trimEnd() === `- ${line}`)) return false;
    this.writeNotes(id, `${text}${text && !text.endsWith('\n') ? '\n' : ''}- ${line}\n`, version);
    return true;
  }

  // False when the owner already edited it away.
  dropNote(id, line) {
    const { text, version } = this.notes(id);
    const lines = text.split('\n');
    const at = lines.findLastIndex(l => l.trimEnd() === `- ${line}`);
    if (at < 0) return false;
    this.writeNotes(id, lines.toSpliced(at, 1).join('\n'), version);
    return true;
  }

  // The notes an AI wrote with other paths in view, by line: [line, those paths' ids]. A line the owner rewrote is the owner's.
  noteSources(id) {
    return new Map(this.chat(id).flatMap(m => (m.actions ?? []).filter(a => a.type === 'note' && a.state === 'done').map(a => [`- ${a.text}`, a.sources ?? m.sources ?? []])));
  }

  // Messages, oldest first, with later action marks folded in. A line cut off by a crash is skipped.
  // shortcut: reads the whole chat file each time; add an index when a chat passes a few thousand messages.
  chat(id) {
    this.known(id);
    const file = this.file(id, 'chat.jsonl');
    const messages = new Map();
    for (const line of existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []) {
      let entry = null;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.mark) {
        const { mark, n, ...change } = entry;
        const action = messages.get(mark)?.actions?.find(a => a.n === n);
        if (action) Object.assign(action, change);
      } else if (entry?.id) messages.set(entry.id, entry);
    }
    return [...messages.values()];
  }

  newId() { return `m-${hex(6)}`; }

  append(id, entry) {
    const message = { id: this.newId(), at: new Date().toISOString(), ...entry };
    this.addLine(id, message);
    return message;
  }

  // Changes one action of one message, by adding a line: chat files only ever grow.
  mark(id, messageId, n, change) {
    const find = () => this.chat(id).find(m => m.id === messageId);
    if (!find()?.actions?.some(a => a.n === n)) throw roomError('ACTION_UNKNOWN');
    this.addLine(id, { mark: messageId, n, ...change });
    return find();
  }

  // The line break comes first, so a line cut off by a crash never swallows the next one.
  addLine(id, value) {
    this.known(id);
    if (id === EXECUTIVE) mkdirSync(this.file(id), { recursive: true });
    appendFileSync(this.file(id, 'chat.jsonl'), `\n${JSON.stringify(value)}`, 'utf8');
  }

  // One commit in the brain's own local history.
  commit(what) {
    const { brainRoot } = this.settings;
    if (existsSync(join(brainRoot, '.git'))) commitAll(brainRoot, what);
    else if (existsSync(brainRoot)) initRepo(brainRoot, what);
  }

  // The files are already saved, so a git problem only warns.
  save(what) {
    try {
      this.commit(what);
    } catch (error) {
      console.warn(`Desk: history was not saved (${error.message}).`);
    }
  }
}

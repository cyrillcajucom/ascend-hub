import { execFile } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pdfTools } from './attachments.mjs';
import { DESK_LIMITS, kindOf, mimeOf } from './file-kinds.mjs';
import { roomError } from './paths.mjs';

const MB = 1024 * 1024;
// What one turn can open: the newest message's files, then earlier ones while they fit.
const TURN_FILES = 300;
const TURN_BYTES = 24 * MB;
const SHOWN = 5; // pictures that go in with the question; an AI opens the others itself when it needs them
const DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?=\.|$)/i; // names Windows keeps for itself

// "site/src/a.js" with only characters every system can hold. A part such as ".." disappears, so it stays inside its folder.
const cleanPath = value => (typeof value === 'string' ? value : '').normalize('NFC').split(/[\\/]/)
  .map(part => part.replace(/[^\p{L}\p{M}\p{N} ._()-]/gu, '-').replace(/^ +|[ .]+$/g, '').replace(DEVICE, '_$&')).filter(Boolean).join('/');

function free(path, used) {
  const [, stem, ext = ''] = /^(.*?)(\.[^./]*)?$/.exec(path);
  let name = path;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem}-${n}${ext}`;
  used.add(name.toLowerCase());
  return name;
}

// The owner's uploads ({ path, data: base64 }) checked, as { path, kind, bytes }.
export function cleanUpload(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > DESK_LIMITS.files) throw roomError('ATTACHMENTS_INVALID', `Attach at most ${DESK_LIMITS.files} files to one message.`);
  const used = new Set();
  let total = 0;
  const files = list.map(item => {
    const path = cleanPath(item?.path);
    if (!path || path.length > DESK_LIMITS.name) throw roomError('ATTACHMENTS_INVALID', path ? `The name of ${path.slice(0, 40)}… is too long.` : 'An attached file has no name.');
    const bytes = typeof item.data === 'string' ? Buffer.from(item.data, 'base64') : null;
    const kind = bytes && kindOf(path, bytes);
    if (!kind) throw roomError('ATTACHMENT_TYPE', `${path}: the AIs can read pictures (PNG, JPEG, GIF, WebP), PDF and text files. Save another kind as PDF first.`);
    total += bytes.length;
    if (!bytes.length || bytes.length > DESK_LIMITS.file || total > DESK_LIMITS.total) throw roomError('ATTACHMENT_SIZE', `${path}: ${bytes.length ? 'at most 8 MB a file and 12 MB in all' : 'the file is empty'}.`);
    return { path: free(path, used), kind, bytes };
  });
  const both = files.find(f => files.some(o => o.path.toLowerCase().startsWith(`${f.path.toLowerCase()}/`)));
  if (both) throw roomError('ATTACHMENTS_INVALID', `A file and a folder are both called ${both.path}.`);
  return files;
}

const run = (command, args, cwd) => new Promise(resolve => {
  execFile(command, args, { cwd, timeout: 30_000, windowsHide: true }, error => resolve(!error));
});

// Puts a PDF's text beside it, once, for the AIs that cannot open a PDF. False when it has none or no tool can read it.
async function pdfText(file, settings) {
  if (existsSync(`${file}.txt`)) return statSync(`${file}.txt`).size > 0; // empty: a scan, tried before
  const empty = mkdtempSync(join(tmpdir(), 'ascend-pdf-')); // so nothing beside the PDF can shadow a module, and half a text is never kept
  const out = join(empty, 'text.txt');
  try {
    for (const [command, args] of pdfTools(file, out, settings)) {
      if (!await run(command, args, empty) || !existsSync(out)) continue;
      const hasText = Boolean(readFileSync(out, 'utf8').trim());
      if (hasText) copyFileSync(out, `${file}.txt`);
      else writeFileSync(`${file}.txt`, '');
      return hasText;
    }
    return false;
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
}

// What the owner attached in the Desk's chats: files/<message id>/ beside the chat. They stay out of the brain's history, so
// deleting a path really deletes them.
export class DeskFiles {
  constructor(brain, settings) {
    this.brain = brain;
    this.settings = settings;
  }

  get turnsRoot() { return join(this.settings.buildsRoot, '.desk-files'); }

  // Removes copies that a turn could not, such as when Hub was closed during one. Only before the first turn.
  clear() { return rm(this.turnsRoot, { recursive: true, force: true }).catch(error => console.warn(`Desk: ${this.turnsRoot} was not removed (${error.message}).`)); }

  folder(id, message) { return join(this.brain.file(id, 'files'), message); }

  // Keeps the cleaned files of a new message; gives back what the message says about them.
  save(id, message, files) {
    const folder = this.folder(id, message);
    try {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, '..', '.gitignore'), '*\n');
      for (const { path, bytes } of files) {
        mkdirSync(dirname(join(folder, path)), { recursive: true });
        writeFileSync(join(folder, path), bytes);
      }
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
    return files.map(({ path, kind, bytes }) => ({ path, kind, size: bytes.length }));
  }

  // One attached file, by its place in its message, for the page.
  read(id, message, n) {
    const file = this.brain.chat(id).find(m => m.id === message)?.files?.[n];
    const where = file && join(this.folder(id, message), file.path);
    if (!where || !existsSync(where)) throw roomError('FILE_UNKNOWN', 'This file is no longer there.');
    return { bytes: readFileSync(where), type: mimeOf(file.path), name: file.path.split('/').at(-1) };
  }

  // Copies what these messages carry into a folder for one turn, because an AI never works inside the brain. The last message
  // is the question. Each message's files are in a folder with its number, which stays the same for the whole chat.
  // Null when there is nothing to open. of: message id -> its files there. images: the question's first pictures.
  async lay(id, messages) {
    const numbers = new Map(this.brain.chat(id).filter(m => m.files).map((m, i) => [m.id, i + 1]));
    const wanted = [];
    let files = 0;
    let bytes = 0;
    for (const m of messages.filter(m => m.files && existsSync(this.folder(id, m.id))).reverse()) {
      files += m.files.length;
      bytes += m.files.reduce((sum, f) => sum + f.size, 0);
      if (files > TURN_FILES || bytes > TURN_BYTES) break;
      wanted.push(m);
    }
    if (!wanted.length) return null;
    const of = new Map();
    for (const m of wanted) {
      const list = [];
      for (const { path, kind } of m.files) list.push({ path: `${numbers.get(m.id)}/${path}`, kind, ...(kind === 'pdf' ? { text: await pdfText(join(this.folder(id, m.id), path), this.settings) } : {}) });
      of.set(m.id, list);
    }
    const dir = join(this.turnsRoot, randomBytes(6).toString('hex'));
    // A copy that cannot be removed now goes when Hub starts again; it must not cost the answer.
    const close = () => rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(error => console.warn(`Desk: ${dir} was not removed (${error.message}).`));
    try {
      mkdirSync(dir, { recursive: true });
      for (const m of wanted) cpSync(this.folder(id, m.id), join(dir, String(numbers.get(m.id))), { recursive: true });
    } catch (error) {
      await close();
      throw error;
    }
    return { dir, of, images: (of.get(messages.at(-1).id) ?? []).filter(f => f.kind === 'image').slice(0, SHOWN).map(f => join(dir, f.path)), close };
  }
}

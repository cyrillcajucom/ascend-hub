import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { extractJsonBlock } from './parse.mjs';
import { roomError } from './paths.mjs';
import { changedBetween, commitsOf, commitsSince, fullCommit, movedFiles, treeAt } from './project.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';

// What a project can do, one JSON file per project in <dataDir>/projects. It keeps what each approved session claimed, with the files and the commit;
// what is working, in progress or gone is worked out from the code each time the page is opened, never remembered.

const KEY = /^[A-Za-z0-9._-]{1,60}-[0-9a-f]{6}$/;
const APPROVED = ['merge', 'accept', 'pr'];
const MAX_ITEMS = 40; // lines the summary is shown and may answer about
const oneLine = value => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 200) : '');
const list = value => (Array.isArray(value) ? value : []);

// The folder's name and six characters from its full path, so two folders with one name stay apart.
export function projectKey({ repo, projectDir }) {
  const dir = resolve(repo?.dir ?? projectDir);
  const path = process.platform === 'win32' ? dir.toLowerCase() : dir;
  return `${basename(dir).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60)}-${createHash('sha256').update(path).digest('hex').slice(0, 6)}`;
}

const fileOf = (dataDir, key) => join(dataDir, 'projects', `${key}.json`);
const save = (dataDir, record) => writeJsonAtomic(fileOf(dataDir, record.key), record);
const blank = dir => ({ key: projectKey({ projectDir: dir }), name: basename(resolve(dir)), dir: resolve(dir), branch: null, head: null, entries: [], sessions: [] });

// The record behind a key. A folder the room knows has an empty one until its first session.
function recordOf(dataDir, key, folders = []) {
  if (typeof key !== 'string' || !KEY.test(key)) throw roomError('PROJECT_UNKNOWN');
  const known = readJson(fileOf(dataDir, key));
  if (known) return known;
  const dir = folders.find(f => projectKey({ projectDir: f }) === key);
  if (!dir) throw roomError('PROJECT_UNKNOWN');
  return blank(dir);
}

// The claims of the AI that wrote the summary, or null when it gave none. A claim stays only with a file that this build changed and, unless the thing was
// removed, that is still there. was and fixed are numbers of the lists it was given; dropped: the claims that named no such file.
export function cleanPage(value, { changed, exists, items, problems }) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const dropped = [];
  const filesOf = claim => list(claim?.files).filter(f => typeof f === 'string').map(f => f.trim().replaceAll('\\', '/').replace(/^\.\//, ''));
  const read = (claims, holds) => list(claims).flatMap(claim => {
    const text = oneLine(claim?.text);
    if (!text) return [];
    const files = filesOf(claim).filter(f => changed.includes(f) && holds(f)).slice(0, 8);
    if (!files.length) { dropped.push(text); return []; }
    const was = items[Number(claim.was) - 1]?.id;
    return [{ text, files, ...(was ? { was } : {}) }];
  }).slice(0, 30);
  return {
    added: read(value.added, exists).map(({ text, files }) => ({ text, files })), changed: read(value.changed, exists), removed: read(value.removed, () => true),
    problems: list(value.problems).map(p => ({ text: oneLine(p?.text), files: filesOf(p).filter(exists).slice(0, 8) })).filter(p => p.text).slice(0, 10),
    fixed: [...new Set(list(value.fixed).map(n => problems[Number(n) - 1]?.id).filter(Boolean))], dropped,
  };
}

// A session's folders and the branch its work is on. The main one has no id; claims about another name its files as "<id>/<path>".
const placesOf = ({ repo, projectDir, extraRepos = [] }) => [
  { id: '', dir: repo?.dir ?? projectDir, branch: repo?.branch, onto: repo?.baseBranch, base: repo?.base, url: repo?.prUrl },
  ...extraRepos.map(e => ({ id: e.id, dir: e.dir, branch: e.branch, onto: e.baseBranch, base: e.base, url: e.prUrl })),
];

// The claims about one folder, their files named from there. A claim about two folders goes to both; one without files belongs to the main one.
function pageFor(page, id, others) {
  const own = files => (id ? files.filter(f => f.startsWith(`${id}/`)).map(f => f.slice(id.length + 1)) : files.filter(f => !others.some(o => f.startsWith(`${o}/`))));
  return name => list(page?.[name]).flatMap(claim => {
    const files = own(claim.files);
    return files.length || (!id && !claim.files.length) ? [{ ...claim, files }] : [];
  });
}

// decision: how the session ended (merge, accept, pr, reject or stop). Only a result the owner approved adds more than its line.
export function addSession(dataDir, state, { decision, page, now = Date.now() }) {
  const at = new Date(now).toISOString();
  const places = placesOf(state);
  const others = places.slice(1).map(p => p.id);
  for (const { id, dir, branch, onto, base, url } of places) {
    const key = projectKey({ projectDir: dir });
    const record = readJson(fileOf(dataDir, key)) ?? blank(dir);
    if (record.sessions.some(s => s.id === state.id)) continue; // the gate can be answered twice when a later repo refused
    record.branch = onto ?? record.branch;
    const kept = branch && decision !== 'merge' && decision !== 'reject';
    record.sessions.push({ id: state.id, title: oneLine(String(state.task ?? '').split('\n')[0]), decision, at, ...(kept ? { branch } : {}), ...(url ? { url } : {}) });
    if (APPROVED.includes(decision)) {
      const commit = fullCommit(dir, branch ?? 'HEAD');
      record.head = kept ? record.head ?? fullCommit(dir, base) : commit;
      const claims = pageFor(page, id, others);
      const mark = { commit, at, session: state.id, ...(kept ? { branch } : {}), ...(url ? { url } : {}) };
      const add = entry => record.entries.push({ id: `${state.id}-${record.entries.length + 1}`, ...entry, ...mark });
      for (const [kind, name] of [['added', 'added'], ['changed', 'changed'], ['removed', 'removed'], ['problem', 'problems']]) for (const claim of claims(name)) add({ kind, ...claim });
      for (const was of list(page?.fixed)) if (record.entries.some(e => e.id === was)) add({ kind: 'fixed', text: '', files: [], was });
    }
    save(dataDir, record);
  }
}

// What the page shows now. working: in the code, with its files (missing: those that are gone); gone: its files are not there any more; progress: not in the
// code yet, or Git cannot tell (lost: its branch is gone); unchecked: everything, when the folder itself cannot be read; behind: commits nobody described.
export function pageView(dataDir, key, folders = []) {
  const record = recordOf(dataDir, key, folders);
  const entries = record.entries.filter(e => !e.hidden);
  const view = { key, name: record.name, at: record.sessions.at(-1)?.at ?? record.described ?? null, working: [], added: [], removed: [], progress: [], problems: [], recent: record.sessions.slice(-10).reverse(), gone: [], unchecked: [], behind: 0, empty: isBare(record) };
  const shown = ({ id, kind, text, files, at, from, branch, url }) => ({ id, kind, text, files, at, ...(from ? { from } : {}), ...(branch ? { branch } : {}), ...(url ? { url } : {}) });
  let code;
  try {
    const at = tipOf(record);
    code = { at, commits: new Set(commitsOf(record.dir, at)), files: new Set(treeAt(record.dir, at).keys()) };
  } catch { return { ...view, unchecked: entries.filter(e => e.kind !== 'fixed').map(shown).reverse() }; }
  const here = e => e.merged || code.commits.has(e.commit);
  // A line the owner removed still stands for the one it replaced; else the older one would come back.
  const replaced = new Set(record.entries.filter(e => e.was && here(e)).map(e => e.was));
  const moves = new Map();
  const follow = e => {
    if (e.files.every(f => code.files.has(f))) return e.files;
    if (!moves.has(e.commit)) moves.set(e.commit, movedFiles(record.dir, e.commit, code.at));
    return e.files.map(f => (code.files.has(f) ? f : moves.get(e.commit).get(f) ?? f));
  };
  for (const e of entries.toReversed()) {
    if (e.kind === 'fixed') continue;
    if (e.kind === 'problem') { if (!e.fixed && !replaced.has(e.id)) view.problems.push(shown(e)); continue; }
    if (!here(e)) { view.progress.push({ ...shown(e), ...(e.branch && branchThere(record.dir, e.branch) ? {} : { lost: true }) }); continue; }
    if (e.kind === 'removed') { view.removed.push(shown(e)); continue; }
    if (replaced.has(e.id)) continue;
    const files = follow(e);
    const missing = files.filter(f => !code.files.has(f));
    if (missing.length === files.length) view.gone.push(shown(e));
    else view.working.push({ ...shown(e), files: files.filter(f => !missing.includes(f)), ...(missing.length ? { missing } : {}) });
  }
  view.added = view.working.filter(e => e.kind === 'added' && e.from !== 'look').slice(0, 10);
  view.working.reverse(); // the first thing a project could do comes first
  view.removed = view.removed.slice(0, 10);
  const told = [record.head, ...entries.slice(-50).map(e => e.commit)].filter(Boolean);
  view.behind = told.length ? commitsSince(record.dir, code.at, [...new Set(told)]) : 0;
  return view;
}

// Nothing on it, or the owner removed it all.
function isBare({ entries }) {
  const replaced = new Set(entries.map(e => e.was));
  return entries.every(e => e.hidden || e.kind === 'fixed' || replaced.has(e.id));
}

// The project's own branch, or what is checked out when that has another name now.
const tipOf = ({ dir, branch }) => (branch && branchThere(dir, branch) ? fullCommit(dir, `refs/heads/${branch}`) : fullCommit(dir, 'HEAD'));
const branchThere = (dir, branch) => { try { return Boolean(fullCommit(dir, `refs/heads/${branch}`)); } catch { return false; } };

// The lines and problems that a summary is shown with their numbers, for every folder of the session: { id, text } as they are named to the AI.
export function pageLines(dataDir, state) {
  const all = placesOf(state).flatMap(({ dir }) => {
    try { return [pageView(dataDir, projectKey({ projectDir: dir }))]; } catch { return []; }
  });
  return { items: all.flatMap(v => v.working).slice(0, MAX_ITEMS), problems: all.flatMap(v => v.problems).slice(0, 20) };
}

// What the owner does with a line: it goes, a problem is over, or (for a branch that Git lost) it is in the code after all.
export function editItem(dataDir, key, { do: what, id } = {}) {
  const record = recordOf(dataDir, key);
  const entry = record.entries.find(e => e.id === id && !e.hidden);
  if (!entry) throw roomError('ITEM_UNKNOWN');
  if (what === 'remove') entry.hidden = true;
  else if (what === 'fixed' && entry.kind === 'problem') entry.fixed = true;
  else if (what === 'merged' && entry.branch) {
    // The whole branch is in, so everything said about it counts, and what was committed up to now is described.
    for (const e of record.entries) if (e.commit === entry.commit) e.merged = true;
    try { record.head = tipOf(record); } catch { /* the folder is away */ }
  } else throw roomError('EDIT_INVALID', String(what));
  save(dataDir, record);
}

// Every project with a page, the newest first, then the folders the room may work in that have none yet.
export function listProjects(dataDir, folders = []) {
  const root = join(dataDir, 'projects');
  const known = existsSync(root) ? readdirSync(root).filter(f => KEY.test(f.replace(/\.json$/, ''))).map(f => readJson(join(root, f))).filter(Boolean) : [];
  const pages = known.map(r => ({ key: r.key, name: r.name, at: r.sessions.at(-1)?.at ?? r.described ?? null, empty: isBare(r) })).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const rest = folders.filter(f => existsSync(join(f, '.git'))).map(blank).filter(r => !known.some(k => k.key === r.key));
  return [...pages, ...rest.map(r => ({ key: r.key, name: r.name, at: null, empty: true }))];
}

// The first page of a project that already existed: one reading turn, when the owner asks for it. ask(prompt, folder) gives the AI's words, or null.
export async function describeProject(dataDir, key, { folders = [], ask, now = Date.now() }) {
  const record = recordOf(dataDir, key, folders);
  if (!isBare(record)) throw roomError('PAGE_NOT_EMPTY', 'This project already has a page.');
  const commit = tipOf(record);
  const files = [...treeAt(record.dir, commit).keys()];
  const said = extractJsonBlock(await ask(describePrompt(record.name), record.dir) ?? '');
  const page = said.ok ? cleanPage({ added: said.value?.items, problems: said.value?.problems }, { changed: files, exists: f => files.includes(f), items: [], problems: [] }) : null;
  if (!page?.added.length) throw roomError('DESCRIBE_FAILED', 'The answer named nothing with files that exist. Try again.');
  // Read again: a session may have ended while the AI was reading.
  const fresh = recordOf(dataDir, key, folders);
  const at = new Date(now).toISOString();
  const add = (kind, claims) => claims.forEach(c => fresh.entries.push({ id: `look-${now}-${fresh.entries.length + 1}`, kind, ...c, from: 'look', commit, at }));
  add('added', page.added);
  add('problem', page.problems);
  fresh.head ??= commit;
  fresh.described = at;
  save(dataDir, fresh);
}

const describePrompt = name => [
  `Describe what the project "${name}" in the current folder can do now, for a page its owner shows to other people. Read the README and the code; do not edit files.`,
  'Write 5 to 20 lines in simple words, each about something a person can see or do, not which functions exist. Each line names one to four files that do it, as paths from this folder.',
  'Write only what you found in the code, not what the docs promise. Add problems you are sure of, at most five.',
  'Reply with one fenced json block: {"items": [{"text": "You can ...", "files": ["src/a.js"]}], "problems": [{"text": "...", "files": []}]}',
].join('\n');

// What a finished build puts on the page. changed: { path, status } of every file it changed; filesOf(task): the files of one task; lines: what pageLines gave.
// Without a readable page the plan's own words stand in, marked as such. A skipped task is a known problem, whoever forgot to say so.
export function pageOf(value, { tasks, changed, lines, paths, filesOf }) {
  const claims = cleanPage(value, { changed: changed.map(f => f.path), exists: f => paths.has(f), ...lines });
  const nothing = !claims || (claims.dropped.length && !claims.added.length && !claims.changed.length && !claims.removed.length);
  const planned = () => tasks.filter(t => t.status === 'done' && t.commit).map(t => ({ text: oneLine(t.title), files: filesOf(t).filter(f => paths.has(f)).slice(0, 8), from: 'plan' })).filter(c => c.files.length);
  const page = claims ?? { added: [], changed: [], removed: [], problems: [], fixed: [], dropped: [] };
  return {
    ...page, added: nothing ? planned() : page.added,
    problems: [...page.problems, ...tasks.filter(t => t.status === 'skipped').map(t => ({ text: `Not built: ${oneLine(t.title)}.`, files: [] }))],
  };
}

export const filesOfCommit = (dir, commit) => changedBetween(dir, `${commit}^`, commit);

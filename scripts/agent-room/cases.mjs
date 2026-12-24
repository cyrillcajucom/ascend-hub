// The card "What went wrong" as files: what the checks said, the code behind it, and a copy of the work to try again later.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { covers } from './parts.mjs';
import { roomError } from './paths.mjs';
import { archiveAt, blobAt, changedBetween, patchOf, treeAt } from './project.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { cardOf, proof, relativeOutput, suspects } from './trouble.mjs';

const MAX_START = 50 * 1024 * 1024;
const MAX_READ = 400_000; // a longer file is data, and too much for one short question
const MAX_WHY = 500;
// The change of a result that was rejected; its branch is gone by then.
export const REJECTED = 'rejected.diff';

// Where the commits of a task are: its repo's worktree, or the repo itself once the worktree is gone.
function repoDir(state, taskId) {
  const id = state.plan?.tasks.find(t => t.id === taskId)?.repo;
  const extra = state.extraRepos?.find(e => e.id === id);
  return [...(extra ? [extra.worktree, extra.dir] : [state.projectDir, state.repo?.dir])].find(dir => dir && existsSync(join(dir, '.git'))) ?? null;
}

const runOf = (state, trouble) => state.checkRuns?.find(r => r.n === trouble.run) ?? null;

function outputOf(dir, state, trouble) {
  const run = runOf(state, trouble);
  const log = run && join(dir, 'checks', `${run.n}.log`);
  return relativeOutput(log && existsSync(log) ? readFileSync(log, 'utf8') : trouble.why, [run?.dir, state.projectDir]);
}

// The part that owns a file, the closest owner first; without owners the last part whose work changed it.
function writers(state, trouble, repo) {
  const tasks = suspects(state.plan?.tasks ?? [], trouble.task);
  const changed = new Map();
  for (const t of tasks) {
    const commit = t.id === trouble.task ? trouble.commit : t.commit;
    if (!t.owns && t.before && commit && (t.repo ?? null) === (tasks.at(-1).repo ?? null)) for (const file of changedBetween(repo, t.before, commit)) changed.set(file, t.id);
  }
  return path => {
    const owners = tasks.flatMap(t => (t.owns ?? []).filter(o => covers(o, path)).map(o => ({ id: t.id, size: o === '.' ? 0 : o.length })));
    return owners.sort((a, b) => b.size - a.size)[0]?.id ?? changed.get(path) ?? null;
  };
}

// { lines, files } behind a problem, read from the commit that was refused.
export function evidence({ dir, state, trouble }) {
  const output = outputOf(dir, state, trouble);
  const repo = repoDir(state, trouble.task);
  const tree = repo && trouble.commit ? treeAt(repo, trouble.commit) : new Map();
  const read = path => {
    if (!(tree.get(path) <= MAX_READ)) return null;
    const bytes = blobAt(repo, trouble.commit, path);
    return bytes.includes(0) ? null : bytes.toString('utf8');
  };
  const { lines, files } = proof({ output, read, writerOf: tree.size ? writers(state, trouble, repo) : () => null });
  return { lines: runOf(state, trouble) ? lines : [], files };
}

const caseId = (state, trouble) => `${state.id}-${trouble.n}`;
const isKept = (dataDir, id) => existsSync(join(dataDir, 'cases', id, 'case.json'));

// A session as the page may see it: the one problem that matters instead of all of them, since the page asks every second.
// guessing: { n, agent } while a small model thinks about problem n.
export function shown(full, dataDir, guessing = null) {
  const state = { ...full };
  for (const key of ['troubles', 'troubleCount', 'evidence', 'seen']) delete state[key];
  const found = full.evidence;
  const card = cardOf(full);
  if (!card) return { ...state, wentWrong: null };
  const { n, at, kind, task, agent, why, commit } = card.trouble;
  const own = found?.n === n ? found : null;
  const id = caseId(full, card.trouble);
  return { ...state, wentWrong: {
    title: card.title, trouble: { n, at, kind, task, agent, why }, proof: { lines: own?.lines ?? [], files: own?.files ?? [] }, guess: own?.guess ?? null,
    thinking: guessing?.n === n ? guessing.agent : null, keepable: Boolean(commit), kept: isKept(dataDir, id) ? id : null,
  } };
}

// What the owner says was wrong with a session they rejected or stopped.
export function cleanWhy(stage, text) {
  if (stage !== 'rejected' && stage !== 'stopped') throw roomError('WHY_NOT_NOW', 'You can say what was wrong once a session is rejected or stopped.');
  const clean = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!clean || clean.length > MAX_WHY) throw roomError('WHY_INVALID', `Say what was wrong in up to ${MAX_WHY} characters.`);
  return clean;
}

// Keeps a problem as a test case: the files where the work began, the change that was refused, the check and its output.
// A case that is already kept only gets the newest reason and guess.
export function keepCase({ dataDir, dir, state, maxBytes = MAX_START }) {
  const trouble = cardOf(state)?.trouble;
  if (!trouble?.commit) throw roomError('NOTHING_WENT_WRONG', 'There is no refused work to keep here.');
  const id = caseId(state, trouble);
  const place = join(dataDir, 'cases', id);
  const file = join(place, 'case.json');
  const part = state.plan?.tasks.find(t => t.id === trouble.task);
  const kept = readJson(file);
  let start = kept?.start;
  if (!start) {
    const repo = repoDir(state, trouble.task);
    const saved = join(dir, REJECTED);
    let zip = null;
    let diff;
    try {
      const size = [...treeAt(repo, trouble.base).values()].reduce((sum, n) => sum + (n || 0), 0);
      if (size <= maxBytes) zip = archiveAt(repo, trouble.base);
      diff = trouble.kind === 'owner' && existsSync(saved) ? readFileSync(saved) : patchOf(repo, trouble.base, trouble.commit);
    } catch {
      throw roomError('CASE_GONE', 'This work is no longer on this PC, so it cannot be kept.');
    }
    start = { ...(zip ? { file: 'start.zip' } : { folder: repo }), commit: trouble.base };
    mkdirSync(place, { recursive: true });
    if (zip) writeFileSync(join(place, 'start.zip'), zip);
    writeFileSync(join(place, 'failed.diff'), diff);
    writeFileSync(join(place, 'output.txt'), outputOf(dir, state, trouble), 'utf8');
  }
  const { kind, why, agent } = trouble;
  // case.json comes last: a case without it was never finished.
  writeJsonAtomic(file, {
    id, at: kept?.at ?? new Date().toISOString(), session: state.id, project: state.project, task: state.task,
    part: part ? { id: part.id, title: part.title, description: part.description, ...(part.owns ? { owns: part.owns } : {}) } : null,
    trouble: { kind, why, ...(agent ? { agent } : {}) }, check: runOf(state, trouble)?.command ?? state.check ?? null,
    passes: 'The check ends without an error after the start files got a new change instead of failed.diff.',
    guess: (state.evidence?.n === trouble.n && state.evidence.guess) || null, why: state.why ?? null, models: state.models ?? {}, start,
  });
  const note = start.file ? `Kept as cases/${id}.` : `Kept as cases/${id}. The project is too big to copy, so the case names ${basename(start.folder)} and its commit instead.`;
  return { id, dir: place, note };
}

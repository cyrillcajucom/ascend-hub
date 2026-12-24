// What went wrong in a session, noted where it happens: every refused try, failed turn and refused result, in order.
import { posix } from 'node:path';

const MAX_TROUBLES = 60;
const MAX_WHY = 1500;
const MAX_FILES = 8;
const MAX_FILE_CHARS = 12_000;
const LONG_FILE = 4000; // of a longer one only the part around the failing line is shown

// The kinds that end when the same work gets a good turn.
export const TURN_KINDS = ['turn', 'timeout', 'guard', 'limit', 'room'];

// kind: turn, timeout, guard, limit, room (Hub itself), strays, empty, checks, look, conflict, review, baseline, skipped, owner.
// more: run (the number of the check run), files, commit and base (the work that was refused and where it began).
export function addTrouble(state, { kind, task, agent, why, ...more }) {
  const troubles = state.troubles ?? [];
  const last = troubles.at(-1);
  if (kind === 'limit' && last?.kind === 'limit' && last.agent === agent && !last.over) return last; // one long wait
  const given = Object.entries({ task, agent, ...more }).filter(([, value]) => value !== undefined && value !== null);
  const trouble = { n: (last?.n ?? 0) + 1, at: new Date().toISOString(), kind, ...Object.fromEntries(given), why: String(why).trim().slice(0, MAX_WHY) };
  state.troubles = [...troubles, trouble].slice(-MAX_TROUBLES);
  return trouble;
}

// The problems of a task (null: of none) are over: all of them, or only these kinds.
export function settleTroubles(state, taskId, kinds = null) {
  for (const t of state.troubles ?? []) if ((t.task ?? null) === taskId && (!kinds || kinds.includes(t.kind))) t.over = true;
}

// The work of these tasks is done again from the start. null: every task.
export function dropTroubles(state, taskIds) {
  if (state.troubles) state.troubles = taskIds ? state.troubles.filter(t => !taskIds.includes(t.task)) : [];
}

// The step that broke: the first problem that nothing solved. Waiting for an AI's limit counts only when nothing else went wrong.
export function firstTrouble(state) {
  const open = (state.troubles ?? []).filter(t => !t.over && state.plan?.tasks.find(task => task.id === t.task)?.status !== 'done');
  return open.find(t => t.kind !== 'limit') ?? open[0] ?? null;
}

const COLOURS = /\x1b\[[0-9;]*[A-Za-z]/g;
const FAILS = /error|fail|not ok|✖|✗|×|expected|assert|exception|traceback|timed out|cannot|undefined|not found/i;
const NONE = /\b(?:0|no) (?:errors?|failures?|failed)\b|\bfail(?:ed|ures?)?:? 0\b/i;

// The lines that look like a failure with two around each, else the end of the output.
export function failingLines(output, max = 30) {
  const lines = String(output).replace(COLOURS, '').split(/\r?\n/).filter(l => l.trim());
  const hits = new Set(lines.flatMap((line, i) => (FAILS.test(line) && !NONE.test(line) ? [i - 2, i - 1, i, i + 1, i + 2] : [])));
  return hits.size ? lines.filter((_, i) => hits.has(i)).slice(0, max) : lines.slice(-max);
}

const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Addresses inside the project become plain relative paths, so the folders of this PC stay out of it.
export function relativeOutput(output, roots) {
  let text = String(output).replace(COLOURS, '');
  for (const root of roots.filter(Boolean)) {
    const parts = root.split(/[\\/]+/).filter(Boolean).map(p => `(?:${escaped(p)}|${escaped(encodeURI(p))})`);
    text = text.replace(new RegExp(`(?:file:/{2,3})?${/^[\\/]/.test(root) ? '[\\\\/]' : ''}${parts.join('[\\\\/]+')}(?:[\\\\/]+|(?![\\w.-]))`, 'gi'), '');
  }
  return text;
}

const NAMED = /(?<![\w@./\\:~-])((?:\.[\\/])?[\w@+-][\w@.+\\/-]*\.[A-Za-z][A-Za-z0-9]{0,4})(?:", line (\d+)|[:(](\d+))?/g;
const ENDINGS = ['', '.js', '.ts', '.mjs', '.tsx', '.jsx', '.cjs', '.py', '/index.js', '/index.ts', '/index.tsx'];

function importsOf(path, text) {
  const here = posix.dirname(path);
  const inside = p => (p.startsWith('..') ? [] : [p]);
  const script = [...text.matchAll(/(?:from|import|require\()\s*['"](\.{1,2}\/[^'"]+)['"]/g)].flatMap(m => inside(posix.join(here, m[1])));
  const python = path.endsWith('.py') ? [...text.matchAll(/^\s*(?:from|import)\s+(\.*)([\w.]*)/gm)].flatMap(([, dots, name]) => {
    const module = name.replaceAll('.', '/');
    return dots ? inside(posix.join(here, '../'.repeat(dots.length - 1), module || '__init__')) : module ? [module] : [];
  }) : [];
  return [...script, ...python];
}

// The failing lines and the files behind them: those the output names, then what they import. Small enough for one short question.
// roots: the folders the checks ran in. read(path) -> text or null; writerOf(path) -> the task that wrote it, or null.
export function proof({ output, roots = [], read, writerOf }) {
  const text = relativeOutput(output, roots);
  const files = [];
  let left = MAX_FILE_CHARS;
  const add = (name, line) => {
    if (files.length === MAX_FILES || left <= 0) return;
    for (const ending of ENDINGS) {
      const path = posix.normalize(name + ending);
      if (path.startsWith('..')) return;
      if (files.some(f => f.path === path)) return;
      const whole = read(path);
      if (whole === null || whole === undefined) continue;
      files.push({ path, task: writerOf(path), ...cut(whole, line, Math.min(left, whole.length > LONG_FILE ? LONG_FILE : left)), whole });
      left -= files.at(-1).text.length;
      return;
    }
  };
  for (const [, name, inPython, line] of text.matchAll(NAMED)) add(name.replaceAll('\\', '/'), Number(inPython ?? line ?? 1));
  for (const file of [...files]) for (const path of importsOf(file.path, file.whole)) add(path, 1);
  return { lines: failingLines(text), files: files.map(({ whole: _, ...file }) => file) };
}

// As many whole lines as fit, around the one that failed. from: the number of the first one.
function cut(text, line, max) {
  if (text.length <= max) return { text, from: 1 };
  const lines = text.split('\n');
  let from = Math.min(Math.max(line, 1), lines.length) - 1;
  let to = from + 1;
  let size = lines[from].length + 1;
  for (let grew = true; grew;) {
    grew = false;
    if (from > 0 && size + lines[from - 1].length < max) { size += lines[--from].length + 1; grew = true; }
    if (to < lines.length && size + lines[to].length < max) { size += lines[to++].length + 1; grew = true; }
  }
  return { text: lines.slice(from, to).join('\n').slice(0, max), from: from + 1 };
}

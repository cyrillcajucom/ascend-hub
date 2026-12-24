import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { changedBetween, textsAt, treeAt } from './project.mjs';

// Which docs did a build make wrong? Found by rules, so it costs no AI turn: words that the docs name and that vanished from the code, and
// commands whose script or file is gone. A wrong explanation is not found here; for those the lead AI says what it noticed.

const DOC = /\.(?:md|mdx|rst)$/i;
// Files that steer the AIs: an AI never rewrites those on its own.
const INSTRUCTION = /(?:^|\/)(?:(?:AGENTS|CLAUDE|GEMINI|SKILL|copilot-instructions)\.md$|\.(?:claude|codex|gemini|agents|cursor)\/)|\.instructions\.md$/i;
// The room's own files, and what was true on its day: lists of changes, and files with a date in their name.
const RECORDS = /^(?:PLAN|SUMMARY)\.md$|(?:^|\/)(?:CHANGELOG|CHANGES|HISTORY)\.\w+$|(?:^|\/)\d{4}-\d\d-\d\d[^/]*$/i;
const NO_CODE = /(?:^|\/)(?:node_modules|dist|\.next)\/|lock(?:\.json|\.yaml|b)?$|\.(?:png|jpe?g|gif|ico|woff2?|onnx|glb|mp[34]|wav|ogg|pdf|zip|svg|webp)$/i;
const MAX_FILES = 8;

const isDoc = path => DOC.test(path) && !RECORDS.test(path) && !NO_CODE.test(path);
const isInstruction = path => INSTRUCTION.test(path);
const isCode = path => !DOC.test(path) && !NO_CODE.test(path);

// The parts of a doc that quote code, each with its line: `spans`, and every line of a code block.
function quoted(text) {
  const found = [];
  let block = false;
  text.split(/\r?\n/).forEach((line, i) => {
    if (/^\s*(?:```|~~~)/.test(line)) block = !block;
    else if (block) found.push({ line: i + 1, code: line });
    else for (const [, code] of line.matchAll(/`([^`\n]{3,120})`/g)) found.push({ line: i + 1, code });
  });
  return found;
}

// Names, not plain words: at least four letters with a capital, digit, dot, slash, dash or underscore among them.
const wordsIn = code => code.split(/[\s,;()=:"'<>|[\]{}]+/).map(w => w.replace(/^[./\\-]+|[.,/\\]+$/g, ''))
  .filter(w => w.length > 3 && /^[A-Za-z][\w./@\\-]*$/.test(w) && /[A-Z\d_./-]/.test(w));

const RUN = /^(npm|pnpm|yarn|bun) run ([A-Za-z\d][\w:.-]*)(?=\s|$)/;
const SHORT = /^(npm|pnpm|yarn) (test|start)(?=\s|$)/;
const FILE = /^(?:node|tsx|python3?|py|bash|sh) ([\w@.][\w@./\\-]*\.(?:[cm]?[jt]sx?|py|sh))(?=\s|$)/;

// { line, command } for each command that names a script or a file the project does not have. Anything it cannot judge is left alone.
function missing(text, { paths, scripts }) {
  const wrong = [];
  for (const { line, code } of quoted(text)) {
    for (const part of code.split(/&&|\|\||[;|]/).map(p => p.replace(/^\s*\$?\s+/, '').trim())) {
      const [run] = RUN.exec(part) ?? SHORT.exec(part) ?? [];
      const script = run?.split(' ').at(-1);
      const file = FILE.exec(part);
      if (run && !scripts.has(script) && !(run === 'npm start' && paths.has('server.js'))) wrong.push({ line, command: run });
      if (file && !hasFile(paths, file[1])) wrong.push({ line, command: file[0], file: file[1] });
    }
  }
  return wrong;
}

// The command may be meant for a subfolder, so the end of a path is enough.
function hasFile(paths, name) {
  const path = name.replaceAll('\\', '/').replace(/^\.\//, '');
  return path.startsWith('../') || paths.has(path) || [...paths].some(p => p.endsWith(`/${path}`));
}

// The scripts and files of a commit, to check commands against.
function projectAt(dir, commit) {
  const paths = new Set(treeAt(dir, commit).keys());
  const scripts = new Set();
  for (const text of textsAt(dir, commit, [...paths].filter(p => basename(p) === 'package.json' && !NO_CODE.test(p))).values()) {
    try { Object.keys(JSON.parse(text).scripts ?? {}).forEach(s => scripts.add(s)); } catch { /* not readable: no scripts */ }
  }
  return { paths, scripts };
}

// Files a build makes are not in Git, but the project names them in .gitignore.
const ignored = (dir, file) => spawnSync('git', ['check-ignore', '-q', '--', file], { cwd: dir, windowsHide: true }).status === 0;
const real = (dir, wrong) => wrong.filter(w => !w.file || !ignored(dir, w.file));

// The commands in one doc, as it is on disk now, that cannot work: { line, command }.
export function wrongCommands(dir, file) {
  const text = readDoc(dir, file)?.toString('utf8') ?? '';
  return real(dir, missing(text, projectAt(dir, 'HEAD'))).map(({ line, command }) => ({ line, command }));
}

// A doc's bytes, or null when it is no plain file: a link could show a file from outside the project.
export function readDoc(dir, file) {
  try { return lstatSync(join(dir, file)).isFile() ? readFileSync(join(dir, file)) : null; } catch { return null; }
}

// What the docs at `to` name although it is gone: { file, line, word } for words that were in the code at base and are nowhere in it now, and
// for commands that cannot work. What the same doc already named wrongly at base is not this build's fault.
export function staleDocs(dir, base, to = 'HEAD') {
  const now = projectAt(dir, to);
  const docs = textsAt(dir, to, [...now.paths].filter(isDoc));
  if (!docs.size) return [];
  const changed = changedBetween(dir, base, to);
  const before = projectAt(dir, base);
  const textOf = (commit, paths) => [...paths, ...textsAt(dir, commit, paths.filter(isCode)).values()].join('\n');
  const was = textOf(base, changed.filter(p => before.paths.has(p))); // a word can only have vanished from a file that changed
  const is = textOf(to, changed.filter(p => now.paths.has(p)));
  const words = [...docs].flatMap(([file, text]) => quoted(text).flatMap(({ line, code }) => [...new Set(wordsIn(code))].map(word => ({ file, line, word }))))
    .filter(w => was.includes(w.word) && !is.includes(w.word));
  const all = words.length ? textOf(to, [...now.paths]) : '';
  const stale = words.filter(w => !all.includes(w.word));
  const earlier = textsAt(dir, base, [...docs.keys()].filter(p => before.paths.has(p)));
  for (const [file, text] of docs) {
    const early = new Set(missing(earlier.get(file) ?? '', before).map(w => w.command));
    for (const { line, command } of real(dir, missing(text, now))) {
      if (!early.has(command) && !stale.some(s => s.file === file && s.line === line && command.includes(s.word))) stale.push({ file, line, word: command });
    }
  }
  return stale.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

export const staleLine = ({ file, line, word }) => (word.includes(' ') ? commandLine(file, { line, command: word }) : `${file} line ${line} names ${word}, which is gone.`);
export const noticedLine = ({ file, wrong }) => `${file}: ${wrong}`;
export const commandLine = (file, { line, command }) => `${file} line ${line}: "${command}" does not exist.`;

// What there is to correct after a build, or null. files: the only docs a turn may change; report: lines about instruction files, for the owner.
// isNew: a project the room made, which needs a README as soon as something is built.
export function docsWork({ dir, base, noticed = [], isNew = false }) {
  const paths = [...treeAt(dir, 'HEAD').keys()];
  const seen = noticed.filter(n => isDoc(n.file) && paths.includes(n.file));
  const found = staleDocs(dir, base);
  const readme = isNew && !paths.some(p => /^readme(\.\w+)?$/i.test(p)) && paths.some(p => isCode(p) && p !== '.gitignore');
  const stale = found.filter(s => !isInstruction(s.file));
  const told = seen.filter(n => !isInstruction(n.file));
  const wrong = [...new Set([...stale, ...told].map(x => x.file))].filter(f => readDoc(dir, f));
  // shortcut: eight files at most in one turn; the rest is told to the owner, or fixed after the next build.
  const files = [...wrong.slice(0, MAX_FILES), ...(readme ? ['README.md'] : [])];
  const mine = x => files.includes(x.file);
  const report = [...found.filter(s => !mine(s)).map(staleLine), ...seen.filter(n => !mine(n)).map(noticedLine)];
  if (!files.length && !report.length) return null;
  return { files, stale: stale.filter(mine), noticed: told.filter(mine), readme, report };
}

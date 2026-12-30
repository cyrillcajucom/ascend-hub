import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { killTree } from './agents.mjs';
import { roomError } from './paths.mjs';

// Hooks, signing and fsmonitor off: agent-written config must not run code or block the room's own git calls.
const SAFE = ['-c', 'user.name=Ascend Agent Room', '-c', 'user.email=agent-room@localhost',
  '-c', `core.hooksPath=${join(tmpdir(), 'ascend-room-no-hooks')}`, '-c', 'commit.gpgsign=false', '-c', 'core.fsmonitor=false'];
// autocrlf off: rollback must restore exactly what agents wrote, whatever the user's global git config.
const IDENTITY = [...SAFE, '-c', 'core.autocrlf=false'];

function git(dir, args, input) {
  const result = spawnSync('git', [...IDENTITY, ...args], { cwd: dir, input, encoding: 'utf8', windowsHide: true, maxBuffer: 20 * 1024 * 1024, timeout: 60_000 });
  if (result.error) throw roomError(result.error.code === 'ETIMEDOUT' ? 'GIT_TIMEOUT' : 'GIT_UNAVAILABLE', result.error.message);
  if (result.status !== 0) throw roomError('GIT_FAILED', `git ${args[0]}: ${result.stderr.trim()}`);
  return result.stdout;
}

// Adds one pattern to the repository's local exclude file (shared by all its worktrees); never committed.
export function excludeFromGit(dir, pattern) {
  const file = resolve(dir, git(dir, ['rev-parse', '--git-path', 'info/exclude']).trim());
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (current.split(/\r?\n/).includes(pattern)) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}${pattern}\n`, 'utf8');
}

export function createProject(dir) {
  mkdirSync(dir); // non-recursive on purpose: an existing folder must fail
  initRepo(dir);
}

export function initRepo(dir, message = 'chore: start project') {
  git(dir, ['init', '-q', '-b', 'main']);
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n', 'utf8');
  commitAll(dir, message);
}

export function commitAll(dir, message) {
  git(dir, ['add', '-A']);
  if (git(dir, ['status', '--porcelain']).trim() === '') return null;
  git(dir, ['commit', '-q', '--no-verify', '-m', message]);
  return headCommit(dir);
}

// Commits only these files; whatever else lies around stays out.
export function commitOnly(dir, files, message) {
  git(dir, ['--literal-pathspecs', 'add', '--', ...files]);
  if (git(dir, ['diff', '--cached', '--name-only']).trim() === '') return null;
  git(dir, ['commit', '-q', '--no-verify', '-m', message]);
  return headCommit(dir);
}

export function headCommit(dir) {
  return git(dir, ['rev-parse', '--short', 'HEAD']).trim();
}

// Drops a rejected attempt's commit, so the next try starts from where the task began.
export function resetTo(dir, commit) {
  git(dir, ['reset', '-q', '--hard', commit]);
  git(dir, ['clean', '-fdq']);
}

// The same after a turn that may have left a program running. Windows keeps the folder such a program works in, so that is tried again for a moment
// and then left alone. The files Git knows are always as in the commit, or this throws.
export async function putBack(dir, commit) {
  for (let tries = 1; ; tries++) {
    try {
      return resetTo(dir, commit);
    } catch {
      if (tries === 5) return void git(dir, ['reset', '-q', '--hard', commit]);
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }
}

// Files and folders that are neither in Git nor ignored.
export function untracked(dir) {
  return git(dir, ['ls-files', '--others', '--exclude-standard', '--directory', '-z']).split('\0').filter(Boolean);
}

export function rollback(dir) {
  git(dir, ['reset', '-q', '--hard', 'HEAD']);
  git(dir, ['clean', '-fdq']);
}

// Every file that differs from base, committed or not. A moved file is listed at both places.
export function changedFiles(dir, base) {
  const read = args => git(dir, ['--no-optional-locks', ...args]).split('\0').filter(Boolean);
  return [...new Set([...read(['diff', '--name-only', '--no-renames', '-z', base, '--']), ...read(['ls-files', '--others', '--exclude-standard', '-z'])])];
}

export function sameTree(dir, a, b) {
  return git(dir, ['rev-parse', `${a}^{tree}`]) === git(dir, ['rev-parse', `${b}^{tree}`]);
}

// Moves a copy's own commits on top of newer code and returns its new base. Work that does not fit there is dropped, to be done again.
export function refreshCopy(dir, base, onto) {
  try {
    git(dir, ['rebase', '-q', '--onto', onto, base]);
  } catch {
    try { git(dir, ['rebase', '--abort']); } catch { /* it never began */ }
    resetTo(dir, onto);
  }
  return onto;
}

// The files that differ between base and HEAD, the first 40.
export function commitFiles(dir, base) {
  return git(dir, ['diff', '--name-only', '--no-renames', '-z', base, 'HEAD', '--']).split('\0').filter(Boolean).slice(0, 40);
}

// Puts these files back to how base has them; one that base does not have is removed. The names go in through stdin, so a long list fits.
export function restoreFiles(dir, base, files) {
  git(dir, ['add', '-A']);
  git(dir, ['--literal-pathspecs', 'restore', `--source=${base}`, '--staged', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], files.join('\0'));
}

// Takes a race winner's commits; the session worktree is clean and the attempt branched from its HEAD.
export function fastForward(dir, branch) {
  git(dir, ['merge', '--ff-only', '-q', branch]);
  return headCommit(dir);
}

// One merge-queue step: the task branch lands as a single commit; a conflict leaves the session worktree as it was.
// keepConflict leaves a conflicted merge in place (markers in the files) for an arbiter; otherwise it is rolled back.
export function squashMerge(dir, branch, message, { keepConflict = false } = {}) {
  try {
    git(dir, ['merge', '--squash', '-q', branch]);
  } catch (error) {
    const files = git(dir, ['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean);
    if (!files.length || !keepConflict) rollback(dir);
    if (!files.length) throw error;
    return { conflict: files };
  }
  return { commit: commitAll(dir, message) };
}

// The files that still hold a git conflict marker line; a deleted file counts as resolved.
export function conflictMarkers(dir, files) {
  return files.filter(file => existsSync(join(dir, file)) && /^(<{7}|={7}|>{7})(?: |$)/m.test(readFileSync(join(dir, file), 'utf8')));
}

export function lastCommitDiff(dir) {
  return git(dir, ['show', '--stat', '--patch', '--format=%s', 'HEAD']);
}

// One task's commit as stat plus patch; capped so a huge generated file cannot flood the page.
export function commitDiff(dir, commit, maxChars = 100_000) {
  const text = git(dir, ['show', '--stat', '--patch', '--no-color', '--format=%s', commit, '--']);
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n... diff cut at ${maxChars} characters` : text;
}

// Repo sessions work on their own branch in their own worktree; the owner's checkout is never edited.
export function createWorktree(repo, dir, branch) {
  const base = git(repo, ['rev-parse', '--short', 'HEAD']).trim();
  const baseBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  mkdirSync(dirname(dir), { recursive: true });
  git(repo, ['worktree', 'add', '-q', '-b', branch, dir, 'HEAD']);
  return { base, baseBranch };
}

// A fresh worktree has no installed packages; link the repo's own (root and one level down) so checks can run.
export function linkDependencies(repo, dir) {
  const subdirs = ['', ...readdirSync(repo, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map(e => e.name)];
  for (const sub of subdirs) {
    const target = join(repo, sub, 'node_modules');
    const link = join(dir, sub, 'node_modules');
    if (!existsSync(target) || existsSync(link)) continue;
    mkdirSync(join(dir, sub), { recursive: true });
    symlinkSync(target, link, 'junction');
  }
}

// Packages an agent installed in its copy move to the project folder with its work; git does not carry them. A link in either place
// is only a pointer to someone else's packages: it is never followed.
export function takeDependencies(from, to) {
  for (const sub of ['', ...readdirSync(from, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map(e => e.name)]) {
    const [source, target] = [from, to].map(dir => join(dir, sub, 'node_modules'));
    if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) continue;
    const old = lstatSync(target, { throwIfNoEntry: false });
    if (old?.isSymbolicLink()) unlinkSync(target);
    else if (old) rmSync(target, { recursive: true, force: true });
    mkdirSync(dirname(target), { recursive: true });
    try { renameSync(source, target); } catch { cpSync(source, target, { recursive: true }); }
  }
}

const CHECK_OUTPUT = 6000;
const CHECK_LOG = 2_000_000;

// Runs the owner's check command without blocking the room; stop and timeout kill the whole process tree.
export function runCheck(dir, command, { timeoutMs = 600_000, signal } = {}) {
  return new Promise(resolve => {
    const started = Date.now();
    let output = '';
    // The whole output for the Checks pane, up to CHECK_LOG; output keeps only the tail the agents are shown.
    let log = '';
    let ended = null;
    const child = spawn(command, { cwd: dir, shell: true, windowsHide: true, env: { ...process.env, CI: '1', FORCE_COLOR: '0' } });
    const keep = chunk => {
      output = (output + chunk).slice(-CHECK_OUTPUT * 2);
      if (log.length < CHECK_LOG) log += String(chunk).slice(0, CHECK_LOG - log.length);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const end = why => { if (!ended) { ended = why; killTree(child); } };
    const timer = setTimeout(() => end(`Check timed out after ${Math.round(timeoutMs / 1000)}s.`), timeoutMs);
    const onAbort = () => end('Check stopped.');
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.on('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const tail = output.slice(-CHECK_OUTPUT).trim();
      const full = `${log}${log.length >= CHECK_LOG ? `\n[output cut at ${CHECK_LOG.toLocaleString('en-US')} characters]` : ''}${ended ? `\n${ended}` : ''}`;
      resolve({ ok: !ended && code === 0, code: ended ? null : code, ms: Date.now() - started, output: ended ? `${tail}\n${ended}`.trim() : tail, log: full });
    });
    child.on('error', error => end(`Check could not start: ${error.message}`));
  });
}

// The total coverage percent from a coverage report's summary: c8/istanbul "All files | 84.21", Node's test runner
// "ℹ all files | 84.21" (or with "#" under the TAP reporter), or pytest-cov "TOTAL ... 84%". The last match wins; null when there is none.
export function coveragePercent(text) {
  const patterns = [/^[^\w\n|]*all files\s*\|\s*([\d.]+)/gim, /^TOTAL\s.*?(\d+(?:\.\d+)?)%\s*$/gm];
  const found = patterns.flatMap(p => [...String(text).matchAll(p)].map(m => ({ at: m.index, value: Number(m[1]) })));
  const last = found.sort((a, b) => a.at - b.at).at(-1);
  return last && Number.isFinite(last.value) && last.value <= 100 ? last.value : null;
}

export function rootCommit(dir) {
  return git(dir, ['rev-list', '--max-parents=0', 'HEAD']).trim().split('\n').at(-1);
}

// What a repo's checks should run, unless the owner types their own: configured first, then package.json or pytest.
export function suggestCheck(repo, checks = {}) {
  const configured = Object.entries(checks).find(([dir]) => dir.toLowerCase() === repo.toLowerCase())?.[1];
  if (configured) return configured;
  try {
    if (JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).scripts?.test) return 'npm test';
  } catch { /* no package.json */ }
  return existsSync(join(repo, 'pytest.ini')) ? 'python -m pytest -q' : '';
}

const NEW_FILES = 20;
const NEW_FILE_CHARS = 20_000;

// A new untracked file as an all-added patch; binary or very large files are named only.
function newFilePatch(dir, file) {
  const path = join(dir, file);
  let body = null;
  try {
    if (statSync(path).size <= 1_000_000) {
      const buf = readFileSync(path);
      if (!buf.includes(0)) body = buf.toString('utf8');
    }
  } catch { /* deleted while reading */ }
  if (body === null) return `new file ${file} (binary, large or unreadable)\n`;
  const lines = body.slice(0, NEW_FILE_CHARS).replace(/\n$/, '').split('\n');
  const cut = body.length > NEW_FILE_CHARS ? `\n... cut at ${NEW_FILE_CHARS} characters` : '';
  return `diff --git a/${file} b/${file}\nnew file\n--- /dev/null\n+++ b/${file}\n${lines.map(l => `+${l}`).join('\n')}${cut}\n`;
}

// What an agent has changed but not committed: the patch against HEAD plus new untracked files.
// --no-optional-locks keeps these reads from refreshing the index while the agent works in the same folder.
export function workingDiff(dir, maxChars = 150_000) {
  const read = args => git(dir, ['--no-optional-locks', ...args]);
  const tracked = read(['diff', '--stat', '--patch', '--no-color', 'HEAD', '--']);
  const changed = read(['diff', '--name-only', 'HEAD', '--']).split('\n').filter(Boolean);
  const untracked = read(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  const more = untracked.length > NEW_FILES ? `... and ${untracked.length - NEW_FILES} more new files\n` : '';
  const text = [tracked, ...untracked.slice(0, NEW_FILES).map(f => newFilePatch(dir, f)), more].filter(Boolean).join('\n');
  return { files: changed.length + untracked.length, text: text.length > maxChars ? `${text.slice(0, maxChars)}\n... diff cut at ${maxChars} characters` : text };
}

const MAX_FILES = 5000;
const MAX_VIEW_BYTES = 512 * 1024;

// The files git knows in a session folder: tracked ones plus new ones that are not ignored, so .env files, node_modules and
// other ignored output never show. Sorted, at most MAX_FILES.
export function projectFiles(dir) {
  const files = git(dir, ['--no-optional-locks', 'ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  const present = [...new Set(files)].filter(f => existsSync(join(dir, f))).sort();
  return { files: present.slice(0, MAX_FILES), more: Math.max(0, present.length - MAX_FILES) };
}

// git with raw bytes out, for file contents and archives.
function gitBytes(dir, args) {
  const result = spawnSync('git', [...IDENTITY, ...args], { cwd: dir, windowsHide: true, maxBuffer: 80 * 1024 * 1024, timeout: 120_000 });
  if (result.error || result.status !== 0) throw roomError('GIT_FAILED', `git ${args[0]}: ${String(result.stderr ?? result.error?.message ?? '').trim()}`);
  return result.stdout;
}

// The files of a commit and their sizes. Git keeps a commit for a while after its branch is gone, so a refused try can still be read.
export function treeAt(dir, commit) {
  return new Map(git(dir, ['--no-optional-locks', 'ls-tree', '-r', '-l', '-z', commit]).split('\0').filter(Boolean)
    .map(line => { const [meta, path] = line.split('\t'); return [path, Number(meta.trim().split(/\s+/)[3])]; }));
}

// The text of these files in a commit, read in one go: Map of path to text. shortcut: as latin1, which is enough to look for names in code.
export function textsAt(dir, commit, paths) {
  const texts = new Map();
  if (!paths.length) return texts;
  const result = spawnSync('git', ['--no-optional-locks', 'cat-file', '--batch', '-z'], { cwd: dir, input: paths.map(p => `${commit}:${p}\0`).join(''), windowsHide: true, maxBuffer: 512 * 1024 * 1024, timeout: 120_000 });
  if (result.error || result.status !== 0) throw roomError('GIT_FAILED', `git cat-file: ${String(result.stderr ?? result.error?.message ?? '').trim()}`);
  let at = 0;
  for (const path of paths) {
    const end = result.stdout.indexOf(10, at);
    const [, type, size] = result.stdout.toString('latin1', at, end).split(' ');
    at = end + 1;
    if (type !== 'blob') continue; // a submodule, or missing: no text follows
    texts.set(path, result.stdout.toString('latin1', at, at + Number(size)));
    at += Number(size) + 1;
  }
  return texts;
}

export const blobAt = (dir, commit, path) => gitBytes(dir, ['show', `${commit}:${path}`]);
export const archiveAt = (dir, commit) => gitBytes(dir, ['archive', '--format=zip', commit]);
// A diff that git apply takes, pictures included.
export const patchOf = (dir, base, commit) => gitBytes(dir, ['diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-color', base, commit, '--']);
export const fullCommit = (dir, ref) => git(dir, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).trim();
export const commitsOf = (dir, ref) => git(dir, ['rev-list', ref]).trim().split('\n');
// How many commits of ref are in none of the others; a commit that Git no longer has counts as nothing.
export const commitsSince = (dir, ref, others) => Number(git(dir, ['rev-list', '--count', '--ignore-missing', ref, '--not', ...others]).trim());
// Files that were moved between two commits: Map of old to new path. Empty when Git no longer has the first one.
export function movedFiles(dir, from, to) {
  try {
    const parts = git(dir, ['diff', '--name-status', '-M', '--diff-filter=R', '-z', from, to, '--']).split('\0');
    return new Map(Array.from({ length: Math.floor(parts.length / 3) }, (_, i) => [parts[i * 3 + 1], parts[i * 3 + 2]]));
  } catch { return new Map(); }
}
export const changedBetween = (dir, base, commit) => git(dir, ['diff', '--name-only', '--no-renames', '-z', base, commit, '--']).split('\0').filter(Boolean);

const STATUS = { A: 'added', M: 'changed', D: 'deleted', T: 'changed' };
const MAX_PRODUCED = 500;

// What a session's commits added, changed or deleted since base, with each file's size at HEAD (null when deleted).
export function producedFiles(dir, base) {
  const parts = git(dir, ['--no-optional-locks', 'diff', '--name-status', '--no-renames', '-z', `${base}..HEAD`, '--']).split('\0').filter(Boolean);
  const sizes = treeAt(dir, 'HEAD');
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = STATUS[parts[i][0]] ?? 'changed';
    files.push({ path: parts[i + 1], status, size: status === 'deleted' ? null : sizes.get(parts[i + 1]) ?? null });
  }
  return { files: files.slice(0, MAX_PRODUCED), more: Math.max(0, files.length - MAX_PRODUCED) };
}

// One produced file exactly as committed at HEAD; only a listed file that still exists there.
export function producedBlob(dir, base, path) {
  const file = producedFiles(dir, base).files.find(f => f.path === path && f.status !== 'deleted');
  if (!file) throw roomError('FILE_NOT_LISTED');
  return gitBytes(dir, ['show', `HEAD:${file.path}`]);
}

// Every produced file that exists at HEAD, as one zip built by git itself.
// shortcut: the paths go on the command line, so a very long list is refused; use a temporary index if that ever matters.
export function producedZip(dir, base) {
  const paths = producedFiles(dir, base).files.filter(f => f.status !== 'deleted').map(f => f.path);
  if (!paths.length) throw roomError('NOTHING_PRODUCED');
  if (paths.join(' ').length > 24_000) throw roomError('ZIP_TOO_MANY', 'Too many files for one zip; download them one by one.');
  return gitBytes(dir, ['archive', '--format=zip', 'HEAD', '--', ...paths]);
}

// The files committed at HEAD; what an @file reference in a repo session's task may name.
export function trackedFiles(dir) {
  return git(dir, ['--no-optional-locks', 'ls-tree', '-r', '--name-only', '-z', 'HEAD']).split('\0').filter(Boolean);
}

// One file for the read-only viewer. Only a path projectFiles lists, that is a regular file (never a link) whose real path is
// inside dir; binary or large files come back without their text.
export function projectFile(dir, file) {
  if (typeof file !== 'string' || !projectFiles(dir).files.includes(file)) throw roomError('FILE_NOT_LISTED');
  const path = join(dir, file);
  const info = lstatSync(path);
  const root = realpathSync(dir);
  if (!info.isFile() || !realpathSync(path).startsWith(`${root}${sep}`)) throw roomError('FILE_NOT_LISTED');
  if (info.size > MAX_VIEW_BYTES) return { path: file, size: info.size, tooLarge: true };
  const buf = readFileSync(path);
  return buf.includes(0) ? { path: file, size: info.size, binary: true } : { path: file, size: info.size, text: buf.toString('utf8') };
}

export function branchDiff(dir, base, maxChars = 150_000, head = 'HEAD') {
  const text = git(dir, ['diff', '--stat', '--patch', '--no-color', `${base}..${head}`, '--']);
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n... diff cut at ${maxChars} characters` : text;
}

export function deleteBranch(dir, branch) {
  git(dir, ['branch', '-D', branch]);
}

// Pushes the session branch to origin and opens a pull request with gh; the gate stays open if either step fails.
export function openPullRequest(repo, branch, baseBranch, { title, body, gh = { command: 'gh', prefixArgs: [] } }) {
  try {
    git(repo, ['remote', 'get-url', 'origin']);
  } catch {
    throw roomError('PR_FAILED', 'The repo has no origin remote to push to.');
  }
  try {
    git(repo, ['push', '-q', '-u', 'origin', branch]);
  } catch (error) {
    throw roomError('PR_FAILED', `Push failed: ${error.message}`);
  }
  const result = spawnSync(gh.command, [...gh.prefixArgs, 'pr', 'create', '--base', baseBranch, '--head', branch, '--title', title, '--body', body],
    { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  if (result.error || result.status !== 0) throw roomError('PR_FAILED', (result.stderr || result.error?.message || 'gh pr create failed').trim().slice(-300));
  return result.stdout.trim().split('\n').at(-1);
}

const GH_KINDS = { issue: 'issues', pr: 'pull' };

// "123", "#123" or a github.com issue / pull link of the matching kind; anything else is refused before gh runs.
export function githubRef(kind, ref) {
  const text = String(ref ?? '').trim();
  const number = /^#?(\d{1,7})$/.exec(text)?.[1];
  if (number) return number;
  const link = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/(\d{1,7})\/?$/.exec(text);
  if (link && link[1] === GH_KINDS[kind]) return link[0];
  throw roomError('GITHUB_REF_INVALID', `Give the ${kind === 'pr' ? 'pull request' : 'issue'} as a number or its github.com link.`);
}

function gh(repo, args, settings) {
  const { command, prefixArgs } = settings ?? { command: 'gh', prefixArgs: [] };
  const result = spawnSync(command, [...prefixArgs, ...args], { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 20 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw roomError('GITHUB_FAILED', (result.stderr || result.error?.message || `gh ${args[0]} ${args[1]} failed`).trim().slice(-300));
  return result.stdout;
}

// An issue or pull request of the repo's GitHub remote, read with gh; a pull request also brings its diff.
export function githubItem(repo, kind, ref, settings) {
  const target = githubRef(kind, ref);
  const fields = kind === 'pr' ? 'number,title,body,url,baseRefName,headRefName' : 'number,title,body,url,comments';
  const item = JSON.parse(gh(repo, [kind, 'view', target, '--json', fields], settings));
  const comments = (item.comments ?? []).slice(-5).map(c => `${c.author?.login ?? 'someone'}: ${String(c.body ?? '').trim()}`).join('\n\n');
  return {
    number: item.number, title: String(item.title ?? ''), url: item.url, body: String(item.body ?? '').trim(),
    ...(comments ? { comments } : {}),
    ...(kind === 'pr' ? { base: item.baseRefName, head: item.headRefName, diff: gh(repo, ['pr', 'diff', target], settings) } : {}),
  };
}

// A comment-only review (never approve or request changes); the body travels as a file, so nothing is shell-quoted.
export function postPrReview(repo, number, bodyFile, settings) {
  gh(repo, ['pr', 'review', String(number), '--comment', '--body-file', bodyFile], settings);
}

// Throws when the owner's checkout cannot take the branch, before anything in it changes.
export function checkMerge(repo, branch, baseBranch) {
  const current = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  if (current !== baseBranch) throw roomError('MERGE_REFUSED', `The repo is on ${current}, not ${baseBranch}. Switch back or keep the branch.`);
  if (Number(git(repo, ['rev-list', '--count', `${branch}..${baseBranch}`]))) throw roomError('MERGE_REFUSED', `${baseBranch} cannot fast-forward to ${branch}: it has newer commits.`);
  // With the owner's own line endings Git finds out which files were only touched, and remembers it for what follows.
  spawnSync('git', [...SAFE, 'status', '--porcelain'], { cwd: repo, windowsHide: true, timeout: 60_000, stdio: 'ignore' });
  const own = new Set(changedFiles(repo, 'HEAD'));
  const both = git(repo, ['diff', '--name-only', '--no-renames', '-z', baseBranch, branch, '--']).split('\0').filter(path => own.has(path));
  if (both.length) throw roomError('MERGE_REFUSED', `${baseBranch} cannot fast-forward to ${branch}: your own changes to ${both.join(', ')} would be overwritten by merge.`);
}

// merge: fast-forward the base branch only if the owner's checkout still sits on it; keep: leave the branch; reject: delete it.
// FOLDER_HELD: all of that is done, only the folder is still there.
export function finishWorktree(repo, dir, branch, baseBranch, decision) {
  if (decision === 'merge') {
    checkMerge(repo, branch, baseBranch);
    try {
      git(repo, ['merge', '--ff-only', '-q', branch]);
    } catch (error) {
      throw roomError('MERGE_REFUSED', `${baseBranch} cannot fast-forward to ${branch}: ${error.message}`);
    }
  }
  // Links first, so removing the worktree can never reach into the repo's real node_modules.
  for (const sub of existsSync(dir) ? ['', ...readdirSync(dir)] : []) {
    const link = join(dir, sub, 'node_modules');
    try { if (lstatSync(link).isSymbolicLink()) unlinkSync(link); } catch { /* not there */ }
  }
  let held = null;
  if (existsSync(dir)) {
    try {
      git(repo, ['worktree', 'remove', '--force', dir]);
    } catch {
      // Windows keeps the folder of a program that still runs, and git gives up halfway and forgets it. The rest goes by hand.
      try {
        rmSync(join(dir, '.git'), { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      } catch (error) { held = error; }
    }
  }
  git(repo, ['worktree', 'prune']);
  if (decision === 'reject' && git(repo, ['branch', '--list', branch]).trim()) git(repo, ['branch', '-D', branch]);
  if (held) throw roomError('FOLDER_HELD', `A program still uses the folder ${dir}. Close it and try again.`);
}

export function renderPlan(tasks) {
  const team = t => (t.owns ? `\n   Owns: ${t.owns.join(', ')}${t.after ? `. Waits for: ${t.after.join(', ')}` : ''}` : '');
  return ['# Plan', '', ...tasks.map(t => `${t.id}. **${t.title}** (${t.assignee})\n   ${t.description.replace(/\n/g, '\n   ')}${team(t)}`), ''].join('\n');
}

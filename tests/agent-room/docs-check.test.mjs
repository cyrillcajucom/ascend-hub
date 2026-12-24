import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { docsWork, staleDocs, wrongCommands } from '../../scripts/agent-room/docs-check.mjs';
import { headCommit } from '../../scripts/agent-room/project.mjs';

function change(dir, files) {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) rmSync(join(dir, file));
    else { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); }
  }
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x', '--allow-empty'], { cwd: dir });
}

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ascend-docs-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  change(dir, files);
  return { dir, base: headCommit(dir) };
}

test('a word in the docs that vanished from the code is stale', () => {
  const { dir, base } = repo({ 'README.md': 'Run `npm test`.\nExport with `node src/export-text.js`.\nMade with `Care`.\n', 'src/export-text.js': '1', 'package.json': '{"scripts":{"test":"node --test"}}' });
  change(dir, { 'src/export-text.js': null, 'src/export-json.js': '2' });
  assert.deepEqual(staleDocs(dir, base), [{ file: 'README.md', line: 2, word: 'src/export-text.js' }]);
});

test('names in code blocks count, plain words and words that are still somewhere do not', () => {
  const { dir, base } = repo({
    'docs/use.md': 'saveList is plain text.\n\n```js\nimport { saveList } from "./store.js";\nkeepAll();\n```\nSet `MAX_ROWS` and `retry-count`; call `helper()`.\n',
    'src/store.js': 'export function saveList() {}\nexport const MAX_ROWS = 4;\nconst retry = "retry-count";\nfunction helper() {}\n', 'src/other.js': 'keepAll();\n',
  });
  change(dir, { 'src/store.js': 'export function storeList() {}\n', 'src/late.js': '// MAX_ROWS\n' });
  assert.deepEqual(staleDocs(dir, base).map(s => [s.line, s.word]), [[4, 'saveList'], [7, 'retry-count']]);
});

test('what the docs named wrongly before the build is not blamed on it', () => {
  const { dir, base } = repo({ 'README.md': 'Use `oldThing.js` and `npm run gone`.\n', 'a.js': '1', 'package.json': '{}' });
  change(dir, { 'a.js': '2' });
  assert.deepEqual(staleDocs(dir, base), []);
  assert.equal(docsWork({ dir, base }), null);
});

test('a script that is gone makes the command wrong, whatever its name', () => {
  const { dir, base } = repo({ 'README.md': 'Check with `npm run lint`, then `npm start`.\n', 'package.json': '{"scripts":{"lint":"x","start":"y"}}' });
  change(dir, { 'package.json': '{"scripts":{"start":"y"}}' });
  assert.deepEqual(staleDocs(dir, base), [{ file: 'README.md', line: 1, word: 'npm run lint' }]);
});

test('the room files, lists of past changes, dated files and lock files are left out', () => {
  const { dir, base } = repo({ 'PLAN.md': '`src/a.js`', 'SUMMARY.md': '`src/a.js`', 'CHANGELOG.md': 'Added `src/a.js`.', 'docs/plans/2026-01-02-first.md': '`src/a.js`', 'package-lock.json': 'src/a.js', 'README.md': '`src/a.js`', 'src/a.js': '1' });
  change(dir, { 'src/a.js': null });
  assert.deepEqual(staleDocs(dir, base).map(s => s.file), ['README.md']);
});

test('commands are checked against the scripts and files of the project', () => {
  const { dir } = repo({
    'package.json': '{"scripts":{"build":"x","test":"y"}}', 'tools/package.json': '{"scripts":{"pack":"z"}}', 'src/cli.js': '', 'tools/run.py': '', '.gitignore': 'dist/\n',
    'README.md': ['`npm run build` and `npm test`', '`npm run biuld`', '```sh', 'node src/cli.js --all', 'node src/gone.js', 'cd tools && npm run pack', 'python run.py', 'node dist/index.js', 'npm run <name>', 'npm install left-pad', 'pnpm run nothing', '```', 'npm run prose is not a command here', '`node --test tests/`'].join('\n'),
  });
  assert.deepEqual(wrongCommands(dir, 'README.md'), [{ line: 2, command: 'npm run biuld' }, { line: 5, command: 'node src/gone.js' }, { line: 11, command: 'pnpm run nothing' }]);
});

test('the work: wrong docs, what the lead noticed, a README for a new project; instruction files are only reported', () => {
  const { dir, base } = repo({ 'src/a.js': '1', 'AGENTS.md': 'Edit `src/a.js`.', 'docs/x.md': 'See `src/a.js`.', 'docs/y.md': 'y' });
  change(dir, { 'src/a.js': null, 'src/b.js': '2' });
  const noticed = [{ file: 'docs/y.md', wrong: 'says the list is empty' }, { file: 'src/b.js', wrong: 'code' }, { file: '../x.md', wrong: 'outside' }, { file: 'CLAUDE.md', wrong: 'not there' }, { file: 'AGENTS.md', wrong: 'names the old step' }];
  const work = docsWork({ dir, base, noticed, isNew: true });
  assert.deepEqual(work.files, ['docs/x.md', 'docs/y.md', 'README.md']);
  assert.deepEqual(work.stale, [{ file: 'docs/x.md', line: 1, word: 'src/a.js' }]);
  assert.deepEqual(work.noticed, [noticed[0]]);
  assert.equal(work.readme, true);
  assert.deepEqual(work.report, ['AGENTS.md line 1 names src/a.js, which is gone.', 'AGENTS.md: names the old step']);
  assert.equal(docsWork({ dir, base, isNew: false }).readme, false, 'an old project without one keeps it that way');
});

test('a new project where nothing was built gets no README', () => {
  const { dir, base } = repo({ '.gitignore': 'node_modules/' });
  change(dir, { 'PLAN.md': 'plan', 'SUMMARY.md': 'nothing' });
  assert.equal(docsWork({ dir, base, isNew: true }), null);
});

test('a doc the build wrote itself is checked too', () => {
  const { dir, base } = repo({ 'docs/old.md': 'Try `npm run gone`.\n', 'package.json': '{"scripts":{"test":"x"}}' });
  change(dir, { 'README.md': 'Start with `npm run dev` or `node src/server.js`, check with `npm test`.\n', 'src/app.js': '1' });
  assert.deepEqual(staleDocs(dir, base).map(s => [s.file, s.word]), [['README.md', 'npm run dev'], ['README.md', 'node src/server.js']]);
  assert.deepEqual(docsWork({ dir, base, isNew: true }).files, ['README.md']);
});

test('no file that steers the AIs is ever given to an AI to change', () => {
  const steering = ['AGENTS.md', 'sub/CLAUDE.md', '.claude/skills/x/SKILL.md', '.claude/commands/go.md', '.github/copilot-instructions.md', '.github/instructions/js.instructions.md', 'skills/y/SKILL.md', '.cursor/rules/a.md'];
  const { dir, base } = repo({ ...Object.fromEntries(steering.map(f => [f, 'Edit `src/a.js`.'])), 'src/a.js': '1' });
  change(dir, { 'src/a.js': null, 'src/b.js': '2' });
  const work = docsWork({ dir, base });
  assert.deepEqual(work.files, []);
  assert.equal(work.report.length, steering.length);
});

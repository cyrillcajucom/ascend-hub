import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { sessionDigest } from '../../scripts/agent-room/export.mjs';
import { headCommit } from '../../scripts/agent-room/project.mjs';
import { RoomSession } from '../../scripts/agent-room/session.mjs';
import { fakeRunTurn, json, tempRoom, testSettings } from './helpers.mjs';

const OLD = 'Run `npm test`.\nExport with `node src/export-text.js`.\n';
const NEW = 'Run `npm test`.\nExport with `node src/export-json.js`.\n';
const APP = 'export const app = 1;\n';

function makeRepo(files, name = 'ascend-docs-repo-') {
  const dir = mkdtempSync(join(tmpdir(), name));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  for (const [file, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); }
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-qm', 'start');
  return dir;
}
const START = { 'README.md': OLD, 'AGENTS.md': 'Keep `src/export-text.js` small.\n', 'src/app.js': APP, 'src/export-text.js': '1\n', 'package.json': '{"scripts":{"test":"node --test"}}' };

// One task by Claude that replaces the text export; docs(call, times, run) answers the docs turn. fresh: a new project instead of a repo.
async function build({ files = START, docs = () => ({ text: 'ok' }), finish = 'Done.', fresh = false, start = true, ...body } = {}) {
  const { dataDir, buildsRoot } = tempRoom();
  const calls = [];
  const run = { calls, dataDir };
  let times = 0;
  const runTurn = fakeRunTurn(c => {
    if (c.stage === 'docs') return docs(c, ++times, run);
    if (c.stage === 'plan') return { text: json({ tasks: [{ title: 'Export', assignee: 'claude', description: 'd' }] }) };
    if (c.stage === 'finish') { c.emit({ type: 'thread.started', thread_id: 'summary-talk' }); return { text: finish }; }
    if (start && existsSync(join(c.cwd, 'src/export-text.js'))) execFileSync('git', ['rm', '-q', 'src/export-text.js'], { cwd: c.cwd });
    return { text: 'ok', files: { 'src/export-json.js': '2\n' } };
  }, calls);
  const repo = fresh ? null : makeRepo(files);
  const settings = { ...testSettings(buildsRoot), debateFolders: [repo, ...(body.extraRepos ?? [])].filter(Boolean) };
  const session = RoomSession.create({ dataDir, settings, runTurn }, { project: 'app', task: 'Export as JSON', ...(repo ? { repo } : {}), roles: { orchestrator: 'codex', coders: ['claude'], reviewer: null }, ...body });
  Object.assign(run, { session, settings, runTurn, repo });
  await session.kick();
  await session.gate({ gate: 'plan', decision: 'approve' });
  return run;
}
const read = (run, file) => readFileSync(join(run.session.state.projectDir, file), 'utf8').replaceAll('\r\n', '\n');
const docsCalls = run => run.calls.filter(c => c.stage === 'docs');
const said = run => run.session.transcript.map(m => m.text).join('\n');

test('a docs turn corrects what the build made wrong, and can change only the listed docs', async () => {
  const run = await build({ docs: () => ({ text: 'Changed one line.', files: { 'README.md': NEW, 'src/app.js': 'broken', 'src/new.js': 'x', 'AGENTS.md': 'mine now' } }) });
  const { session } = run;
  assert.equal(session.state.stage, 'gate-result');
  assert.equal(read(run, 'README.md'), NEW);
  assert.equal(read(run, 'src/app.js'), APP);
  assert.equal(read(run, 'AGENTS.md'), START['AGENTS.md']);
  assert.ok(!existsSync(join(session.state.projectDir, 'src/new.js')));
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: session.state.projectDir, encoding: 'utf8' }), '');
  assert.deepEqual(session.state.docs.files, ['README.md']);
  assert.deepEqual(session.state.docs.report, ['AGENTS.md line 1 names src/export-text.js, which is gone.']);
  assert.match(session.diff('docs').text, /\+Export with `node src\/export-json\.js`/);
  const [call] = docsCalls(run);
  assert.equal(call.agent, 'codex');
  assert.equal(call.mode, 'edit');
  assert.equal(call.resumed, true, 'it goes on with the talk that wrote the summary');
  assert.match(call.prompt, /README\.md line 2: src\/export-text\.js/);
  assert.match(call.prompt, /Change only these files: README\.md/);
  assert.equal(session.view().wentWrong, null);
});

test('docs that are right cost no turn, and the room says so', async () => {
  const run = await build({ files: { ...START, 'README.md': 'Run `npm test`.\n', 'AGENTS.md': 'x' } });
  assert.equal(docsCalls(run).length, 0);
  assert.equal(run.session.state.stage, 'gate-result');
  assert.match(run.session.state.docs.note, /nothing in the docs/i);
});

test('what the lead AI noticed is corrected too', async () => {
  const run = await build({ files: { 'docs/use.md': 'It prints text.\n', 'README.md': 'x', 'src/export-text.js': '1' }, finish: `Done.\n${json({ memory: [], docs: [{ file: 'docs/use.md', wrong: 'It says the export is text.' }] })}`,
    docs: () => ({ text: 'ok', files: { 'docs/use.md': 'It gives JSON.\n' } }) });
  assert.match(docsCalls(run)[0].prompt, /docs\/use\.md: It says the export is text\./);
  assert.equal(read(run, 'docs/use.md'), 'It gives JSON.\n');
});

test('a new project gets a README; one that names a missing script goes back once', async () => {
  const run = await build({ fresh: true, docs: (c, n) => ({ text: 'ok', files: { 'README.md': n === 1 ? 'Start with `npm run nope`.\n' : 'Run `node src/export-json.js`.\n' } }) });
  assert.equal(docsCalls(run).length, 2);
  assert.match(docsCalls(run)[1].prompt, /README\.md line 1: npm run nope/);
  assert.equal(read(run, 'README.md'), 'Run `node src/export-json.js`.\n');
  assert.deepEqual(run.session.state.docs.report, []);
  const stubborn = await build({ fresh: true, docs: () => ({ text: 'ok', files: { 'README.md': 'Start with `npm run nope`.\n' } }) });
  assert.equal(docsCalls(stubborn).length, 2);
  assert.deepEqual(stubborn.session.state.docs.report, ['README.md line 1: "npm run nope" does not exist.']);
  assert.equal(stubborn.session.state.stage, 'gate-result');
});

test('whatever happens in the docs turn, the result comes and the checked code is untouched', async () => {
  const broken = { 'src/app.js': 'broken', 'README.md': 'half' };
  const LIMIT = { type: 'error', message: '429 Too Many Requests' };
  const cases = {
    'fails twice': () => ({ ok: false, files: broken }),
    'throws': () => { throw new Error('no such tool'); },
    'meets a limit': c => { c.emit(LIMIT); return { ok: false, files: broken }; },
    'runs a refused command': c => { c.emit({ type: 'item.started', item: { type: 'command_execution', command: 'git push --force origin main' } }); return { ok: false, aborted: true, files: broken }; },
  };
  await Promise.all(Object.entries(cases).map(async ([name, docs]) => {
    const run = await build({ docs });
    const { state } = run.session;
    assert.equal(state.stage, 'gate-result', name);
    assert.equal(state.pause, null, name);
    assert.equal(read(run, 'src/app.js'), APP, name);
    assert.equal(read(run, 'README.md'), OLD, name);
    assert.equal(state.docs.files.length, 0, name);
    assert.match(state.docs.report.join('\n'), /README\.md line 2 names src\/export-text\.js/, name);
    assert.equal(run.session.view().wentWrong, null, `${name}: docs are no broken step`);
  }));
});

test('a session that is out of turns still gets to the result', async () => {
  const run = await build({ limits: { turns: 3, minutes: 60, rounds: 3 } });
  assert.equal(run.session.state.turns, 3, said(run));
  assert.equal(run.session.state.stage, 'gate-result');
  assert.equal(docsCalls(run).length, 0);
});

test('a restart in the middle of the docs turn starts it again from the checked code, even if the AI committed by itself', { timeout: 15_000 }, async () => {
  const run = await new Promise(resolve => {
    void build({ docs: (c, n, run) => {
      writeFileSync(join(c.cwd, 'src/app.js'), 'broken');
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'mine'], { cwd: c.cwd });
      writeFileSync(join(c.cwd, 'src/half.js'), 'half');
      resolve(run);
      return new Promise(() => {});
    } });
  });
  assert.equal(JSON.parse(readFileSync(join(run.session.dir, 'state.json'), 'utf8')).stage, 'docs');
  run.session = RoomSession.load({ settings: run.settings, runTurn: fakeRunTurn(() => ({ text: 'ok', files: { 'README.md': NEW } })) }, run.session.dir);
  await run.session.kick();
  assert.equal(run.session.state.stage, 'gate-result');
  assert.equal(read(run, 'src/app.js'), APP);
  assert.ok(!existsSync(join(run.session.state.projectDir, 'src/half.js')));
  assert.equal(read(run, 'README.md'), NEW);
});

test('Stop in the middle of the docs turn leaves the checked code', { timeout: 15_000 }, async () => {
  const run = await new Promise(resolve => {
    void build({ docs: (c, n, run) => new Promise(ended => {
      writeFileSync(join(c.cwd, 'src/app.js'), 'broken');
      c.signal.addEventListener('abort', () => ended({ aborted: true }));
      resolve(run);
    }) });
  });
  await run.session.stop();
  assert.equal(run.session.state.stage, 'stopped');
  assert.equal(read(run, 'src/app.js'), APP);
});

test('going back to a task takes the docs commit back too', async () => {
  const run = await build({ docs: () => ({ text: 'ok', files: { 'README.md': NEW } }) });
  const { session } = run;
  const before = session.state.plan.tasks[0].before;
  let seen;
  session.runTurn = fakeRunTurn(c => { seen ??= { head: headCommit(c.cwd), readme: readFileSync(join(c.cwd, 'README.md'), 'utf8').replaceAll('\r\n', '\n') }; return { ok: false }; });
  await session.rewind({ to: 'task', task: 1 });
  assert.deepEqual(seen, { head: before, readme: OLD });
  assert.equal(session.state.docs, undefined);
});

test('each repo of a session is looked at', async () => {
  const other = makeRepo({ 'README.md': 'Call `loadPlanets()` first.\n', 'lib.js': 'export function loadPlanets() {}\n' }, 'ascend-docs-other-');
  const { dataDir, buildsRoot } = tempRoom();
  const main = makeRepo(START);
  const calls = [];
  const otherId = other.split(/[\\/]/).at(-1);
  const mainId = main.split(/[\\/]/).at(-1);
  const runTurn = fakeRunTurn(c => {
    if (c.stage === 'plan') return { text: json({ tasks: [{ title: 'Main', assignee: 'claude', description: 'd', repo: mainId }, { title: 'Lib', assignee: 'claude', description: 'd', repo: otherId }] }) };
    if (c.stage === 'finish') return { text: 'Done.' };
    if (c.stage === 'docs') return { text: 'ok', files: { 'README.md': `right in ${c.cwd === calls.find(x => x.stage === 'finish').cwd ? 'main' : 'other'}\n` } };
    if (existsSync(join(c.cwd, 'lib.js'))) return { text: 'ok', files: { 'lib.js': 'export function readPlanets() {}\n' } };
    execFileSync('git', ['rm', '-q', 'src/export-text.js'], { cwd: c.cwd });
    return { text: 'ok' };
  }, calls);
  const session = RoomSession.create({ dataDir, settings: { ...testSettings(buildsRoot), debateFolders: [main, other] }, runTurn },
    { project: 'app', task: 't', repo: main, extraRepos: [other], roles: { orchestrator: 'codex', coders: ['claude'], reviewer: null } });
  await session.kick();
  await session.gate({ gate: 'plan', decision: 'approve' });
  assert.equal(session.state.stage, 'gate-result', session.state.pause?.reason);
  assert.equal(calls.filter(c => c.stage === 'docs').length, 2);
  assert.equal(readFileSync(join(session.state.extraRepos[0].worktree, 'README.md'), 'utf8').trim(), 'right in other');
  assert.deepEqual(session.state.docs.files, ['README.md', `${otherId}/README.md`]);
});

test('a program that still runs in a new folder does not hold up the result', { timeout: 60_000 }, async t => {
  let child;
  const run = await build({ docs: async c => {
    if (!child) {
      const cwd = join(c.cwd, 'tmp-out');
      mkdirSync(cwd);
      writeFileSync(join(cwd, 'x.txt'), 'x');
      child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd, stdio: 'ignore' });
      t.after(() => child.kill());
      await new Promise(resolve => child.once('spawn', resolve));
    }
    return { text: 'Changed one word.', files: { 'README.md': NEW, 'src/app.js': 'broken' } };
  } });
  const { state } = run.session;
  assert.deepEqual([state.stage, state.pause], ['gate-result', null]);
  assert.equal(read(run, 'src/app.js'), APP);
  assert.deepEqual(state.docs.files, ['README.md']);
  assert.equal(execFileSync('git', ['show', '--format=', '--name-only', 'HEAD'], { cwd: state.projectDir, encoding: 'utf8' }).trim(), 'README.md', 'what could not be removed is not committed');
  if (process.platform === 'win32') assert.ok(state.docs.report.some(l => l.includes('tmp-out') && l.includes('could not be removed')), state.docs.report.join('\n'));
});

test('the owner reads the summary of the build at the result, not the reply about the docs', async () => {
  const run = await build({ finish: 'The export writes JSON now.', docs: () => ({ text: 'Changed one word.', files: { 'README.md': NEW } }) });
  assert.match(run.session.view().attention.summary, /The export writes JSON now\./);
  assert.doesNotMatch(run.session.view().attention.summary, /one word/);
  assert.equal(sessionDigest(run.session.state, run.session.transcript).summary, 'The export writes JSON now.');
  const { summary, ...old } = run.session.state;
  assert.equal(summary, 'The export writes JSON now.');
  assert.equal(sessionDigest(old, run.session.transcript.filter(m => m.text !== 'Changed one word.')).summary, 'The export writes JSON now.', 'a session saved before still has its summary');
});

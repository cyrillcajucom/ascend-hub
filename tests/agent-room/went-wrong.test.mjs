import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { keepCase } from '../../scripts/agent-room/cases.mjs';
import { RoomSession } from '../../scripts/agent-room/session.mjs';
import { cardOf, guessPrompt, readGuess } from '../../scripts/agent-room/trouble.mjs';
import { fakeRunTurn, json, part, runTeam, tempRoom, testSettings } from './helpers.mjs';

// The check is a test run of its own; inside another one Node would skip it.
delete process.env.NODE_TEST_CONTEXT;

// Part 1 names the field "radius" where the plan says "size"; that only shows in part 2.
const CHECK = 'node --test "src/**/*.test.js"';
const FILES = {
  1: { 'package.json': '{"type":"module"}', 'src/shared/planets.js': 'export const planets = [{ radius: 4 }];\n', 'src/shared/planets.test.js': 'import { planets } from "./planets.js";\nif (!planets.length) throw new Error("none");\n' },
  2: { 'src/scene/index.js': 'import { planets } from \'../shared/planets.js\';\nexport const sizes = planets.map(p => p.size / 2);\n', 'src/scene/scene.test.js': 'import { sizes } from \'./index.js\';\nif (Number.isNaN(sizes[0])) throw new Error("size is NaN");\n' },
};
const PARTS = [part('Connections', 'codex', ['package.json', 'src/shared/']), part('Scene', 'claude', ['src/scene/'], { after: [1] })];
const GUESS = { part: 1, cause: 'The field is called radius.', hint: 'Call it size.' };
let n = 0;
const build = (c, id) => ({ text: 'ok', files: { ...FILES[id], ...(id === 2 ? { 'src/scene/note.txt': String(++n) } : {}) } });
const broken = (extra = {}) => runTeam(PARTS, build, { check: CHECK, guess: () => ({ text: json(GUESS) }), ...extra });

test('a build broken on purpose points at the right step', { timeout: 60_000 }, async () => {
  const { session, calls } = await broken();
  assert.equal(session.state.pause.kind, 'stuck');
  await session.guessed;
  const { trouble, title, proof, guess, thinking } = session.view().wentWrong;
  assert.deepEqual([trouble.kind, trouble.task, trouble.agent], ['checks', 2, 'claude']);
  assert.equal(title, 'Task 2, Scene: the checks failed (Claude)');
  assert.ok(proof.lines.some(l => l.includes('size is NaN')));
  assert.deepEqual(proof.files.find(f => f.path === 'src/shared/planets.js'), { path: 'src/shared/planets.js', task: 1 });
  assert.equal(proof.files.find(f => f.path === 'src/scene/scene.test.js').task, 2);
  assert.deepEqual(guess, { task: 1, cause: 'The field is called radius.', hint: 'Call it size.', by: 'codex' });
  assert.equal(thinking, null);
  assert.equal(session.view().troubles, undefined, 'the page asks every second; it gets the card, not every problem');
  const asked = calls.filter(c => !c.stage);
  assert.equal(asked.length, 1);
  assert.match(asked[0].prompt, /1 export const planets = \[\{ radius: 4 \}\];/);
  assert.equal(asked[0].args.includes('--ephemeral'), true, 'it only reads, and small');
  assert.ok(!asked[0].prompt.includes(session.state.projectDir));
  await session.stop();
  assert.equal(session.view().wentWrong.guess.task, 1, 'the card stays with the ended session');
});

test('the owner never waits for the guess, and one that comes late is dropped', { timeout: 60_000 }, async () => {
  let answer;
  const slow = () => new Promise(resolve => { answer = () => resolve({ text: json(GUESS) }); });
  const { session } = await broken({ guess: slow });
  assert.equal(session.view().wentWrong.thinking, 'codex');
  const late = session.guessed;
  const turns = session.state.turns;
  await session.stop();
  answer();
  await late;
  assert.equal(session.state.stage, 'stopped');
  assert.equal(session.view().wentWrong.guess, null);
  assert.equal(session.view().wentWrong.thinking, null);
  assert.equal(session.state.turns, turns, 'it never uses up the owner\'s turns');
});

test('a retry with a hint tells the AIs, and the next problem gets its own card', { timeout: 60_000 }, async () => {
  const { session, builds } = await broken();
  await session.guessed;
  const before = session.view().wentWrong.trouble.n;
  assert.throws(() => session.resume({ action: 'retry', hint: 'x'.repeat(1001) }), { code: 'NOTE_INVALID' });
  assert.ok(session.state.pause, 'nothing started');
  await session.resume({ action: 'retry', hint: '  Call it size. ' });
  assert.match(builds.at(-1).prompt, /Call it size\./);
  assert.equal(session.state.ownerNotes.at(-1).text, 'Call it size.');
  assert.ok(session.view().wentWrong.trouble.n > before);
  await session.guessed;
  assert.equal(session.view().wentWrong.guess.task, 1);
  await session.stop();
});

test('an AI that cannot answer makes room for the next, and an unreadable guess is left out', { timeout: 60_000 }, async () => {
  const next = await broken({ guess: c => (c.agent === 'codex' ? { ok: false } : { text: json({ ...GUESS, part: 7 }) }) });
  await next.session.guessed;
  assert.deepEqual(next.calls.filter(c => !c.stage).map(c => c.agent), ['codex', 'claude']);
  assert.equal(next.session.view().wentWrong.guess, null);
  assert.ok(next.session.view().wentWrong.proof.lines.length);
  await next.session.stop();
});

test('a guess names a part up to the one that failed, or none', () => {
  const say = value => readGuess(json(value), [1, 2]);
  assert.deepEqual(say(GUESS), { task: 1, cause: GUESS.cause, hint: GUESS.hint });
  assert.equal(say({ ...GUESS, part: 0 }).task, 0);
  for (const bad of [{ ...GUESS, part: 3 }, { ...GUESS, cause: '' }, { ...GUESS, hint: 5 }, {}, []]) assert.equal(say(bad), null);
  assert.equal(readGuess('no json', [1]), null);
  const prompt = guessPrompt({ tasks: [{ id: 1, title: 'A', assignee: 'agy', description: 'does a', owns: ['a'] }, { id: 2, title: 'B', assignee: 'codex', description: 'does b' }], failing: 1, command: 'npm test', lines: ['x'], files: [{ path: 'a.js', task: null, text: 'l7\nl8', from: 7 }] });
  assert.match(prompt, /1\. A \(Antigravity\), owns a: does a/);
  assert.doesNotMatch(prompt, /does b/, 'a later part is not to blame');
  assert.match(prompt, /7 l7\n8 l8/);
});

test('pauses that say it all themselves have no card', () => {
  const state = { stage: 'build', plan: { tasks: [{ id: 1, title: 'A', status: 'pending' }] }, troubles: [{ n: 1, kind: 'checks', task: 1, agent: 'codex', why: 'red' }] };
  for (const kind of ['rate-limit', 'question', 'strays', 'minutes', 'turns', 'nothing-ready']) assert.equal(cardOf({ ...state, pause: { kind } }), null, kind);
  assert.equal(cardOf({ ...state, pause: { kind: 'stuck', task: 1 } }).trouble.n, 1);
  assert.equal(cardOf({ ...state, pause: null }), null, 'nothing is wrong while it is still trying');
  assert.equal(cardOf({ stage: 'done', plan: null }), null);
  const lost = { ...state, pause: { reason: 'Codex failed twice.' }, troubles: [...state.troubles, { n: 2, kind: 'turn', task: 1, agent: 'codex', why: 'x' }] };
  assert.equal(cardOf(lost).trouble.kind, 'turn', 'what stopped it, not an earlier try');
  const signs = list => ({ ...state, pause: { kind: 'stuck', task: 1 }, troubles: list.map((sign, i) => ({ n: i + 1, kind: 'checks', task: 1, agent: 'codex', why: 'red', sign })) });
  assert.equal(cardOf(signs(['no name', 'no name', 'no size', 'no size'])).trouble.n, 3, 'the first failure was solved; this one is new');
  assert.equal(cardOf(signs(['no name', 'no name'])).trouble.n, 1);
});

// One AI at work in a project whose check stays red.
async function solo(body = {}, check = 'node check.js', slowGuess = null) {
  const { dataDir, buildsRoot } = tempRoom();
  const files = { 'check.js': 'const { readFileSync } = require("fs");\nif (readFileSync("a.txt", "utf8").trim() !== "good") { console.error("Error: a.txt is not good"); process.exit(1); }\n' };
  let i = 0;
  const runTurn = fakeRunTurn(({ stage, signal }) => ({
    plan: { text: json({ tasks: [{ title: 'One', assignee: 'claude', description: 'a' }] }) }, build: { text: 'ok', files: { ...files, 'a.txt': `bad ${stage === 'build' ? ++i : 0}\n` } },
    reassign: { text: json({ action: 'skip' }) }, finish: { text: 'Done.' }, null: stage ? null : slowGuess?.(signal), // a guess has no stage
  })[stage] ?? { text: json({ part: 0, cause: 'c', hint: 'h' }) });
  const session = RoomSession.create({ dataDir, settings: testSettings(buildsRoot), runTurn }, { project: 'app', task: 'Make it good', check, roles: { orchestrator: 'codex', coders: ['claude'], reviewer: null }, ...body });
  await session.kick();
  await session.gate({ gate: 'plan', decision: 'approve' });
  if (!slowGuess) await session.guessed;
  return { session, dataDir };
}

function unpack(zip) {
  const dir = mkdtempSync(join(tmpdir(), 'ascend-case-'));
  // Git's own tar comes first on some PCs and cannot read a zip.
  if (process.platform === 'win32') execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', zip, '-C', dir]);
  else execFileSync('unzip', ['-q', zip, '-d', dir]);
  return dir;
}

test('a skipped task has its card at the result, and a result the owner refused has one too', async () => {
  const { session } = await solo();
  assert.equal(session.state.stage, 'gate-result');
  assert.equal(session.view().wentWrong.title, 'Task 1, One: the checks failed (Claude)');
  assert.equal(session.view().wentWrong.guess.task, 0);
  const fine = await solo({}, 'node -e "0"');
  assert.equal(fine.session.view().wentWrong, null);
  await fine.session.gate({ gate: 'result', decision: 'reject' });
  assert.equal(fine.session.view().wentWrong.title, 'You rejected the result');
});

test('a guess still being written ends when the owner accepts', async () => {
  const asked = [];
  const { session } = await solo({}, undefined, signal => new Promise(resolve => {
    asked.push(signal);
    signal.addEventListener('abort', () => resolve({ ok: false, aborted: true }));
  }));
  const { guessed } = session;
  assert.equal(session.view().wentWrong.thinking, 'codex');
  await session.gate({ gate: 'result', decision: 'accept' });
  assert.equal(asked[0].aborted, true);
  await guessed;
  assert.equal(asked.length, 1, 'no other AI is asked instead');
  assert.deepEqual([session.state.stage, session.view().wentWrong.thinking], ['done', null]);
});

test('a kept case fails again from its own files alone', async () => {
  const { session, dataDir } = await solo();
  const kept = keepCase({ dataDir, dir: session.dir, state: session.state });
  const saved = JSON.parse(readFileSync(join(kept.dir, 'case.json'), 'utf8'));
  assert.equal(saved.check, 'node check.js');
  assert.equal(saved.task, 'Make it good');
  assert.deepEqual([saved.part.id, saved.trouble.kind, saved.guess.hint], [1, 'checks', 'h']);
  assert.match(readFileSync(join(kept.dir, 'output.txt'), 'utf8'), /a\.txt is not good/);
  const copy = unpack(join(kept.dir, 'start.zip'));
  assert.ok(!existsSync(join(copy, 'a.txt')), 'the start is where the part began');
  execFileSync('git', ['apply', join(kept.dir, 'failed.diff')], { cwd: copy });
  assert.equal(readFileSync(join(copy, 'a.txt'), 'utf8').trim(), 'bad 1');
  assert.notEqual(spawnSync(saved.check, { cwd: copy, shell: true }).status, 0);
  writeFileSync(join(copy, 'a.txt'), 'good');
  assert.equal(spawnSync(saved.check, { cwd: copy, shell: true }).status, 0, 'and a fix turns it green');
  assert.ok(!existsSync(join(copy, '.git')));
  assert.equal(keepCase({ dataDir, dir: session.dir, state: session.state }).id, kept.id, 'keeping it twice is keeping it once');
});

test('a case can be kept from a branch that was rejected', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'ascend-repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  writeFileSync(join(repo, 'own.txt'), 'own\n');
  git('add', '-A'); git('commit', '-qm', 'start');
  const { dataDir, buildsRoot } = tempRoom();
  const runTurn = fakeRunTurn(({ stage }) => ({ plan: { text: json({ tasks: [{ title: 'One', assignee: 'claude', description: 'a' }] }) }, build: { text: 'ok', files: { 'a.txt': 'x\n' } } })[stage] ?? { text: 'Done.' });
  const session = RoomSession.create({ dataDir, settings: { ...testSettings(buildsRoot), debateFolders: [repo] }, runTurn }, { project: 'app', task: 't', repo, roles: { orchestrator: 'codex', coders: ['claude'], reviewer: null } });
  await session.kick();
  await session.gate({ gate: 'plan', decision: 'approve' });
  await session.gate({ gate: 'result', decision: 'reject' });
  git('reflog', 'expire', '--expire=now', '--all'); git('gc', '-q', '--prune=now');
  const kept = keepCase({ dataDir, dir: session.dir, state: session.state });
  const copy = unpack(join(kept.dir, 'start.zip'));
  assert.deepEqual([existsSync(join(copy, 'own.txt')), existsSync(join(copy, 'a.txt'))], [true, false]);
  execFileSync('git', ['apply', join(kept.dir, 'failed.diff')], { cwd: copy });
  assert.ok(existsSync(join(copy, 'a.txt')));
});

test('a big project is named, not copied; one that is gone says so', async () => {
  const { session, dataDir } = await solo();
  const kept = keepCase({ dataDir, dir: session.dir, state: session.state, maxBytes: 10 });
  assert.ok(!existsSync(join(kept.dir, 'start.zip')));
  assert.match(kept.note, /too big/);
  assert.equal(JSON.parse(readFileSync(join(kept.dir, 'case.json'), 'utf8')).start.folder, session.state.projectDir);
  const gone = await solo();
  gone.session.state.projectDir = join(gone.dataDir, 'nowhere');
  mkdirSync(gone.session.state.projectDir, { recursive: true });
  assert.throws(() => keepCase({ dataDir: gone.dataDir, dir: gone.session.dir, state: gone.session.state }), { code: 'CASE_GONE' });
  const fine = await solo({}, 'node -e "0"');
  assert.throws(() => keepCase({ dataDir: fine.dataDir, dir: fine.session.dir, state: fine.session.state }), { code: 'NOTHING_WENT_WRONG' });
});

test('the owner can say what was wrong once a session is rejected or stopped', async () => {
  const { session } = await solo();
  assert.throws(() => session.setWhy('too slow'), { code: 'WHY_NOT_NOW' });
  await session.gate({ gate: 'result', decision: 'reject' });
  for (const bad of ['', '  ', 5, 'x'.repeat(501)]) assert.throws(() => session.setWhy(bad), { code: 'WHY_INVALID' });
  session.setWhy('  The page is\n too slow ');
  assert.equal(session.view().why, 'The page is too slow');
});

test('after going back, a new problem never shows the proof, the guess or the test case of an old one', { timeout: 60_000 }, async () => {
  const { session } = await broken();
  await session.guessed;
  const old = session.view().wentWrong;
  keepCase({ dataDir: session.dataDir, dir: session.dir, state: session.state });
  assert.ok(old.guess);
  await session.rewind({ to: 'task', task: 1 });
  await session.guessed;
  const card = session.view().wentWrong;
  assert.ok(card.trouble.n > old.trouble.n);
  assert.deepEqual([card.kept, card.keepable, card.guess?.by], [null, true, 'codex']);
  assert.notEqual(session.state.evidence.n, old.trouble.n);
  await session.stop();
});

test('a result can be rejected even when its change can no longer be read', async () => {
  const { dataDir, buildsRoot } = tempRoom();
  const repo = mkdtempSync(join(tmpdir(), 'ascend-reject-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  writeFileSync(join(repo, 'a.js'), '1');
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('add', '-A'); git('commit', '-qm', 'start');
  const runTurn = fakeRunTurn(c => (c.stage === 'plan' ? { text: json({ tasks: [{ title: 'B', assignee: 'claude', description: 'd' }] }) } : c.stage === 'finish' ? { text: 'Done.' } : { text: 'ok', files: { 'b.js': '1' } }));
  const session = RoomSession.create({ dataDir, settings: { ...testSettings(buildsRoot), debateFolders: [repo] }, runTurn }, { project: 'app', task: 't', repo, roles: { orchestrator: 'codex', coders: ['claude'], reviewer: null } });
  await session.kick();
  await session.gate({ gate: 'plan', decision: 'approve' });
  assert.equal(session.state.stage, 'gate-result');
  rmSync(session.state.projectDir, { recursive: true, force: true });
  await session.gate({ gate: 'result', decision: 'reject' });
  assert.equal(session.state.stage, 'rejected');
  assert.equal(git('branch', '--list', 'room/*').trim(), '');
  assert.deepEqual([session.view().wentWrong.trouble.kind, session.view().wentWrong.keepable], ['owner', false], 'the owner can still say what was wrong');
});

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { RoomSession } from '../../scripts/agent-room/session.mjs';
import { fakeRunTurn, json, part, runTeam } from './helpers.mjs';

const git = (dir, ...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' }).stdout.trim();
const tasksOf = session => session.state.plan.tasks;
const copiesLeft = session => [git(session.state.projectDir, 'branch', '--list', 'room/par-*'), git(session.state.projectDir, 'worktree', 'list').split('\n').length];
const has = (session, file) => existsSync(join(session.state.projectDir, file));
const until = async test => { for (let i = 0; i < 400 && !test(); i++) await new Promise(r => setTimeout(r, 25)); assert.ok(test(), 'waited too long'); };

// Holds the parts it is given until open() is called.
function gate() {
  let open;
  const held = new Promise(resolve => { open = resolve; });
  return { held, open };
}

test('work outside the part is taken out and sent back once, then the owner is asked', { timeout: 60_000 }, async () => {
  const { session, builds } = await runTeam([part('A', 'claude', ['a/'])], () => ({ text: 'ok', files: { 'a/x.txt': '1', 'other/y.txt': '2' } }));
  assert.equal(builds.length, 2);
  assert.match(builds[1].prompt, /other\/y\.txt/);
  assert.ok(builds[1].resumed, 'the same conversation goes on');
  assert.deepEqual([session.state.pause.kind, session.state.pause.task, session.state.pause.files], ['strays', 1, ['other/y.txt']]);
  assert.equal(tasksOf(session)[0].attempts, 0);
  await session.resume({ action: 'allow' });
  assert.equal(session.state.stage, 'gate-result');
  assert.ok(has(session, 'other/y.txt') && has(session, 'a/x.txt'));
  assert.deepEqual(tasksOf(session)[0].owns, ['a', 'other/y.txt']);
  assert.equal(builds.length, 2, 'allowed work is not done again');
});

test('files outside the part can be sent back again; allowing is only for that question', { timeout: 60_000 }, async () => {
  let turns = 0;
  const { session } = await runTeam([part('A', 'claude', ['a/'])], () => ({ text: 'ok', files: { 'a/x.txt': '1', ...(++turns < 3 ? { 'other/y.txt': '2' } : {}) } }));
  await session.resume({ action: 'retry' });
  assert.equal(turns, 3);
  assert.equal(session.state.stage, 'gate-result');
  assert.equal(has(session, 'other/y.txt'), false);
  session.state.stage = 'build';
  session.pauseWith('something else', { kind: 'turns' });
  assert.throws(() => session.resume({ action: 'allow' }), /ACTION_INVALID/);
});

test('a pause lets the other parts finish their turn, and Retry merges them without a new one', { timeout: 60_000 }, async () => {
  const { held, open } = gate();
  const { session, builds } = await runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'])], async (c, id) => {
    if (id === 2) await held;
    if (id === 1) setTimeout(open, 1000);
    return { text: 'ok', files: id === 1 ? { 'a/x.txt': 'x', 'b/wrong.txt': 'x' } : { 'b/x.txt': 'x' } };
  }, { change: s => { s.state.plan.tasks[0].strays = 1; } });
  assert.equal(session.state.pause.kind, 'strays');
  assert.deepEqual(tasksOf(session).map(t => [t.status, Boolean(t.copy)]), [['pending', true], ['built', true]]);
  assert.equal(has(session, 'b/x.txt'), false, 'nothing merges while the owner is asked');
  await session.resume({ action: 'allow' });
  assert.equal(session.state.stage, 'gate-result');
  assert.equal(builds.length, 2);
  assert.ok(has(session, 'b/x.txt') && has(session, 'b/wrong.txt'));
});

test('after Hub was closed in the middle of a turn the part goes on in the same copy', { timeout: 60_000 }, async () => {
  const { held } = gate();
  const first = await runTeam([part('A', 'claude', ['a/'])], async c => {
    mkdirSync(join(c.cwd, 'a'));
    writeFileSync(join(c.cwd, 'a/half.txt'), 'half');
    await held; // the process that would answer is gone
  }, { wait: false });
  await until(() => first.builds.length === 1 && existsSync(join(first.builds[0].cwd, 'a/half.txt')));
  const seen = [];
  const session = RoomSession.load({ settings: first.settings, runTurn: async (invocation, { cwd }) => {
    seen.push({ cwd, prompt: invocation.stdin, half: existsSync(join(cwd, 'a/half.txt')) });
    if (cwd !== first.session.state.projectDir) writeFileSync(join(cwd, 'a/rest.txt'), 'rest');
    return { ok: true, text: 'done', stderr: '', error: null, code: 0, timedOut: false, aborted: false, durationMs: 1 };
  } }, first.session.dir);
  await session.kick();
  assert.equal(session.state.stage, 'gate-result');
  assert.deepEqual([seen[0].cwd, seen[0].half], [first.builds[0].cwd, true]);
  assert.match(seen[0].prompt, /unfinished work/);
  assert.ok(has(session, 'a/half.txt') && has(session, 'a/rest.txt'));
});

test('a team goes on from its result with one more part that may touch every file', { timeout: 60_000 }, async () => {
  const { session, builds } = await runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'])], (c, id) => ({ text: 'ok', files: id === 3 ? { 'a/x.txt': 'new', 'c.txt': 'new' } : { [`${'ab'[id - 1]}/x.txt`]: 'x' } }));
  assert.equal(session.state.stage, 'gate-result');
  await session.gate({ gate: 'result', decision: 'more', note: 'Say new everywhere.' });
  assert.equal(session.state.stage, 'gate-result', session.state.pause?.reason);
  assert.equal(builds.length, 3);
  assert.equal(readFileSync(join(session.state.projectDir, 'a/x.txt'), 'utf8'), 'new');
  assert.ok(has(session, 'b/x.txt') && has(session, 'c.txt'));
  assert.deepEqual(copiesLeft(session), ['', 1]);
});

test('Stop leaves no copy and no branch, whatever the parts were doing', { timeout: 60_000 }, async () => {
  const run = await runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'])], (c, id) => (id === 1 ? { text: 'ok', files: { 'a/x.txt': 'x', 'b/no.txt': 'x' } }
    : new Promise(resolve => c.signal.addEventListener('abort', () => resolve({ aborted: true })))), { wait: false, change: s => { s.state.plan.tasks[0].strays = 1; } });
  await until(() => run.session.state.pause?.kind === 'strays' && run.builds.length === 2);
  await run.session.stop();
  assert.equal(run.session.state.stage, 'stopped');
  assert.deepEqual(copiesLeft(run.session), ['', 1]);
  assert.deepEqual(tasksOf(run.session).map(t => [t.status, t.copy]), [['pending', undefined], ['pending', undefined]]);
});

test('going back to an earlier part drops every copy, and a turn that ends late is not merged', { timeout: 60_000 }, async () => {
  let round = 1;
  const { session, builds, done } = await runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'], { after: [1] }), part('C', 'claude', ['c/'], { after: [1] })], async (c, id) => {
    if (id === 1) return { text: 'ok', files: { 'a/x.txt': `round ${round}` } };
    if (round === 1 && id === 2) return new Promise(resolve => c.signal.addEventListener('abort', () => resolve({ text: 'late', files: { 'b/late.txt': 'x' } })));
    return { text: 'ok', files: { [`${'abc'[id - 1]}/x.txt`]: 'x', ...(round === 1 ? { 'b/stray.txt': 'x' } : {}) } };
  }, { wait: false, change: s => { s.state.plan.tasks[2].strays = 1; } });
  await until(() => session.state.pause?.kind === 'strays');
  round = 2;
  await session.rewind({ to: 'task', task: 1 });
  await done;
  assert.equal(session.state.stage, 'gate-result');
  assert.equal(readFileSync(join(session.state.projectDir, 'a/x.txt'), 'utf8'), 'round 2');
  assert.equal(has(session, 'b/late.txt'), false);
  assert.ok(has(session, 'b/x.txt') && has(session, 'c/x.txt'));
  assert.deepEqual(copiesLeft(session), ['', 1]);
  assert.equal(builds.length, 6, 'all three were done again');
});

test('going back to a part also redoes what was merged after it', { timeout: 60_000 }, async () => {
  const { held, open } = gate();
  const run = await runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'])], async (c, id) => {
    if (id === 1) await held;
    if (id === 2) setTimeout(open, 1500);
    return { text: 'ok', files: { [`${'ab'[id - 1]}/x.txt`]: 'x' } };
  });
  assert.match(git(run.session.state.projectDir, 'log', '--format=%s'), /task-1: A\ntask-2: B/, 'B was merged first');
  await run.session.rewind({ to: 'task', task: 2 });
  assert.deepEqual([run.session.state.stage, run.builds.length], ['gate-result', 4]);
  assert.ok(has(run.session, 'a/x.txt') && has(run.session, 'b/x.txt'));
});

test('a merge that Hub was closed in is taken back and done again', { timeout: 60_000 }, async () => {
  const check = `node -e "const fs = require('fs'); setTimeout(() => {}, fs.existsSync('a/x.txt') && fs.existsSync('b/x.txt') && fs.existsSync('../slow') ? 60000 : 0)"`;
  const first = await runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'])], async (c, id, { session }) => {
    if (id === 2) await until(() => tasksOf(session)[0].status === 'done');
    return { text: 'ok', files: { [`${'ab'[id - 1]}/x.txt`]: 'x' } };
  }, { check, wait: false, change: s => writeFileSync(join(s.state.projectDir, '../slow'), '') });
  const { projectDir } = first.session.state;
  await until(() => first.session.state.checking?.label === 'task 2 after merging');
  rmSync(join(projectDir, '../slow'));
  const stages = [];
  const session = RoomSession.load({ settings: first.settings, runTurn: fakeRunTurn(async c => {
    stages.push(c.stage);
    return { text: c.stage === 'review' ? json({ verdict: 'ok' }) : 'Nothing to change.' };
  }) }, first.session.dir);
  try {
    await session.kick();
    assert.equal(session.state.stage, 'gate-result');
    assert.deepEqual(stages, ['finish', 'docs'], 'what was built and looked at counts');
    assert.equal(git(projectDir, 'log', '--format=%s').match(/task-2: B/g).length, 1);
  } finally {
    for (const controller of first.session.controllers) controller.abort();
  }
});

// Part A is asked about while B works until it is ended, which takes a moment.
const askedWhileWorking = () => runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'])], (c, id) => (id === 1 ? { text: 'ok', files: { 'a/x.txt': 'x', 'b/no.txt': 'x' } }
  : new Promise(resolve => c.signal.addEventListener('abort', () => setTimeout(() => resolve({ aborted: true }), 300)))), { wait: false, change: s => { s.state.plan.tasks[0].strays = 1; } });

test('Stop while going back stops', { timeout: 60_000 }, async () => {
  const { session, builds } = await askedWhileWorking();
  await until(() => session.state.pause?.kind === 'strays' && builds.length === 2);
  const back = session.rewind({ to: 'task', task: 1 });
  await session.stop();
  await back;
  assert.deepEqual([session.state.stage, builds.length], ['stopped', 2]);
});

test('when going back fails the session says why and can go on', { timeout: 60_000 }, async () => {
  const { session, builds } = await askedWhileWorking();
  await until(() => session.state.pause?.kind === 'strays' && builds.length === 2);
  const lock = join(session.state.projectDir, '.git/index.lock');
  writeFileSync(lock, '');
  await session.rewind({ to: 'task', task: 1 });
  assert.match(session.state.pause.reason, /Could not go back to task 1: .*index\.lock/s);
  rmSync(lock);
  await session.stop();
});

test('a limit that ends while going back does not end the room', async () => {
  const { session } = await runTeam([part('A', 'claude', ['a/'])], () => ({ text: 'ok', files: { 'a/x.txt': 'x' } }));
  session.state.pause = { kind: 'rate-limit', retryAt: new Date().toISOString() };
  session.dropping = true;
  session.scheduleRetry();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(session.state.pause.kind, 'rate-limit');
});

test('a program that still runs in a copy does not hold its part up', { timeout: 60_000 }, async () => {
  let left;
  const { session } = await runTeam([part('A', 'claude', ['a/'])], c => {
    if (!left) left = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 50000)'], { cwd: c.cwd, stdio: 'ignore', windowsHide: true });
    return { text: 'ok', files: { 'a/x.txt': 'x', ...(left.done ? {} : { 'b/no.txt': 'x' }) } };
  }, { change: s => { s.state.plan.tasks[0].strays = 1; } });
  try {
    assert.equal(session.state.pause.kind, 'strays');
    left.done = true;
    await session.rewind({ to: 'task', task: 1 });
    assert.equal(session.state.stage, 'gate-result');
    assert.deepEqual(copiesLeft(session), ['', 1]);
  } finally {
    left.kill();
  }
});

test('the changes of every running part are shown together', { timeout: 60_000 }, async () => {
  let live;
  await runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'])], async (c, id, { session, builds }) => {
    mkdirSync(join(c.cwd, 'ab'[id - 1]));
    writeFileSync(join(c.cwd, 'ab'[id - 1], 'x.txt'), `part ${id}\n`);
    await until(() => builds.length === 2 && builds.every((b, i) => existsSync(join(b.cwd, 'ab'[i], 'x.txt'))));
    live ??= session.liveDiff();
    return { text: 'ok' };
  });
  assert.match(live.text, /1\. A \(Claude\)[^]*\+part 1[^]*2\. B \(Codex\)[^]*\+part 2/);
  assert.deepEqual([live.files, live.elsewhere], [2, false]);
});

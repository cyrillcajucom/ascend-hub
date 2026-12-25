import assert from 'node:assert/strict';
import test from 'node:test';
import { addTrouble, dropTroubles, failingLines, firstTrouble, proof, settleTroubles } from '../../scripts/agent-room/trouble.mjs';
import { RoomSession } from '../../scripts/agent-room/session.mjs';
import { fakeRunTurn, json, part, runTeam, tempRoom, testSettings } from './helpers.mjs';

const LIMIT = { type: 'result', is_error: true, result: 'You\'ve hit your usage limit' };
const RED = 'node -e "console.log(\'not ok 1 - adds\'); process.exit(1)"';
const kinds = session => session.state.troubles.map(t => [t.kind, t.task ?? null, t.agent ?? null]);
const wait = async until => { for (let i = 0; i < 400 && !until(); i++) await new Promise(resolve => setTimeout(resolve, 25)); };

// One AI at work (Claude; Codex plans and decides), from the approved plan on. Answers that a test does not give are good ones.
async function solo(answers, { tasks = [{ title: 'One', assignee: 'claude', description: 'a' }], reviewer = null, ...body } = {}) {
  const { dataDir, buildsRoot } = tempRoom();
  let n = 0;
  const good = { plan: () => ({ text: json({ tasks }) }), build: () => ({ text: 'ok', files: { [`f${++n}.txt`]: 'x' } }), review: () => ({ text: json({ verdict: 'ok' }) }), reassign: () => ({ text: json({ action: 'skip' }) }), finish: () => ({ text: 'Done.' }) };
  const runTurn = fakeRunTurn(c => ({ ...good, ...answers })[c.stage](c));
  const session = RoomSession.create({ dataDir, settings: testSettings(buildsRoot), runTurn }, { project: 'app', task: 't', roles: { orchestrator: 'codex', coders: ['claude'], reviewer }, ...body });
  await session.kick();
  if (session.state.stage === 'gate-plan') await session.gate({ gate: 'plan', decision: 'approve' });
  return session;
}

test('the first problem that was never solved is the step that broke', () => {
  const state = { plan: { tasks: [{ id: 1 }, { id: 2 }, { id: 3 }] } };
  addTrouble(state, { kind: 'checks', task: 1, agent: 'codex', why: 'red', run: 1 });
  settleTroubles(state, 1);
  addTrouble(state, { kind: 'checks', task: 2, agent: 'agy', why: 'red', run: 3 });
  addTrouble(state, { kind: 'limit', agent: 'codex', why: 'at its limit' });
  addTrouble(state, { kind: 'checks', task: 2, agent: 'agy', why: 'red again', run: 4 });
  addTrouble(state, { kind: 'skipped', task: 2, agent: 'agy', why: 'failed twice' });
  assert.equal(firstTrouble(state).run, 3);
  assert.deepEqual(state.troubles.map(t => t.n), [1, 2, 3, 4, 5]);
  dropTroubles(state, [2]);
  assert.equal(firstTrouble(state).kind, 'limit', 'a limit counts only when nothing else went wrong');
  assert.equal(firstTrouble({}), null, 'a session from before this has none');
});

test('a problem ends with the step it stood in the way of, or with its task', () => {
  const state = { plan: { tasks: [{ id: 1, status: 'pending' }] } };
  addTrouble(state, { kind: 'timeout', task: 1, why: 'slow' });
  addTrouble(state, { kind: 'checks', task: 1, why: 'red' });
  settleTroubles(state, 1, ['turn', 'timeout']);
  assert.equal(firstTrouble(state).kind, 'checks');
  state.plan.tasks[0].status = 'done';
  assert.equal(firstTrouble(state), null);
  for (let i = 0; i < 80; i++) addTrouble(state, { kind: 'limit', agent: i % 2 ? 'codex' : 'claude', why: 'x'.repeat(5000) });
  assert.equal(state.troubles.length, 60);
  assert.equal(state.troubles.at(-1).n, 82);
  assert.ok(state.troubles.at(-1).why.length <= 1500);
  addTrouble(state, { kind: 'limit', agent: 'codex', why: 'again' });
  assert.equal(state.troubles.at(-1).n, 82, 'one long wait is one problem');
});

test('the proof holds the failing lines and the files behind them, with who wrote them', () => {
  const files = { 'src/scene/scene.test.js': "import { planets } from '../shared/planets.js';\nimport { size } from './size';\n", 'src/shared/planets.js': 'export const planets = [{ radius: 4 }];\n', 'src/scene/size.ts': '', 'src/other.js': '' };
  const { lines, files: found } = proof({ output: 'ok 1 - loads\nnot fine\nx\ny\nnot ok 2 - draws every planet\n  error: radius is NaN\n  at src/scene/scene.test.js:8:3\n',
    read: path => files[path] ?? null, writerOf: path => (path.startsWith('src/shared') ? 1 : 2) });
  assert.ok(lines.includes('  error: radius is NaN'));
  assert.ok(!lines.includes('ok 1 - loads'));
  assert.deepEqual(found.map(f => [f.path, f.task]), [['src/scene/scene.test.js', 2], ['src/shared/planets.js', 1], ['src/scene/size.ts', 2]]);
});

test('the counts of a Node test run do not bury what went wrong', () => {
  const counts = ['tests 1', 'suites 0', 'pass 0', 'fail 1', 'duration_ms 12.5'];
  assert.deepEqual(failingLines(['✖ has a size', ...counts.map(c => `ℹ ${c}`), ...counts.map(c => `# ${c}`), '  radius is NaN', 'fail 1 of my own'].join('\n')), ['✖ has a size', '  radius is NaN', 'fail 1 of my own']);
});

test('the mistake can be two imports away from the test that failed', () => {
  const files = { 'a.test.js': "import './index.js';", 'index.js': "import { size } from './shared.js';\nimport './a.test.js';", 'shared.js': 'export const radius = 4;' };
  const { files: found } = proof({ output: 'Error at a.test.js:1:1', read: path => files[path] ?? null, writerOf: () => null });
  assert.deepEqual(found.map(f => f.path), ['a.test.js', 'index.js', 'shared.js']);
});

test('Windows paths, file addresses, colours and Python imports are read; a file outside the project never is', () => {
  const root = 'D:\\my builds\\app';
  const asked = [];
  const files = { 'src/a.test.js': '', 'src/b.js': '', 'tests/test_x.py': 'from pkg.core import go\n', 'pkg/core.py': '' };
  const output = `\x1b[31mError: boom\x1b[0m\n    at Object.<anonymous> (D:\\my builds\\app\\src\\a.test.js:3:1)\n    at file:///D:/my%20builds/app/src/b.js:9:2\n    at C:\\Users\\someone\\secret.js:1:1\n    at ../../outside.js:1:1\n  File "tests\\test_x.py", line 3`;
  const { lines, files: found } = proof({ output, roots: [root], writerOf: () => null, read: path => { asked.push(path); return files[path] ?? null; } });
  assert.deepEqual(found.map(f => f.path), ['src/a.test.js', 'src/b.js', 'tests/test_x.py', 'pkg/core.py']);
  assert.ok(asked.every(path => !path.includes('..') && !path.includes(':')), asked.join(' '));
  assert.equal(lines[0], 'Error: boom');
  assert.doesNotMatch(lines.join('\n'), /my builds/, 'the folder of this PC is not part of the proof');
});

test('the proof stays small: eight files, and of a long one the part around the line that failed', () => {
  const long = Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join('\n');
  const names = Array.from({ length: 12 }, (_, i) => `f${i}.js`);
  const many = proof({ output: `Error\n${names.join('\n')}`, read: () => 'x', writerOf: () => null });
  assert.equal(many.files.length, 8);
  const { files } = proof({ output: 'Error at big.js:2000:1\nother.js', read: () => long, writerOf: () => null });
  assert.ok(files.reduce((sum, f) => sum + f.text.length, 0) <= 12_000);
  assert.ok(files[0].text.includes('line 2000\n'));
  assert.equal(files[0].text.split('\n')[0], `line ${files[0].from}`);
});

test('one very long line neither holds up the room nor fills the card', () => {
  const data = 'QUJD+0h/'.repeat(10_000);
  const started = performance.now();
  const { lines, files } = proof({ output: `${data} Error: too big at src/a.js:3:1 ${data}`, read: path => (path === 'src/a.js' ? 'x' : null), writerOf: () => null });
  assert.ok(performance.now() - started < 1000, `${Math.round(performance.now() - started)} ms`);
  assert.deepEqual(files.map(f => f.path), ['src/a.js']);
  assert.equal(lines.length, 1);
  assert.ok(lines[0].length <= 500 && lines[0].includes('Error: too big at src/a.js:3:1'));
});

test('failing lines come with what stands around them; without any the end of the output is shown', () => {
  const output = ['1', '2', '3', 'AssertionError: no', '5', '6', '7', '0 errors', '9'].join('\n');
  assert.deepEqual(failingLines(output), ['2', '3', 'AssertionError: no', '5', '6']);
  assert.deepEqual(failingLines('a\nb\nc', 2), ['b', 'c']);
  assert.equal(failingLines(Array.from({ length: 500 }, () => 'error').join('\n')).length, 30);
  assert.deepEqual(failingLines(''), []);
});

test('red checks, no changes, a refused review and a skipped task', async () => {
  const red = await solo({}, { check: RED });
  assert.deepEqual(kinds(red), [['checks', 1, 'claude'], ['checks', 1, 'claude'], ['skipped', 1, 'claude']]);
  const [first] = red.state.troubles;
  assert.equal(first.run, 1);
  assert.match(first.why, /^the checks failed/);
  assert.equal(first.why, `the checks failed (${RED})`, 'the output is in the check\'s log');
  assert.ok(first.commit && first.base && first.commit !== first.base);
  assert.equal(firstTrouble(red.state), first);

  const empty = await solo({ build: () => ({ text: 'nothing to do' }) });
  assert.deepEqual(kinds(empty).slice(0, 1), [['empty', 1, 'claude']]);

  const refused = await solo({ review: () => ({ text: json({ verdict: 'changes', notes: 'no tests' }) }) }, { reviewer: 'agy' });
  assert.deepEqual(kinds(refused).slice(0, 1), [['review', 1, 'claude']]);
  assert.equal(refused.state.troubles[0].why, 'no tests');
});

test('an AI that failed twice, one that was too slow, one that ran a refused command, one at its limit, and a plan nobody can read', async () => {
  const one = async (answer, expected) => {
    const session = await solo({ build: answer });
    assert.deepEqual(kinds(session), [[expected, 1, 'claude']]);
    assert.ok(session.state.pause);
    session.stop();
  };
  await one(() => ({ ok: false }), 'turn');
  await one(() => ({ ok: false, timedOut: true }), 'timeout');
  await one(({ emit }) => { emit(LIMIT); return { ok: false }; }, 'limit');
  await one(({ emit }) => { emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git push --force' } }] } }); return { aborted: true }; }, 'guard');
  const plan = await solo({ plan: () => ({ text: 'no json' }) });
  assert.deepEqual(kinds(plan), [['turn', null, 'codex']]);
  plan.stop();
});

test('what worked in the end is no problem any more', async () => {
  let tries = 0;
  const later = await solo({ build: () => (++tries < 3 ? { ok: false } : { text: 'ok', files: { 'a.txt': 'x' } }) });
  assert.equal(later.state.pause.reason, 'Claude failed twice.');
  await later.resume({ action: 'retry' });
  assert.equal(later.state.stage, 'gate-result');
  assert.equal(firstTrouble(later.state), null);
});

test('red checks before a refactor, and a bug fix whose first task must be red', async () => {
  const baseline = await solo({}, { template: 'refactor', check: RED });
  assert.deepEqual(kinds(baseline), [['baseline', null, null]]);
  assert.equal(baseline.state.troubles[0].run, 1);
  const bugfix = await solo({}, { template: 'bugfix', check: 'node -e "process.exit(require(\'fs\').existsSync(\'f2.txt\') ? 0 : 1)"',
    tasks: [{ title: 'Test', assignee: 'claude', description: 'a' }, { title: 'Fix', assignee: 'claude', description: 'b' }] });
  assert.equal(bugfix.state.stage, 'gate-result');
  assert.deepEqual(bugfix.state.troubles ?? [], []);
});

test('the owner\'s no is the last word, and going back forgets the problems of the work that is done again', async () => {
  const said = await solo({});
  await said.gate({ gate: 'result', decision: 'reject' });
  assert.deepEqual(kinds(said), [['owner', null, null]]);

  const back = await solo({}, { check: RED });
  assert.equal(back.state.stage, 'gate-result');
  back.state.check = null;
  await back.rewind({ to: 'task', task: 1 });
  assert.deepEqual(back.state.troubles, []);
});

test('in a team: files outside the part, a refused second look, red checks in the copy and a conflict', { timeout: 60_000 }, async () => {
  let round = 0;
  const strays = await runTeam([part('A', 'claude', ['a/'])], () => (++round === 1 ? { text: 'ok', files: { 'a/x.txt': 'x', 'b/y.txt': 'y' } } : { text: 'ok', files: { 'a/x.txt': 'x2' } }));
  assert.deepEqual(kinds(strays.session), [['strays', 1, 'claude']]);
  assert.deepEqual(strays.session.state.troubles[0].files, ['b/y.txt']);
  assert.equal(firstTrouble(strays.session.state), null, 'the part was accepted');

  let looks = 0;
  const look = await runTeam([part('A', 'claude', ['a/'])], () => ({ text: 'ok', files: { 'a/x.txt': String(++round) } }), { look: () => (++looks === 1 ? { verdict: 'changes', notes: 'wrong name' } : { verdict: 'ok' }) });
  assert.deepEqual(kinds(look.session), [['look', 1, 'claude']]);

  const red = await runTeam([part('A', 'claude', ['a/'])], () => ({ text: 'ok', files: { 'a/x.txt': String(++round) } }), { check: RED });
  assert.equal(red.session.state.pause.kind, 'stuck');
  assert.deepEqual([...new Set(kinds(red.session).map(k => k[0]))], ['checks']);
  assert.equal(firstTrouble(red.session.state).run, 1);
  await red.session.stop();
});

test('in a team: a conflict nobody solved is noted once, and the same work done again ends it', { timeout: 60_000 }, async () => {
  let second = 0;
  const { session } = await runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'])], async (c, id, run) => {
    if (id === 1) return { text: 'ok', files: { 'a/x.txt': 'from A' } };
    if (++second === 1) await wait(() => run.session.state.plan.tasks[0].status === 'done');
    return { text: 'ok', files: second === 1 ? { 'a/x.txt': 'from B' } : { 'b/y.txt': 'y' } };
  }, { change: s => { s.state.plan.tasks[1].owns = ['a', 'b']; } });
  assert.deepEqual(kinds(session), [['conflict', 2, 'codex']]);
  assert.equal(session.state.stage, 'gate-result');
  assert.equal(firstTrouble(session.state), null);
});

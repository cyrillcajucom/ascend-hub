import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validatePlan } from '../../scripts/agent-room/parse.mjs';
import { cleanOwns, outside } from '../../scripts/agent-room/parts.mjs';
import { changedFiles, commitAll, createProject, headCommit, restoreFiles } from '../../scripts/agent-room/project.mjs';
import { RoomSession } from '../../scripts/agent-room/session.mjs';
import { fakeRunTurn, json, tempRoom, testSettings } from './helpers.mjs';

const part = (title, assignee, owns, extra = {}) => ({ title, assignee, description: 'd', owns, ...extra });
const team = tasks => validatePlan({ tasks }, ['codex', 'claude', 'agy'], [], [], { team: true });

test('two parts that can run together never own the same file', () => {
  assert.match(team([part('UI', 'claude', ['src/ui/']), part('3D', 'agy', ['src/ui/scene.js'])]).error, /Tasks 1 and 2 .*src\/ui\/scene\.js/);
  assert.match(team([part('UI', 'claude', ['SRC/ui/']), part('3D', 'agy', ['src/UI/'])]).error, /Tasks 1 and 2/, 'Windows ignores case');
  assert.match(team([part('UI', 'claude', ['src/ui/']), part('Rest', 'agy', ['.'])]).error, /Tasks 1 and 2/);
  assert.ok(team([part('UI', 'claude', ['src/ui/']), part('Join', 'codex', ['.'], { after: [1] })]).ok, 'one after the other is fine');
  assert.ok(team([part('A', 'claude', ['src/ui/']), part('B', 'agy', ['src/ui-kit/'])]).ok, 'a similar name is another folder');
  assert.ok(team([part('A', 'claude', ['a/']), part('B', 'agy', ['b/'], { after: [1] }), part('C', 'codex', ['a/'], { after: [2] })]).ok, '3 waits for 1 through 2');
});

test('shared files belong only to a part that runs alone', () => {
  assert.match(team([part('A', 'claude', ['a/', 'package.json']), part('B', 'agy', ['b/'])]).error, /package\.json/);
  assert.ok(team([part('Connections', 'codex', ['package.json', 'src/shared/']), part('B', 'agy', ['b/'], { after: [1] })]).ok);
});

test('owned paths stay inside the project', () => {
  for (const bad of ['../x', 'a/../../x', 'C:\\x', '/etc', '\\\\server\\x', '.git/', '.GIT', '.ascend/x', 'src/*.js', '', ' ', 5, 'x'.repeat(201)]) assert.equal(cleanOwns([bad]).ok, false, String(bad));
  for (const bad of [[], 'src/', null, Array(13).fill('a')]) assert.equal(cleanOwns(bad).ok, false);
  assert.deepEqual(cleanOwns(['./src\\ui/', 'src/ui/', 'app/[id]/page.tsx']).value, ['src/ui', 'app/[id]/page.tsx']);
  assert.deepEqual(cleanOwns(['./']).value, ['.']);
});

test('a team needs owned files for every part and never races; other sessions stay as they are', () => {
  assert.match(team([{ title: 'A', assignee: 'claude', description: 'd' }]).error, /Task 1 .*owns/);
  assert.equal(team([part('A', 'claude', ['a/'], { race: true })]).value.tasks[0].race, undefined);
  assert.deepEqual(team([part('A', 'claude', ['a/'])]).value.tasks[0].owns, ['a']);
  const plain = validatePlan({ tasks: [part('A', 'claude', ['a/'], { race: true })] }, ['claude', 'codex']);
  assert.deepEqual([plain.value.tasks[0].race, plain.value.tasks[0].owns], [true, undefined]);
});

test('a part may wait for earlier parts, and only for earlier ones', () => {
  const tasks = [part('A', 'claude', ['a/']), part('B', 'codex', ['b/']), part('C', 'claude', ['c/'], { after: [1, 2, 2] })];
  assert.deepEqual(team(tasks).value.tasks.map(t => t.after), [undefined, undefined, [1, 2]]);
  assert.match(team([part('A', 'claude', ['a/'], { after: [2] }), part('B', 'codex', ['b/'])]).error, /Task 1 after/);
  assert.match(team([part('A', 'claude', ['a/'], { after: [1] })]).error, /Task 1 after/);
});

function project() {
  const dir = join(mkdtempSync(join(tmpdir(), 'ascend-parts-')), 'p');
  createProject(dir);
  mkdirSync(join(dir, 'src/data'), { recursive: true });
  mkdirSync(join(dir, 'src/ui'), { recursive: true });
  for (const f of ['src/data/a.js', 'src/data/b.js', 'src/ui/x.js']) writeFileSync(join(dir, f), `${f}\nline\nline\nline\n`);
  commitAll(dir, 'files');
  return { dir, base: headCommit(dir) };
}

test('a moved file counts at both its old and its new place, committed or not', () => {
  const { dir, base } = project();
  renameSync(join(dir, 'src/data/a.js'), join(dir, 'src/ui/a.js'));
  assert.deepEqual(outside(changedFiles(dir, base), ['src/ui']), ['src/data/a.js']);
  commitAll(dir, 'moved');
  writeFileSync(join(dir, 'süß name.txt'), 'x');
  assert.deepEqual(changedFiles(dir, base).sort(), ['src/data/a.js', 'src/ui/a.js', 'süß name.txt'].sort());
  assert.deepEqual(outside(['SRC/UI/new.js', 'src/ui'], ['src/ui']), []);
});

test('files outside a part go back to how they were', () => {
  const { dir, base } = project();
  rmSync(join(dir, 'src/data/a.js'));
  writeFileSync(join(dir, 'src/data/b.js'), 'changed');
  commitAll(dir, 'the agent committed itself');
  writeFileSync(join(dir, 'new [1].txt'), 'new');
  writeFileSync(join(dir, 'src/ui/x.js'), 'kept');
  restoreFiles(dir, base, ['src/data/a.js', 'src/data/b.js', 'new [1].txt']);
  assert.match(readFileSync(join(dir, 'src/data/a.js'), 'utf8'), /^src\/data\/a\.js/);
  assert.match(readFileSync(join(dir, 'src/data/b.js'), 'utf8'), /^src\/data\/b\.js/);
  assert.equal(existsSync(join(dir, 'new [1].txt')), false);
  assert.deepEqual(changedFiles(dir, base), ['src/ui/x.js']);
});

const ROLES = { orchestrator: 'agy', coders: ['claude', 'codex'], reviewer: null };
function start(body, plan) {
  const { dataDir, buildsRoot } = tempRoom();
  const calls = [];
  const session = RoomSession.create({ dataDir, settings: testSettings(buildsRoot), runTurn: fakeRunTurn(() => ({ text: json(plan ?? {}) }), calls) },
    { project: 'parts', task: 't', roles: ROLES, check: 'x', ...body });
  return { session, calls };
}

test('a team session is chosen at the start; an old parallel session is one too', () => {
  assert.deepEqual(start({ team: true }).session.state.team, { size: null });
  assert.deepEqual(start({ team: { size: 4 } }).session.state.team, { size: 4 });
  assert.deepEqual(start({ parallel: true }).session.state.team, { size: null });
  assert.equal(start({ parallel: true, template: 'bugfix' }).session.state.team, null);
  assert.equal(start({}).session.state.team, null);
  for (const team of [{ size: 1 }, { size: 7 }, { size: 2.5 }, 'yes', 3]) assert.throws(() => start({ team }), /TEAM_INVALID/, JSON.stringify(team));
  assert.throws(() => start({ team: true, template: 'bugfix' }), /TEAM_NOT_HERE/);
});

test('the team plan is asked for with owned files, and the owner\'s own version is checked the same way', async () => {
  const good = [part('Connections', 'codex', ['src/shared/', 'package.json']), part('UI', 'claude', ['src/ui/'], { after: [1] }), part('3D', 'codex', ['src/scene/'], { after: [1] })];
  const { session, calls } = start({ team: true }, { tasks: good });
  await session.kick();
  assert.match(calls[0].prompt, /"owns"/);
  assert.match(calls[0].prompt, /Connections/);
  // A part that only looks is refused later, so the leader must not plan one.
  assert.match(calls[0].prompt, /When the parts share nothing, leave Connections out/);
  assert.match(calls[0].prompt, /When nothing has to be connected, leave Join out/);
  assert.match(calls[0].prompt, /Every part must change files/);
  assert.equal(session.state.stage, 'gate-plan');
  assert.deepEqual(session.state.plan.tasks.map(t => t.owns), [['src/shared', 'package.json'], ['src/ui'], ['src/scene']]);
  assert.throws(() => session.gate({ gate: 'plan', decision: 'approve', plan: { tasks: [good[0], good[1], { ...good[2], owns: ['src/ui/scene.js'] }] } }), /PLAN_INVALID.*Tasks 2 and 3/);
  assert.match(session.prompt('build', 'claude', { task: session.state.plan.tasks[1] }), /You own only: src\/ui\b[^]*Codex owns src\/scene/);
});

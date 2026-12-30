import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { attention } from '../../scripts/agent-room/attention.mjs';
import { RoomSession } from '../../scripts/agent-room/session.mjs';
import { fakeRunTurn, json, tempRoom, testSettings } from './helpers.mjs';

const git = (dir, ...args) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' });
const ROLES = { orchestrator: 'codex', coders: ['claude'], reviewer: null };
const PLAN = { tasks: [{ title: 'Greet', assignee: 'claude', description: 'Make app.js say good' }] };
const respond = ({ stage }) => ({ plan: { text: json(PLAN) }, build: { text: 'ok', files: { 'app.js': 'good\n' } }, finish: { text: '# Summary\napp.js now says good.' } })[stage];

// A repo with a local bare "origin", and a stand-in for gh that records its arguments and prints a PR link.
function setup({ origin = true } = {}) {
  const { dataDir, buildsRoot } = tempRoom();
  const base = join(dataDir, '..');
  const repo = join(base, 'myrepo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'app.js'), 'hello\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  if (origin) {
    git(base, 'init', '-q', '--bare', 'origin.git');
    git(repo, 'remote', 'add', 'origin', join(base, 'origin.git'));
  }
  const ghLog = join(base, 'gh-args.json');
  const fakeGh = join(base, 'fake-gh.mjs');
  writeFileSync(fakeGh, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(ghLog)}, JSON.stringify(process.argv.slice(2)));\nconsole.log('https://github.com/me/myrepo/pull/7');\n`);
  const settings = { ...testSettings(buildsRoot), debateFolders: [repo], gh: { command: process.execPath, prefixArgs: [fakeGh] } };
  return { repo, base, ghLog, opts: { dataDir, settings, runTurn: fakeRunTurn(respond) } };
}

async function toResult(ctx) {
  const session = RoomSession.create(ctx.opts, { project: 'greet', task: 'Make the greeting say good\nMore detail here.', roles: ROLES, repo: ctx.repo });
  await session.kick();
  await session.gate({ gate: 'plan', decision: 'approve' });
  assert.equal(session.state.stage, 'gate-result');
  return session;
}

test('the result gate can push the branch and open a pull request with the summary as its body', async () => {
  const ctx = setup();
  const session = await toResult(ctx);
  const { branch } = session.state.repo;
  assert.deepEqual(attention(session.state, session.transcript).decisions, ['merge', 'accept', 'reject'], 'voice gates never offer a push');
  await session.gate({ gate: 'result', decision: 'pr' });

  assert.equal(session.state.stage, 'done');
  assert.equal(session.state.repo.prUrl, 'https://github.com/me/myrepo/pull/7');
  assert.ok(git(join(ctx.base, 'origin.git'), 'branch', '--list', branch).stdout.trim(), 'the branch is pushed');
  const args = JSON.parse(readFileSync(ctx.ghLog, 'utf8'));
  assert.deepEqual(args.slice(0, 6), ['pr', 'create', '--base', 'main', '--head', branch]);
  assert.equal(args[args.indexOf('--title') + 1], 'Make the greeting say good');
  assert.match(args[args.indexOf('--body') + 1], /app\.js now says good/);
  assert.equal(existsSync(session.state.projectDir), false, 'the worktree goes');
  assert.ok(git(ctx.repo, 'branch', '--list', branch).stdout.trim(), 'the branch stays');
  assert.match(session.transcript.at(-1).text, /pull request.*pull\/7/);
});

test('a pull request that cannot be opened keeps the gate open', async () => {
  const ctx = setup({ origin: false });
  const session = await toResult(ctx);
  assert.throws(() => session.gate({ gate: 'result', decision: 'pr' }), /PR_FAILED.*origin/);
  assert.equal(session.state.stage, 'gate-result');
  assert.ok(existsSync(session.state.projectDir));
});

// Windows does not remove the folder of a program that still runs, for example a development server.
test('a program that still runs in the copy does not undo a merge: the folder goes at the next start', { skip: process.platform !== 'win32' }, async () => {
  const ctx = setup();
  const session = await toResult(ctx);
  const stopped = RoomSession.create(ctx.opts, { project: 'left', task: 't', roles: ROLES, repo: ctx.repo });
  await stopped.stop();
  writeFileSync(join(stopped.state.projectDir, 'app.js'), 'by hand\n');
  const { projectDir } = session.state;
  const programs = await Promise.all([projectDir, stopped.state.projectDir].map(async cwd => {
    const program = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd });
    await new Promise(resolve => { program.stdout.once('data', resolve); });
    return program;
  }));
  const { startRoomServer } = await import('../../scripts/agent-room/server.mjs');
  const start = () => startRoomServer({ ...ctx.opts, probe: async () => ({ state: 'ready' }), port: 0 });
  const save = room => fetch(`http://127.0.0.1:${room.port}/worktrees/clean`, { method: 'POST', headers: { authorization: `Bearer ${room.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ id: stopped.state.id, how: 'save' }) });
  try {
    await session.gate({ gate: 'result', decision: 'merge' });
    assert.equal(session.state.stage, 'done');
    assert.equal(readFileSync(join(ctx.repo, 'app.js'), 'utf8').replace('\r', ''), 'good\n');
    assert.ok(existsSync(projectDir));
    assert.ok(session.transcript.some(m => m.from === 'room' && /still uses the folder/.test(m.text)));
    // A leftover folder: the work is saved, and the folder can be cleared later.
    const room = await start();
    const refused = await save(room);
    assert.deepEqual([refused.status, (await refused.json()).error], [409, 'FOLDER_HELD']);
    await room.close();
  } finally {
    for (const program of programs) {
      program.kill();
      await new Promise(resolve => { program.once('exit', resolve); });
    }
  }
  const room = await start();
  try {
    assert.equal(existsSync(projectDir), false);
    assert.equal((await save(room)).status, 200);
    assert.equal(existsSync(stopped.state.projectDir), false);
    assert.equal(git(ctx.repo, 'show', `${stopped.state.repo.branch}:app.js`).stdout, 'by hand\n');
  } finally {
    await room.close();
  }
});

test('one leftover folder at a time: what is not saved is told, and it is saved on the branch or thrown away', async () => {
  const { startRoomServer } = await import('../../scripts/agent-room/server.mjs');
  const ctx = setup();
  const other = join(ctx.repo, '..', 'other');
  mkdirSync(other);
  git(other, 'init', '-q', '-b', 'main');
  writeFileSync(join(other, 'b.txt'), 'b\n');
  git(other, 'add', '-A');
  git(other, 'commit', '-q', '-m', 'init');
  ctx.opts.settings.debateFolders.push(other);
  const stop = async more => { const s = RoomSession.create(ctx.opts, { task: 'Greet them', roles: ROLES, repo: ctx.repo, ...more }); await s.stop(); return s.state; };
  const kept = await stop({ project: 'kept', extraRepos: [other] });
  const thrown = await stop({ project: 'thrown' });
  writeFileSync(join(kept.projectDir, 'app.js'), 'by hand\n');
  writeFileSync(join(kept.extraRepos[0].worktree, 'new ü.txt'), 'new\n');
  const room = await startRoomServer({ ...ctx.opts, probe: async () => ({ state: 'ready' }), port: 0 });
  try {
    const call = async (method, path, body) => { const res = await fetch(`http://127.0.0.1:${room.port}${path}`, { method, headers: { authorization: `Bearer ${room.token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: res.status, ...await res.json() }; };
    const listed = (await call('GET', '/worktrees')).worktrees;
    assert.deepEqual(listed.map(w => [w.project, w.title, w.commits, w.unsaved]), [['kept', 'Greet them', 0, ['app.js', 'other/new ü.txt']], ['thrown', 'Greet them', 0, []]]);
    for (const wrong of [{ id: 'x', how: 'save' }, { id: kept.id, how: 'all' }, { id: kept.id }]) assert.equal((await call('POST', '/worktrees/clean', wrong)).status, 400, JSON.stringify(wrong));
    assert.ok(existsSync(kept.projectDir));
    assert.deepEqual((await call('POST', '/worktrees/clean', { id: kept.id, how: 'save' })).removed.map(w => w.id), [kept.id]);
    assert.equal(git(ctx.repo, 'show', `${kept.repo.branch}:app.js`).stdout, 'by hand\n');
    assert.equal(git(other, 'show', `${kept.repo.branch}:new ü.txt`).stdout, 'new\n');
    assert.deepEqual([kept.projectDir, kept.extraRepos[0].worktree, thrown.projectDir].map(existsSync), [false, false, true]);
    await call('POST', '/worktrees/clean', { id: thrown.id, how: 'drop' });
    assert.deepEqual([existsSync(thrown.projectDir), git(ctx.repo, 'branch', '--list', thrown.repo.branch).stdout.trim()], [false, '']);
    assert.deepEqual((await call('GET', '/worktrees')).worktrees, []);
    assert.equal(readFileSync(join(ctx.repo, 'app.js'), 'utf8').replace('\r', ''), 'hello\n', 'your own copy is as it was');
  } finally {
    await room.close();
  }
});

test('stopped repo sessions list their leftover worktrees, and cleaning removes them but keeps the branches', async () => {
  const { startRoomServer } = await import('../../scripts/agent-room/server.mjs');
  const ctx = setup();
  const stopped = RoomSession.create(ctx.opts, { project: 'greet', task: 't', roles: ROLES, repo: ctx.repo });
  await stopped.stop();
  const { projectDir, repo: { branch } } = stopped.state;
  assert.ok(existsSync(projectDir));
  const room = await startRoomServer({ ...ctx.opts, probe: async () => ({ state: 'ready' }), port: 0 });
  try {
    const call = (method, path) => fetch(`http://127.0.0.1:${room.port}${path}`, { method, headers: { authorization: `Bearer ${room.token}` } });
    const listed = (await (await call('GET', '/worktrees')).json()).worktrees;
    assert.deepEqual(listed.map(w => [w.project, w.branch, w.dir]), [['greet', branch, projectDir]]);
    const removed = (await (await call('POST', '/worktrees/clean')).json()).removed;
    assert.equal(removed.length, 1);
    assert.equal(existsSync(projectDir), false);
    assert.ok(git(ctx.repo, 'branch', '--list', branch).stdout.trim(), 'committed work stays on its branch');
    assert.deepEqual((await (await call('GET', '/worktrees')).json()).worktrees, []);
  } finally {
    await room.close();
  }
});

test('project memory becomes a pull request that adds or replaces the room section of AGENTS.md', async () => {
  const { withMemorySection, writeMemory } = await import('../../scripts/agent-room/memory.mjs');
  const once = withMemorySection('# Rules\r\n\r\nBe kind.\r\n', ['Use node --test']);
  assert.match(once, /^# Rules\r\n\r\nBe kind\.\r\n\r\n<!-- agent-room-memory:start -->\r\n/, 'keeps the file and its line endings');
  const twice = withMemorySection(once, ['Never edit dist/']);
  assert.equal((twice.match(/agent-room-memory:start/g) ?? []).length, 1, 'a later PR replaces the section');
  assert.match(twice, /- Never edit dist\//);
  assert.doesNotMatch(twice, /Use node --test/);

  const { startRoomServer } = await import('../../scripts/agent-room/server.mjs');
  const ctx = setup();
  const room = await startRoomServer({ ...ctx.opts, probe: async () => ({ state: 'ready' }), port: 0 });
  try {
    const pr = () => fetch(`http://127.0.0.1:${room.port}/memory/pr`, { method: 'POST', headers: { authorization: `Bearer ${room.token}` }, body: JSON.stringify({ repo: ctx.repo }) });
    assert.equal((await (await pr()).json()).error, 'MEMORY_EMPTY');
    writeMemory(ctx.opts.dataDir, 'myrepo', ['Use node --test']);
    const made = await (await pr()).json();
    assert.equal(made.url, 'https://github.com/me/myrepo/pull/7');
    assert.equal(made.created, true);
    assert.match(git(join(ctx.base, 'origin.git'), 'show', `${made.branch}:AGENTS.md`).stdout, /- Use node --test/);
    const args = JSON.parse(readFileSync(ctx.ghLog, 'utf8'));
    assert.deepEqual(args.slice(0, 6), ['pr', 'create', '--base', 'main', '--head', made.branch]);
    assert.equal(git(ctx.repo, 'status', '--porcelain').stdout, '', "the owner's checkout is untouched");
    assert.equal(existsSync(join(ctx.opts.settings.buildsRoot, 'worktrees', `myrepo-memory-${made.branch.split('-').at(-1)}`)), false, 'the worktree goes');
    const outside = await fetch(`http://127.0.0.1:${room.port}/memory/pr`, { method: 'POST', headers: { authorization: `Bearer ${room.token}` }, body: JSON.stringify({ repo: 'C:\Windows' }) });
    assert.equal((await outside.json()).error, 'REPO_INVALID');
  } finally {
    await room.close();
  }
});

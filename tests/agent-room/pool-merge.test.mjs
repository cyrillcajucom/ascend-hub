import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { part, runTeam } from './helpers.mjs';

const git = (dir, ...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' }).stdout.trim();
const said = session => session.transcript.map(m => m.text).join('\n');
const tasksOf = session => session.state.plan.tasks;
const has = (session, file) => existsSync(join(session.state.projectDir, file));
const until = async test => { for (let i = 0; i < 400 && !test(); i++) await new Promise(r => setTimeout(r, 25)); assert.ok(test(), 'waited too long'); };
const node = code => `node -e "const fs = require('fs'); ${code}"`;
// Red while any bad.txt exists in a part's folder.
const CHECK = node("process.exit(['a', 'b'].some(d => fs.existsSync(d + '/bad.txt')) ? 1 : 0)");

// Holds the parts it is given until open() is called.
function gate() {
  let open;
  const held = new Promise(resolve => { open = resolve; });
  return { held, open };
}

test('checks that fail only after merging undo that merge, and the part goes on from the newest code', { timeout: 60_000 }, async () => {
  const { held, open } = gate();
  let tries = 0;
  const { session, builds } = await runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'])], async (c, id) => {
    if (id === 1) { setTimeout(open, 1500); return { text: 'ok', files: { 'a/x.txt': 'a' } }; }
    await held;
    if (++tries === 2) assert.ok(existsSync(join(c.cwd, 'a/x.txt')) && existsSync(join(c.cwd, 'b/one.txt')), 'the newest code with its own work on top');
    return { text: 'ok', files: { 'b/one.txt': 'x', 'b/two.txt': tries === 2 ? 'fits' : 'clashes' } };
  }, { check: node("process.exit(fs.existsSync('a/x.txt') && fs.existsSync('b/two.txt') && fs.readFileSync('b/two.txt', 'utf8') === 'clashes' ? 1 : 0)") });
  assert.equal(session.state.stage, 'gate-result');
  assert.equal(builds.length, 3);
  assert.match(said(session), /Task 2 attempt 1 not accepted: the checks failed after merging/);
  assert.equal(readFileSync(join(session.state.projectDir, 'b/two.txt'), 'utf8'), 'fits');
});

// Parts own different files, so only files the owner allowed, or a plan from before owned files, can still conflict.
const conflict = arbiter => runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'])],
  (c, id) => ({ text: 'ok', files: { 'same.txt': id === 1 ? 'from claude\n' : 'from codex\n' } }),
  { arbiter, change: s => { for (const t of s.state.plan.tasks) delete t.owns; } });

test('a merge conflict gives the part\'s own AI one turn to solve it', { timeout: 60_000 }, async () => {
  const { session, calls } = await conflict(c => {
    assert.match(readFileSync(join(c.cwd, 'same.txt'), 'utf8'), /^<{7} [^]*={7}[^]*>{7} /m);
    return { text: 'kept both', files: { 'same.txt': 'from claude\nfrom codex\n' } };
  });
  const [arbiter] = calls.filter(c => c.stage === 'arbiter');
  assert.deepEqual([arbiter.mode, arbiter.cwd], ['edit', session.state.projectDir]);
  assert.equal(session.state.stage, 'gate-result', 'a plan without owned files still finishes');
  assert.equal(readFileSync(join(session.state.projectDir, 'same.txt'), 'utf8'), 'from claude\nfrom codex\n');
  assert.equal(git(session.state.projectDir, 'status', '--porcelain'), '');
});

test('a conflict that stays unsolved leaves the merged code as it was', { timeout: 60_000 }, async () => {
  const { session } = await conflict(() => ({ text: 'could not' }));
  assert.match(said(session), /attempt 1 not accepted: its changes conflict with work merged before it \(same\.txt\)/);
  assert.doesNotMatch(readFileSync(join(session.state.projectDir, 'same.txt'), 'utf8'), /<{7}/);
});

test('a part whose AI is at its limit moves to a coder with room, and that costs no try', { timeout: 60_000 }, async () => {
  const { session, builds } = await runTeam([part('A', 'claude', ['a/'])], c => {
    if (c.agent !== 'claude') return { text: 'ok', files: { 'a/x.txt': 'x' } };
    c.emit({ type: 'result', is_error: true, result: 'You\'ve hit your session limit' });
    return { ok: false };
  });
  assert.deepEqual(builds.map(b => b.agent), ['claude', 'codex']);
  assert.equal(tasksOf(session)[0].attempts, 0);
  assert.equal(session.state.stage, 'gate-result');
});

test('a coder that has used 90% of a window gives its part to one with room, and the plan is told who has room', { timeout: 60_000 }, async () => {
  const used = { agy: { fiveHour: null, weekly: { usedPercent: 93, resetsAt: null } }, codex: { fiveHour: { usedPercent: 36, resetsAt: null }, weekly: null } };
  const roles = { orchestrator: 'codex', coders: ['agy', 'codex'], reviewer: null };
  const { session, builds, calls } = await runTeam([part('A', 'agy', ['a/'])], () => ({ text: 'ok', files: { 'a/x.txt': 'x' } }), { roles, quotaOf: agent => used[agent] });
  assert.deepEqual(builds.map(b => b.agent), ['codex']);
  assert.match(calls[0].prompt, /Codex 64%[^]*Antigravity 7%|Antigravity 7%[^]*Codex 64%/);
  assert.equal(session.state.stage, 'gate-result');
});

test('when every coder is at its limit the session waits and goes on by itself', { timeout: 60_000 }, async () => {
  let refused = 0;
  const { session } = await runTeam([part('A', 'claude', ['a/'])], c => {
    if (++refused > 2) return { text: 'ok', files: { 'a/x.txt': 'x' } };
    c.emit(c.agent === 'claude' ? { type: 'result', is_error: true, result: 'usage limit reached' } : { type: 'error', message: 'usage limit reached' });
    return { ok: false };
  });
  assert.equal(session.state.pause.kind, 'rate-limit');
  assert.ok(Date.parse(session.state.pause.retryAt) > Date.now());
  for (const agent of Object.keys(session.state.resting)) session.state.resting[agent] = new Date(0).toISOString();
  session.state.pause.retryAt = new Date().toISOString();
  session.scheduleRetry();
  await until(() => session.state.stage === 'gate-result');
});

test('packages that a part installs in its copy are there for the parts after it', { timeout: 60_000 }, async () => {
  const { session } = await runTeam([part('Connections', 'claude', ['package.json']), part('B', 'codex', ['b/'], { after: [1] })], (c, id) => {
    if (id === 1) {
      mkdirSync(join(c.cwd, 'node_modules/thing'), { recursive: true });
      writeFileSync(join(c.cwd, 'node_modules/thing/index.js'), 'x');
      return { text: 'ok', files: { 'package.json': '{}' } };
    }
    assert.ok(existsSync(join(c.cwd, 'node_modules/thing/index.js')));
    return { text: 'ok', files: { 'b/x.txt': 'x' } };
  });
  assert.equal(session.state.stage, 'gate-result');
  assert.ok(has(session, 'node_modules/thing/index.js'), 'removing a copy does not reach into them');
});

test('packages stay with a part whose merge is refused', { timeout: 60_000 }, async () => {
  let round = 0;
  const { session } = await runTeam([part('Connections', 'claude', ['package.json'])], c => {
    if (++round === 1) mkdirSync(join(c.cwd, 'node_modules/thing'), { recursive: true });
    return { text: 'ok', files: { 'package.json': `{ "n": ${round} }` } };
  }, {
    check: node("process.exit(fs.existsSync('node_modules/thing') ? 0 : 1)"),
    change: s => { s.state.roleSets = [{ id: 'security', name: 'Security', prompt: 'p', skills: [] }]; },
    look: c => (/security reviewer/.test(c.prompt) && round === 1 ? { verdict: 'changes', notes: 'escape it' } : { verdict: 'ok' }),
  });
  assert.deepEqual([session.state.stage, round], ['gate-result', 2]);
});

test('a bad command is a failed try of that part only', { timeout: 60_000 }, async () => {
  let turns = 0;
  const { session } = await runTeam([part('A', 'claude', ['a/'])], c => {
    if (++turns > 1) return { text: 'ok', files: { 'a/x.txt': 'x' } };
    c.emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git push --force' } }] } });
    return { aborted: true };
  }, { check: CHECK });
  assert.equal(session.state.stage, 'gate-result');
  assert.equal(tasksOf(session)[0].attempts, 1);
});

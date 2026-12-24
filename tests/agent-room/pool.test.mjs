import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { part, runTeam } from './helpers.mjs';

const git = (dir, ...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' }).stdout.trim();
const tasksOf = session => session.state.plan.tasks;
const copiesLeft = session => [git(session.state.projectDir, 'branch', '--list', 'room/par-*'), git(session.state.projectDir, 'worktree', 'list').split('\n').length];
const node = code => `node -e "const fs = require('fs'); ${code}"`;

// Holds the parts it is given until open() is called.
function gate() {
  let open;
  const held = new Promise(resolve => { open = resolve; });
  return { held, open };
}

test('a part starts as soon as its own needs are merged, while another still works', { timeout: 60_000 }, async () => {
  const order = [];
  const { held, open } = gate();
  const { session, builds } = await runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/']), part('C', 'claude', ['c/'], { after: [1] })], async (c, id) => {
    order.push(id);
    if (id === 2) await held;
    if (id === 3) {
      assert.ok(existsSync(join(c.cwd, 'a/x.txt')), 'it starts from the merged code');
      open(); // with batches this never happens
    }
    return { text: 'ok', files: { [`${'abc'[id - 1]}/x.txt`]: String(id) } };
  });
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(session.state.stage, 'gate-result');
  assert.ok(tasksOf(session).every(t => t.status === 'done' && t.commit && !t.copy));
  assert.ok(builds.every(c => c.cwd !== session.state.projectDir && !existsSync(c.cwd)), 'every part had a copy, and it is gone');
  assert.deepEqual(copiesLeft(session), ['', 1]);
  assert.match(git(session.state.projectDir, 'log', '--format=%s'), /task-2: B\n(?:.*\n)*task-1: A/, 'one commit for each part');
  assert.deepEqual(session.state.working, []);
});

test('no more parts run at once than chosen, and one AI runs twice only when there are more places than AIs', { timeout: 60_000 }, async () => {
  const most = async size => {
    const now = { claude: 0, codex: 0 };
    const top = { claude: 0, codex: 0, all: 0 };
    await runTeam('abcd'.split('').map((f, i) => part(f, i < 3 ? 'claude' : 'codex', [`${f}/`])), async (c, id) => {
      now[c.agent] += 1;
      top[c.agent] = Math.max(top[c.agent], now[c.agent]);
      top.all = Math.max(top.all, now.claude + now.codex);
      await new Promise(r => setTimeout(r, 400));
      now[c.agent] -= 1;
      return { text: 'ok', files: { [`${'abcd'[id - 1]}/x.txt`]: 'x' } };
    }, { team: { size } });
    return top;
  };
  assert.deepEqual(await most(2), { claude: 1, codex: 1, all: 2 });
  assert.deepEqual(await most(4), { claude: 2, codex: 1, all: 3 });
});

test('after two failed tries another AI takes over with the notes and the unfinished work', { timeout: 60_000 }, async () => {
  let n = 0;
  const { session, builds } = await runTeam([part('A', 'claude', ['a/'])], c => {
    if (c.agent === 'codex') assert.equal(readFileSync(join(c.cwd, 'a/x.txt'), 'utf8'), 'claude 2');
    return { text: 'ok', files: { 'a/x.txt': `${c.agent} ${++n}` } };
  }, { check: node("process.exit(fs.readFileSync('a/x.txt', 'utf8').startsWith('codex') ? 0 : 1)") });
  assert.deepEqual(builds.map(b => [b.agent, b.resumed]), [['claude', false], ['claude', true], ['codex', false]]);
  assert.match(builds[2].prompt, /Claude tried this twice/);
  assert.match(builds[2].prompt, /the checks failed/);
  assert.equal(session.state.stage, 'gate-result');
  assert.equal(tasksOf(session)[0].assignee, 'codex');
});

test('when the second AI fails twice too, the owner is asked and nothing is skipped', { timeout: 60_000 }, async () => {
  let green = false;
  let n = 0;
  const { session, builds } = await runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'], { after: [1] })],
    (c, id) => ({ text: 'ok', files: id === 1 ? { 'a/x.txt': String(++n), 'a/bad.txt': green ? '' : 'x' } : { 'b/x.txt': 'x' } }),
    { check: node("process.exit(fs.existsSync('a/bad.txt') && fs.readFileSync('a/bad.txt', 'utf8') ? 1 : 0)") });
  assert.deepEqual(builds.map(b => b.agent), ['claude', 'claude', 'codex', 'codex']);
  assert.deepEqual([session.state.pause.kind, session.state.pause.task], ['stuck', 1]);
  assert.deepEqual(tasksOf(session).map(t => t.status), ['pending', 'pending']);
  green = true;
  await session.resume({ action: 'reassign', agent: 'claude' });
  assert.equal(session.state.stage, 'gate-result');
  assert.equal(tasksOf(session)[0].assignee, 'claude');
});

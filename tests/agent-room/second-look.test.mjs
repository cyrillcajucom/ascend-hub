import assert from 'node:assert/strict';
import test from 'node:test';
import { writeRoleSets } from '../../scripts/agent-room/skills.mjs';
import { part, runTeam } from './helpers.mjs';

const build = (c, id) => ({ text: 'a long story about the work', files: { [`${'ab'[id - 1]}/x.txt`]: `from ${c.agent}\n` } });
const looks = run => run.calls.filter(c => c.stage === 'review');
const first = run => run.session.state.plan.tasks[0];

test('another AI looks at each part before it is merged, and sees only the change', { timeout: 60_000 }, async () => {
  const run = await runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'], { after: [1] })], build, { check: 'node -e ""' });
  assert.equal(run.session.state.stage, 'gate-result');
  const [look, second] = looks(run);
  assert.notEqual(look.agent, 'claude');
  assert.notEqual(second.agent, 'codex');
  assert.equal(look.mode, 'read');
  assert.match(look.cwd, /-t1$/, 'before the merge, in the part\'s own copy');
  assert.match(look.prompt, /\+from claude/, 'the change itself');
  assert.match(look.prompt, /about A/);
  assert.match(look.prompt, /Checks passed: node/);
  assert.doesNotMatch(look.prompt, /CONVERSATION SO FAR|a long story|PLAN\.md/);
  assert.match(second.prompt, /a\/x\.txt/, 'the files of the part it builds on');
  assert.deepEqual([first(run).look.agent, first(run).look.ok], [look.agent, true]);
});

test('what the second look finds goes back to the same AI in the same copy', { timeout: 60_000 }, async () => {
  let n = 0;
  const run = await runTeam([part('A', 'claude', ['a/'])], c => ({ text: 'ok', files: { 'a/x.txt': `${c.agent} ${++n}` } }),
    { look: c => (/claude 1/.test(c.prompt) ? { verdict: 'changes', notes: 'x.txt must say 2' } : { verdict: 'ok' }) });
  assert.deepEqual(run.builds.map(b => [b.agent, b.resumed, b.cwd]), [['claude', false, run.builds[0].cwd], ['claude', true, run.builds[0].cwd]]);
  assert.match(run.builds[1].prompt, /x\.txt must say 2/);
  assert.equal(looks(run).length, 2);
  assert.equal(run.session.state.stage, 'gate-result');
});

test('the next AI looks when the first is at its limit or gives no usable answer', { timeout: 60_000 }, async () => {
  const limited = await runTeam([part('A', 'claude', ['a/'])], build, { look: c => {
    if (c.agent !== 'codex') return { verdict: 'ok' };
    c.emit({ type: 'error', message: 'usage limit reached' });
    return { reply: { ok: false } };
  } });
  assert.deepEqual(looks(limited).map(c => c.agent), ['codex', 'agy']);
  assert.equal(first(limited).look.agent, 'agy');
  const vague = await runTeam([part('A', 'claude', ['a/'])], build, { look: c => (c.agent === 'codex' ? { verdict: 'perhaps' } : { verdict: 'ok' }) });
  assert.deepEqual(looks(vague).map(c => c.agent), ['codex', 'codex', 'agy']);
  assert.equal(vague.session.state.stage, 'gate-result');
});

test('the session\'s reviewer looks first; without any other AI the part is merged and says so', { timeout: 60_000 }, async () => {
  const roles = { orchestrator: 'codex', coders: ['claude', 'codex'], reviewer: 'agy' };
  const run = await runTeam([part('A', 'claude', ['a/'])], build, { roles });
  assert.deepEqual(looks(run).map(c => [c.agent, c.cwd !== run.session.state.projectDir]), [['agy', true]], 'and not a second time after merging');
  const alone = await runTeam([part('A', 'claude', ['a/'])], build, { change: s => { s.state.agents = ['claude']; } });
  assert.equal(looks(alone).length, 0);
  assert.match(first(alone).look.skipped, /no other AI/);
  assert.equal(first(alone).status, 'done');
});

test('a role set still adds its own review after merging', { timeout: 60_000 }, async () => {
  const run = await runTeam([part('A', 'claude', ['a/'])], build, { change: s => {
    writeRoleSets(s.dataDir, { sets: { security: { on: true } } });
    s.state.roleSets = [{ id: 'security', name: 'Security', prompt: 'Be careful.', skills: [] }];
  } });
  assert.deepEqual(looks(run).map(c => [/security reviewer/.test(c.prompt), c.cwd === run.session.state.projectDir]), [[false, false], [true, true]]);
});

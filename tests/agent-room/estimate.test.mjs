import assert from 'node:assert/strict';
import test from 'node:test';
import { pastTurns, previewOf } from '../../scripts/agent-room/estimate.mjs';
import { writeJsonAtomic } from '../../scripts/agent-room/store.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { part, runTeam } from './helpers.mjs';

const past = { sessions: 5, msPerTurn: 120_000, tokensPerTurn: { codex: 100_000, claude: 90_000, agy: 50_000 } };

test('the preview shows what runs together, and no time without enough past sessions', () => {
  const tasks = [{ id: 1, assignee: 'codex' }, { id: 2, assignee: 'claude', after: [1] }, { id: 3, assignee: 'agy', after: [1] }, { id: 4, assignee: 'codex', after: [2, 3] }];
  const coders = ['codex', 'claude', 'agy'];
  const view = previewOf(tasks, { size: 3, coders, past });
  assert.deepEqual(view.steps, [[1], [2, 3], [4]]);
  assert.equal(view.turns, 9, 'a build and a second look for each part, and the summary');
  assert.deepEqual(view.minutes, [14, 28]);
  assert.ok(view.tokens.codex > view.tokens.agy);
  assert.equal(view.builds, 5);
  const none = previewOf(tasks, { size: 3, coders, past: { ...past, sessions: 2 } });
  assert.deepEqual([none.minutes, none.tokens, none.turns], [null, null, 9]);
});

test('a step holds no more parts than run at once, and no more of one AI than its places', () => {
  const free = assignees => assignees.map((assignee, i) => ({ id: i + 1, assignee }));
  assert.deepEqual(previewOf(free(['codex', 'claude', 'agy']), { size: 2, coders: ['codex', 'claude', 'agy'], past }).steps, [[1, 2], [3]]);
  assert.deepEqual(previewOf(free(['codex', 'codex', 'claude']), { size: 2, coders: ['codex', 'claude'], past }).steps, [[1, 3], [2]]);
  assert.deepEqual(previewOf(free(['codex', 'codex']), { size: 2, coders: ['codex'], past }).steps, [[1, 2]]);
});

test('only finished builds count for the average', () => {
  const state = extra => ({ transcript: [], state: { mode: 'build', stage: 'done', turns: 4, workMs: 400_000, usage: { codex: { turns: 2, tokens: 100_000, costUsd: 0 } }, ...extra } });
  assert.deepEqual(pastTurns([state(), state({ workMs: 800_000 }), state({ stage: 'stopped' }), state({ mode: 'debate' }), state({ turns: 0 })]),
    { sessions: 2, msPerTurn: 150_000, tokensPerTurn: { codex: 50_000 } });
  assert.deepEqual(pastTurns([]), { sessions: 0, msPerTurn: 0, tokensPerTurn: {} });
});

test('a team\'s plan carries its preview, also after the owner changed it', { timeout: 60_000 }, async () => {
  const seen = [];
  const { session } = await runTeam([part('A', 'claude', ['a/']), part('B', 'codex', ['b/'])], (c, id) => ({ text: 'ok', files: { [`${'ab'[id - 1]}/x.txt`]: 'x' } }), { change: s => {
    seen.push(s.state.plan.preview);
    const broken = join(s.dataDir, 'sessions', '1700000000000-abcdef');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'state.json'), '{ half');
    writeJsonAtomic(join(s.dir, 'state.json'), s.state);
    s.setPlan([{ id: 1, ...part('A', 'claude', ['a']) }, { id: 2, ...part('B', 'codex', ['b'], { after: [1] }) }], 'plan: owner edits');
    seen.push(s.state.plan.preview);
  }, quotaOf: agent => (agent === 'codex' ? { fiveHour: { usedPercent: 36, resetsAt: null }, weekly: null } : null) });
  assert.deepEqual(seen.map(p => p.steps), [[[1, 2]], [[1], [2]]]);
  assert.equal(seen[0].minutes, null);
  assert.deepEqual([seen[0].builds, seen[0].room], [0, 'Codex 64%']);
  assert.equal(session.state.stage, 'gate-result');
});

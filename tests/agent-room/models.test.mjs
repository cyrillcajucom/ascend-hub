import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_MODELS, LEVELS, agentOrder, cleanModelTable, pickLevel, withModel } from '../../scripts/agent-room/models.mjs';

test('the default table names a model for every level and AI, cheapest first for quick questions', () => {
  assert.deepEqual(LEVELS, ['quick', 'normal', 'hard']);
  assert.deepEqual(DEFAULT_MODELS.quick, { codex: { model: 'gpt-5.6-luna', effort: 'low' }, claude: { model: 'haiku' }, agy: { model: 'gemini-4-hydrogen-low' } });
  assert.deepEqual(DEFAULT_MODELS.normal, { claude: { model: 'sonnet' }, codex: { model: 'gpt-6-astra', effort: 'low' }, agy: { model: 'gemini-4-neon-medium' } });
  assert.deepEqual(DEFAULT_MODELS.hard, { claude: { model: 'opus' }, codex: { model: 'gpt-6-astra', effort: 'high' }, agy: { model: 'gemini-4-carbon-high' } });
  assert.deepEqual(Object.keys(DEFAULT_MODELS.quick), ['codex', 'claude', 'agy']);
});

test('a level is picked from length, sources, code and the kind of question', () => {
  assert.equal(pickLevel('What is left?'), 'quick');
  assert.equal(pickLevel('What is left?', { sources: 1 }), 'normal');
  assert.equal(pickLevel('What is left?', { code: true }), 'normal');
  assert.equal(pickLevel('x'.repeat(240)), 'quick');
  assert.equal(pickLevel('x'.repeat(241)), 'normal');
  assert.equal(pickLevel('x'.repeat(1501)), 'hard');
  assert.equal(pickLevel('Debug why the second reminder is spoken twice when the app restarts'), 'hard');
  assert.equal(pickLevel("What's the plan today?"), 'quick', 'a short question stays cheap whatever its words');
});

test('near-full, cooling and offline AIs go last, never away', () => {
  const now = Date.parse('2026-12-22T10:00:00Z');
  const order = (over = {}) => agentOrder('quick', DEFAULT_MODELS, ['codex', 'claude', 'agy'], { quotaOf: () => null, stateOf: () => 'ready', coolingUntil: {}, now, ...over });
  assert.deepEqual(order(), ['codex', 'claude', 'agy']);
  assert.deepEqual(order({ stateOf: a => (a === 'codex' ? 'offline' : 'ready') }), ['claude', 'agy', 'codex']);
  assert.deepEqual(order({ coolingUntil: { codex: now + 1000 } }), ['claude', 'agy', 'codex']);
  assert.deepEqual(order({ coolingUntil: { codex: now - 1000 } }), ['codex', 'claude', 'agy'], 'a limit that has passed no longer counts');
  assert.deepEqual(order({ quotaOf: a => (a === 'claude' ? { weekly: { usedPercent: 95, resetsAt: null } } : null) }), ['codex', 'agy', 'claude']);
  assert.deepEqual(agentOrder('hard', DEFAULT_MODELS, ['agy']), ['agy'], 'only allowed AIs');
});

test('settings can change the table and its order; a bad entry keeps the default and warns', () => {
  const warnings = [];
  const table = cleanModelTable({ quick: { agy: { model: 'gemini-x' }, claude: { model: '--danger' } }, huge: {} }, w => warnings.push(w));
  assert.deepEqual(Object.keys(table.quick), ['agy', 'claude', 'codex'], 'AIs named in settings come first, in that order');
  assert.deepEqual(table.quick.agy, { model: 'gemini-x' });
  assert.equal(table.quick.claude.model, 'haiku');
  assert.equal(warnings.length, 2);
  assert.deepEqual(table.normal, DEFAULT_MODELS.normal);
  assert.deepEqual(cleanModelTable(undefined, assert.fail), DEFAULT_MODELS);
});

test('a broken model table never stops the room', () => {
  for (const bad of ['x', [], 7, null, { quick: 'fast' }, { quick: { codex: 'gpt' } }, { quick: { gpt: { model: 'x' } } }, { quick: { codex: { model: 'ok', effort: 'max; rm' } } }]) {
    const warnings = [];
    assert.deepEqual(cleanModelTable(bad, w => warnings.push(w)), DEFAULT_MODELS, JSON.stringify(bad));
    assert.equal(warnings.length, 1, JSON.stringify(bad));
  }
});

test('choosing a model for one turn leaves the settings alone', () => {
  const settings = { buildsRoot: 'b', agents: { codex: { command: 'c', model: 'old' }, agy: { command: 'a' } } };
  assert.deepEqual(withModel(settings, 'codex', { model: 'm1', effort: 'low' }).agents, { codex: { command: 'c', model: 'm1', effort: 'low' }, agy: { command: 'a' } });
  assert.equal(settings.agents.codex.model, 'old');
});

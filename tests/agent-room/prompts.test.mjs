import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_PROMPT_CHARS, buildPrompt, rolesOf, transcriptTail, withNames } from '../../scripts/agent-room/prompts.mjs';

const roles = { orchestrator: 'codex', coders: ['claude', 'agy'], reviewer: 'agy' };
const task = { id: 2, title: 'API', assignee: 'claude', description: 'Add /todos.', notes: '' };

test('transcript tail keeps the newest messages within limits', () => {
  const messages = Array.from({ length: 30 }, (_, i) => ({ from: i % 2 ? 'claude' : 'room', text: `m${i}` }));
  const tail = transcriptTail(messages);
  assert.equal(tail.split('\n').length, 20);
  assert.ok(tail.endsWith('CLAUDE: m29'));
  assert.ok(tail.startsWith('ROOM: m10'));
  const long = transcriptTail([{ from: 'codex', text: 'old' }, { from: 'agy', text: 'x'.repeat(500) }], { maxChars: 100 });
  assert.ok(long.length <= 100);
  assert.match(long, /^ANTIGRAVITY: x+ \[truncated\]$/);
});

test('roles of an agent', () => {
  assert.deepEqual(rolesOf('agy', roles), ['coder', 'reviewer']);
  assert.deepEqual(rolesOf('codex', null), []);
});

test('each stage prompt names the stage, the agent and its rules', () => {
  const discuss = buildPrompt({ stage: 'discuss', agent: 'claude', roles: null, task: 'Build a to-do app' });
  assert.ok(discuss.startsWith('Room stage: discuss\nYou are Claude (claude)'));
  assert.match(discuss, /\[READY\]/);
  assert.match(discuss, /OWNER TASK:\nBuild a to-do app/);
  assert.match(buildPrompt({ stage: 'roles', agent: 'codex', task: 't' }), /"orchestrator"/);
  const plan = buildPrompt({ stage: 'plan', agent: 'codex', roles, task: 't' });
  assert.match(plan, /roles: orchestrator/);
  assert.match(plan, /Claude \(claude\) can edit files and run only node, npm, npx/);
  const build = buildPrompt({ stage: 'build', agent: 'claude', roles, task: 't', planText: '# Plan', extra: { task: { ...task, notes: 'missing test' } } });
  assert.match(build, /Do ONLY task 2: API/);
  assert.match(build, /not accepted: missing test/);
  assert.match(build, /Do not run git commit/);
  assert.match(build, /PLAN\.md:\n# Plan/);
  assert.match(buildPrompt({ stage: 'review', agent: 'agy', roles, task: 't', extra: { task, diff: '+line' } }), /DIFF:\n\+line/);
  assert.match(buildPrompt({ stage: 'reassign', agent: 'codex', roles, task: 't', extra: { task, reason: 'broke' } }), /"skip"/);
  assert.match(buildPrompt({ stage: 'finish', agent: 'codex', roles, task: 't' }), /Markdown/);
  assert.throws(() => buildPrompt({ stage: 'nope', agent: 'codex', task: 't' }), /Unknown stage/);
});

test('debate prompts: independent opening, critique of the others, judge verdict, all read-only', () => {
  const opening = buildPrompt({ stage: 'opening', agent: 'claude', task: 'Should Vision use SQLite FTS?' });
  assert.ok(opening.startsWith('Room stage: opening\nYou are Claude (claude)'));
  assert.match(opening, /QUESTION:\nShould Vision use SQLite FTS\?/);
  assert.match(opening, /without seeing the other agents/);
  assert.match(opening, /read-only/);
  assert.doesNotMatch(opening, /OWNER TASK/);
  const critique = buildPrompt({ stage: 'critique', agent: 'agy', task: 'q', transcript: [{ from: 'codex', text: 'use FTS5' }] });
  assert.match(critique, /Critique the other two/);
  assert.match(critique, /CODEX: use FTS5/);
  const verdict = buildPrompt({ stage: 'verdict', agent: 'codex', task: 'q' });
  assert.match(verdict, /You are the judge/);
  for (const heading of ['## Where they agree', '## Where they disagree', '## Only one said', '## Recommendation']) assert.ok(verdict.includes(heading), heading);
  for (const p of [opening, critique, verdict]) assert.match(p, /Do not edit files/);
});

test('answers are judged without names, in the order of their letters', () => {
  const letters = { codex: 'C', claude: 'A', agy: 'B' };
  const transcript = [
    { from: 'codex', text: 'use FTS5' }, { from: 'claude', text: 'use LIKE' }, { from: 'agy', text: 'use a service' },
    { from: 'codex', text: 'Claude is wrong', raw: 'Answer A is wrong' },
  ];
  const extra = { agents: ['codex', 'claude', 'agy'], letters };
  const critique = buildPrompt({ stage: 'critique', agent: 'claude', task: 'Is Codex or Claude better here?', transcript, extra });
  assert.match(critique, /Yours is Answer A\./);
  assert.match(critique, /Answer A:\nuse LIKE\n\nAnswer B:\nuse a service\n\nAnswer C:\nuse FTS5\n\nAnswer C about the others:\nAnswer A is wrong/);
  const verdict = buildPrompt({ stage: 'verdict', agent: 'codex', task: 'Is Codex or Claude better here?', transcript, extra });
  assert.doesNotMatch(verdict, /Yours is/, 'the judge is not told which one it wrote');
  for (const prompt of [critique, verdict]) {
    assert.match(prompt, /QUESTION:\nIs Codex or Claude better here\?/, "the owner's words stay");
    assert.doesNotMatch(prompt.replace('Is Codex or Claude better here?', ''), /codex|claude|gemini|antigravity/i);
  }
  const opening = buildPrompt({ stage: 'opening', agent: 'codex', task: 'q', extra });
  assert.doesNotMatch(opening, /Claude|Antigravity/);
  assert.match(opening, /Do not say which AI you are/);
});

test('every answer reaches the judge, however long the others are', () => {
  const letters = { codex: 'B', claude: 'A', agy: 'C' };
  const long = who => `${who} starts. ${'word '.repeat(3000)}`;
  const transcript = ['codex', 'claude', 'agy', 'codex', 'claude', 'agy'].map((from, i) => ({ from, text: long(`n${i}`) }));
  const verdict = buildPrompt({ stage: 'verdict', agent: 'codex', task: 'x'.repeat(4000), transcript, extra: { letters } });
  for (let i = 0; i < 6; i++) assert.ok(verdict.includes(`n${i} starts.`), `message ${i}`);
  assert.ok(verdict.length <= MAX_PROMPT_CHARS);
});

test('the owner reads names again where the AIs wrote letters', () => {
  const letters = { codex: 'B', claude: 'A', agy: 'C' };
  assert.equal(withNames('**Answer B** is right, answer A\'s point stands.', letters), '**Codex** is right, Claude\'s point stands.');
  assert.equal(withNames('Answers A and C agree; Answers A, B, and C say so. Answer B or C?', letters), 'Claude and Antigravity agree; Claude, Codex, and Antigravity say so. Codex or Antigravity?');
  assert.equal(withNames('Answer C# is a language; Option A, plan B.', letters), 'Answer C# is a language; Option A, plan B.');
  assert.equal(withNames('Answer C is odd', { codex: 'A', claude: 'B' }), 'Answer C is odd', 'a letter nobody has stays');
  assert.equal(withNames('Answer A', undefined), 'Answer A');
});

test('prompts never exceed the Windows-safe limit even with huge inputs', () => {
  const huge = 'y'.repeat(50_000);
  const transcript = Array.from({ length: 50 }, () => ({ from: 'codex', text: huge }));
  const prompt = buildPrompt({
    stage: 'review', agent: 'agy', roles, task: huge, planText: huge, transcript,
    extra: { task: { ...task, description: huge, notes: huge }, diff: huge },
  });
  assert.ok(prompt.length <= MAX_PROMPT_CHARS, String(prompt.length));
});

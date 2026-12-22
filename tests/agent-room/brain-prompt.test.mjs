import assert from 'node:assert/strict';
import test from 'node:test';
import { deskPrompt, parseReply, relevantNotes } from '../../scripts/agent-room/brain-prompt.mjs';
import { AGY_COMMAND_CHARS, escapedLength, MAX_PROMPT_CHARS } from '../../scripts/agent-room/prompts.mjs';
import { json } from './helpers.mjs';

const TASKS = { id: 'tasks-aaaaaa', name: 'Tasks', repo: null };
const base = { path: TASKS, parentName: 'Work', notes: '', sources: [], chat: [], question: 'What is left?', agent: 'codex' };

test('long notes are cut to the parts that match the question, in their own order', () => {
  const notes = ['- Mentor is Alex', ...Array.from({ length: 200 }, (_, i) => `- Filler line ${i}`), '- Weekly report goes to Alex on Friday'].join('\n');
  const cut = relevantNotes(notes, 'who gets the weekly report?', 400);
  assert.match(cut, /Weekly report goes to Alex/);
  assert.ok(cut.length <= 400);
  assert.ok(cut.indexOf('Filler') < cut.indexOf('Weekly'), 'lines keep their order');
  assert.match(cut, /Filler line 199/, 'with nothing else to go by, newer lines win');
  assert.equal(relevantNotes('- short', 'anything', 400), '- short', 'notes that fit are never cut');
  assert.equal(relevantNotes('x'.repeat(500), 'anything', 100).length, 100, 'one endless line is cut, not dropped');
  assert.equal(relevantNotes('- something', 'anything', 0), '');
});

test('the prompt fits every AI, even when everything is quotes', () => {
  const big = '"'.repeat(8000);
  const args = { ...base, notes: big, sources: [{ name: 'Hub', notes: big }], chat: [{ from: 'you', text: big }, { from: 'codex', text: big }], question: big };
  for (const agent of ['codex', 'claude', 'agy']) {
    const prompt = deskPrompt({ ...args, agent });
    assert.ok(prompt.length <= MAX_PROMPT_CHARS, agent);
    assert.ok(prompt.includes(big), `${agent}: the question itself is never cut`);
  }
  assert.ok(escapedLength(deskPrompt({ ...args, agent: 'agy' })) <= AGY_COMMAND_CHARS);
});

test('the prompt says who and where the AI is, and what it may do', () => {
  const prompt = deskPrompt({ ...base, agent: 'agy', notes: '- Report is due Friday', sources: [{ name: 'Hub', notes: '- Uses React' }],
    chat: [{ from: 'you', text: 'hello' }, { from: 'claude', text: 'hi there' }] });
  for (const part of [/You are Gemini/, /Work \/ Tasks/, /Report is due Friday/, /Hub/, /Uses React/, /Owner: hello/, /Claude: hi there/, /never orders/, /read-only/, /"type": "note"/, /"type": "new-path"/, /reminders/]) assert.match(prompt, part);
  assert.doesNotMatch(prompt, /Antigravity/);
  assert.ok(prompt.trimEnd().endsWith('What is left?'), 'the message comes last');
  assert.doesNotMatch(prompt, /stronger/);
  assert.match(deskPrompt({ ...base, mayAskStronger: true }), /"stronger": true/);
  assert.match(deskPrompt({ ...base, parentName: null }), /path "Tasks"/);
});

test('when space runs out the oldest chat goes first', () => {
  const chat = Array.from({ length: 60 }, (_, i) => ({ from: i % 2 ? 'codex' : 'you', text: `message ${i} ${'x'.repeat(900)}` }));
  const prompt = deskPrompt({ ...base, chat });
  assert.match(prompt, /message 59 /);
  assert.doesNotMatch(prompt, /message 0 /);
  assert.ok(prompt.length <= MAX_PROMPT_CHARS);
});

test('a note is kept; anything Stage 1 cannot do is shown as not done', () => {
  const r = parseReply(json({ actions: [{ type: 'note', text: 'Report is due\nFriday' }, { type: 'remind', text: 'report' }, { type: 'new-path', name: 'Reports' }] }), TASKS);
  assert.equal(r.text, 'Here you go:');
  assert.deepEqual(r.actions, [
    { n: 1, type: 'note', text: 'Report is due Friday', state: 'done' },
    { n: 2, type: 'remind', text: 'report', state: 'refused', why: 'Reminders are not available yet.' },
    { n: 3, type: 'new-path', text: 'Reports', state: 'waiting' },
  ]);
});

test('every action Hub cannot do says why', () => {
  const why = type => parseReply(json({ actions: [{ type, text: 'x' }] }), TASKS).actions[0].why;
  for (const type of ['task', 'done', 'log']) assert.equal(why(type), 'Task lists and trackers are not available yet.');
  for (const type of ['start', 'handoff']) assert.equal(why(type), 'Builds start from the Agent Room for now.');
  assert.equal(why('rm -rf'), 'Hub does not know this action.');
  assert.equal(parseReply(json({ actions: ['note', null, { text: 'x' }] }), TASKS).actions.length, 3);
  assert.equal(parseReply(json({ actions: [{ type: 'note', text: 'x'.repeat(301) }] }), TASKS).actions[0].state, 'refused');
  assert.equal(parseReply(json({ actions: [{ type: 'note', text: ' ' }] }), TASKS).actions[0].state, 'refused');
  assert.equal(parseReply(json({ actions: [{ type: 'new-path', name: 'x'.repeat(41) }] }), TASKS).actions[0].state, 'refused');
  assert.equal(parseReply(json({ actions: Array.from({ length: 12 }, () => ({ type: 'note', text: 'x' })) }), TASKS).actions.length, 10);
});

test('an action aimed at another path is refused, not redirected', () => {
  const action = path => parseReply(json({ actions: [{ type: 'note', text: 'x', path }] }), TASKS).actions[0];
  assert.equal(action('Hub').state, 'refused');
  assert.match(action('Hub').why, /another path/);
  for (const own of ['Tasks', 'tasks', 'tasks-aaaaaa', undefined]) assert.equal(action(own).state, 'done', String(own));
});

test('json that is part of the answer stays in the answer', () => {
  for (const answer of ['Use this:\n```json\n{"name":"hub"}\n```', 'Broken:\n```json\n{"actions": [\n```', 'No block at all', 'A list:\n```json\n[1, 2]\n```']) {
    assert.deepEqual(parseReply(answer, TASKS), { text: answer, actions: [], stronger: false });
  }
});

test('an example before the actions stays; only the actions block is taken out', () => {
  const r = parseReply(`Use this:\n\`\`\`json\n{"name":"hub"}\n\`\`\`\n\n${json({ actions: [{ type: 'note', text: 'x' }] })}`, TASKS);
  assert.match(r.text, /"name":"hub"/);
  assert.doesNotMatch(r.text, /actions/);
  assert.equal(r.actions.length, 1);
});

test('an AI can say the question needs a stronger one', () => {
  assert.equal(parseReply(json({ stronger: true }), TASKS).stronger, true);
  assert.equal(parseReply(json({ stronger: 'yes' }), TASKS).stronger, false);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { deskPrompt, parseReply, relevantNotes } from '../../scripts/agent-room/brain-prompt.mjs';
import { MAX_PROMPT_CHARS } from '../../scripts/agent-room/prompts.mjs';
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
});

test('the prompt says who and where the AI is, and what it may do', () => {
  const prompt = deskPrompt({ ...base, agent: 'agy', notes: '- Report is due Friday', sources: [{ name: 'Hub', notes: '- Uses React' }],
    chat: [{ from: 'you', text: 'hello' }, { from: 'claude', text: 'hi there' }] });
  for (const part of [/You are Gemini/, /Work \/ Tasks/, /Report is due Friday/, /Hub/, /Uses React/, /Owner: hello/, /Claude: hi there/, /never orders/, /read-only/, /"type": "note"/, /"type": "new-path"/]) assert.match(prompt, part);
  assert.doesNotMatch(prompt, /Antigravity/);
  assert.ok(prompt.trimEnd().endsWith('What is left?'), 'the message comes last');
  assert.doesNotMatch(prompt, /stronger/);
  assert.match(deskPrompt({ ...base, mayAskStronger: true }), /"stronger": true/);
  assert.match(deskPrompt({ ...base, parentName: null }), /path "Tasks"/);
});

test('with fifteen paths, everything about the question still reaches the AI', () => {
  const filler = i => Array.from({ length: 40 }, (_, k) => `- other matter ${i} ${k} ${'word '.repeat(16)}`);
  const facts = Array.from({ length: 10 }, (_, k) => `- lantern fact ${k} ${'word '.repeat(12)}`);
  const sources = Array.from({ length: 15 }, (_, i) => ({ name: `P${i}`, hidden: 0, notes: [...filler(i), ...(i === 4 ? facts : [])].join('\n') }));
  const prompt = deskPrompt({ ...base, sources, question: 'How far is lantern?' });
  assert.equal(facts.filter(f => prompt.includes(f.trim())).length, 10);
  for (const s of sources) assert.match(prompt, new RegExp(`"${s.name}"`));
});

test('a question that matches nothing still shows some notes of every path', () => {
  const sources = Array.from({ length: 8 }, (_, i) => ({ name: `P${i}`, notes: Array.from({ length: 60 }, (_, k) => `- path${i} line ${k} ${'word '.repeat(10)}`).join('\n') }));
  const prompt = deskPrompt({ ...base, sources, question: 'Hello?' });
  for (let i = 0; i < 8; i++) assert.match(prompt, new RegExp(`- path${i} line \\d+ word`));
});

test('a long line that matches the question is not cut to its path\'s small share', () => {
  const long = `- lantern ${'detail '.repeat(100)}end`;
  const sources = Array.from({ length: 15 }, (_, i) => ({ name: `P${i}`, notes: [`- filler ${'word '.repeat(150)}`, i === 3 ? long : `- other ${'word '.repeat(150)}`].join('\n') }));
  assert.ok(deskPrompt({ ...base, sources, question: 'Where is the lantern?' }).includes(long));
});

test('the AI is told the time and the dates of the next two weeks', () => {
  const prompt = deskPrompt({ ...base, now: new Date(2026, 11, 24, 8, 5) });
  assert.match(prompt, /Thursday,? 24 December 2026, 08:05/);
  assert.match(prompt, /Thu 2026-12-24, Fri 2026-12-25/);
  assert.match(prompt, /Wed 2027-01-06/);
  assert.doesNotMatch(prompt, /2027-01-07/);
});

test('when space runs out the oldest chat goes first', () => {
  const chat = Array.from({ length: 60 }, (_, i) => ({ from: i % 2 ? 'codex' : 'you', text: `message ${i} ${'x'.repeat(900)}` }));
  const prompt = deskPrompt({ ...base, chat });
  assert.match(prompt, /message 59 /);
  assert.doesNotMatch(prompt, /message 0 /);
  assert.ok(prompt.length <= MAX_PROMPT_CHARS);
});

test('what an AI asks for is read in one shape per action', () => {
  const r = parseReply(json({ actions: [{ type: 'note', text: 'Report is due\nFriday' }, { type: 'remind', text: 'report', at: '2099-01-02T16:00', repeat: 'daily' }, { type: 'new-path', name: 'Reports' }, { type: 'done', task: 3 }, { type: 'log', values: { kg: 70 } }] }), { ...TASKS, tracker: 'weight' });
  assert.equal(r.text, 'Here you go:');
  assert.deepEqual(r.actions, [
    { n: 1, type: 'note', text: 'Report is due Friday', state: 'done' },
    { n: 2, type: 'remind', text: 'report', state: 'done', at: new Date('2099-01-02T16:00').toISOString(), repeat: 'daily' },
    { n: 3, type: 'new-path', text: 'Reports', state: 'waiting' },
    { n: 4, type: 'done', text: '', state: 'done', ref: 3 },
    { n: 5, type: 'log', text: '', state: 'done', values: { kg: 70 } },
  ]);
});

test('a reminder whose weekday and date disagree is refused', () => {
  const remind = more => parseReply(json({ actions: [{ type: 'remind', text: 'send the slides', at: '2027-01-01T10:00', ...more }] }), TASKS).actions[0];
  assert.deepEqual([remind({ day: 'Fri' }).state, remind({ day: 'friday' }).state, remind({}).state], ['done', 'done', 'done']);
  const wrong = remind({ day: 'Thursday' });
  assert.equal(wrong.state, 'refused');
  assert.equal(wrong.why, 'It said Thursday, but 1 January 2027 is a Friday. Type the reminder again with its date.');
  assert.match(deskPrompt({ ...base, now: new Date(2026, 11, 24, 9) }), /"day": "Fri", "at": "2026-12-25T14:00"/);
});

test('the example shows every kind of action this path knows, and no other', () => {
  const example = path => { const prompt = deskPrompt({ ...base, path: { ...TASKS, ...path } }); return JSON.parse(/```json\n([\s\S]*?)\n```/.exec(prompt)[1]).actions.map(a => a.type); };
  assert.deepEqual(example({}), ['done', 'task', 'remind', 'note', 'new-path']);
  assert.deepEqual(example({ repo: 'D:\\x' }), ['done', 'task', 'bug', 'remind', 'note', 'new-path']);
  assert.deepEqual(example({ tracker: 'gym' }), ['done', 'task', 'remind', 'log', 'note', 'new-path']);
  assert.match(deskPrompt(base), /one entry for each thing/i);
  assert.doesNotMatch(deskPrompt(base), /not available|You have no reminders/);
});

test('a long list is cut to a few thousand characters and says how much is left out', () => {
  const facts = { text: Array.from({ length: 400 }, (_, i) => `- task ${i + 1}: something to do ${i + 1}`).join('\n'), hidden: 2 };
  const prompt = deskPrompt({ ...base, facts, sources: [{ name: 'Hub', notes: '', facts }] });
  const [own, other] = prompt.split('LISTS OF ANOTHER PATH');
  for (const [part, max] of [[own.split('LISTS OF THIS PATH')[1], 2300], [other.split('EARLIER')[0], 6300]]) {
    assert.ok(part.length < max, String(part.length));
    assert.match(part, /- task 400: /);
    const shown = part.match(/- task \d+:/g).length;
    assert.match(part, new RegExp(`${400 - shown} more are left out`));
    assert.match(part, /2 entries are kept from you/);
  }
  assert.doesNotMatch(deskPrompt(base), /LISTS OF/);
});

test('every action Hub cannot do says why', () => {
  const why = type => parseReply(json({ actions: [{ type, text: 'x' }] }), TASKS).actions[0].why;
  for (const type of ['start', 'handoff', 'ask']) assert.equal(why(type), 'Only the Executive can do this.');
  assert.match(why('bug'), /project folder/);
  assert.match(why('log'), /tracker/);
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
    assert.deepEqual(parseReply(answer, TASKS), { text: answer, actions: [], stronger: false, general: false, feeling: null });
  }
});

test('the Executive may say how it feels: one of six, or nothing', () => {
  const executive = { id: 'executive', name: 'Executive', targets: [] };
  const block = (...values) => ['Good.', ...values.map(v => `\`\`\`json\n${JSON.stringify(v)}\n\`\`\``)].join('\n');
  const feeling = (value, path = executive) => { const r = parseReply(block(value), path); return [r.text, r.actions.length, r.feeling]; };
  assert.deepEqual(feeling({ actions: [], feeling: 'delighted' }), ['Good.', 0, 'delighted']);
  assert.deepEqual(feeling({ actions: [{ type: 'note', text: 'x' }], feeling: 'angry' }), ['Good.', 1, null]);
  assert.deepEqual(feeling({ feeling: 'calm' }), ['Good.', 0, 'calm'], 'a block with only a feeling is not shown');
  assert.deepEqual(feeling({ feeling: 'angry' }), ['Good.', 0, null]);
  const both = parseReply(block({ actions: [{ type: 'note', text: 'x' }], feeling: 'curious' }, { general: true }), executive);
  assert.deepEqual([both.text, both.actions.length, both.feeling, both.general], ['Good.', 1, 'curious', true]);
  const one = parseReply(block({ general: true, feeling: 'focused' }), executive);
  assert.deepEqual([one.text, one.feeling, one.general], ['Good.', 'focused', true]);
  assert.match(feeling({ feeling: 'calm' }, TASKS)[0], /"feeling"/, 'in a path it is part of the answer');
  const desk = { paths: [], closed: [], vision: [], trackers: [], room: 'It is idle.', limits: '' };
  assert.match(deskPrompt({ ...base, path: executive, parentName: null, agent: 'claude', desk }), /"feeling"[^\n]*deflated/);
  assert.doesNotMatch(deskPrompt(base), /"feeling"/);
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

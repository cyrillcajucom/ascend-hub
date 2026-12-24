import assert from 'node:assert/strict';
import test from 'node:test';
import { isGeneral, questionKey } from '../../scripts/agent-room/cache.mjs';
import { actions, desk } from './desk-helpers.mjs';
import { json } from './helpers.mjs';

const DAY = 24 * 60 * 60_000;
const QUESTION = 'What is the difference between a process and a thread?';
const SAME = 'explain the difference between a process and a thread';
const marked = (text, general) => ({ text: `${text}\n\`\`\`json\n${JSON.stringify({ general })}\n\`\`\`` });

test('only questions that stand on their own count as general', () => {
  const names = ['Work', 'Tasks', 'Projects', 'Hub', 'C++ (old)'];
  for (const yes of [QUESTION, 'how do I undo the last git commit but keep the changes?', 'What does idempotent mean?']) assert.ok(isGeneral(yes, names), yes);
  for (const no of ['what should I do first?', 'when is my report due?', 'what is the weather today?', 'what is the latest Node version?', 'why is that useful?', 'and in Python?', 'how is Hub going?',
    'what is in c++ (old)?', 'what does this do:\nx = 1', 'ano ang API?', 'what now', `what is ${'very '.repeat(60)}long?`]) assert.ok(!isGeneral(no, names), no);
});

test('the same question in other words has the same key, a look-alike has not', () => {
  const same = [['what is a debounce function', 'Explain what a debounce function is'], ['difference between tcp and udp', 'What is the difference between TCP and UDP?'], ['what is a foreign key', 'explain foreign keys'], [QUESTION, SAME],
    ['What does idempotent mean?', 'What is the meaning of idempotent?'], ['how to reverse a list in Python', 'How can I reverse a list in Python?'], ['What is a closure?', 'What are closures?'], ['What is CI/CD?', 'explain CI/CD please']];
  const other = [['convert 5 miles to km', 'convert 5 km to miles'], ['convert 5 miles to km', 'convert 15 miles to km'], ['is it safe to delete node_modules', 'is it not safe to delete node_modules'],
    ['why use a class', 'when to use a class'], ['how to enable dark mode', 'how to disable dark mode'], ['who made linux', 'when was linux made'], ['what is C', 'what is C++'], ['what is C', 'what is C#']];
  for (const [a, b] of same) assert.equal(questionKey(a), questionKey(b), a);
  for (const [a, b] of other) assert.notEqual(questionKey(a), questionKey(b), a);
});

test('a look-alike never gets the answer of another question', () => {
  // Either one of the two stands for nothing that can be looked up, or their keys differ.
  const apart = (a, b) => !isGeneral(a, []) || !isGeneral(b, []) || questionKey(a) !== questionKey(b);
  for (const [a, b] of [
    ['What does == do in JavaScript?', 'What does === do in JavaScript?'], ['What does === do in JavaScript?', 'What is JavaScript?'], ['What is 10 * 4?', 'What is 10 / 4?'], ['What is 10-4?', 'What is 10/4?'],
    ['What does ls -a do?', 'What does ls do?'], ['What does & do in C?', 'What does * do in C?'], ['What does $? mean in bash?', 'What does $@ mean in bash?'], ['What happens at -5 °C?', 'What happens at 5 °C?'],
    ['What does with do in Python?', 'What is Python?'], ['What does with do in Python?', 'What does for do in Python?'], ['What does OR do in SQL?', 'What does IN do in SQL?'],
    ['What is the difference between in and on?', 'What is the difference between to and for?'], ['difference between some and any', 'difference between do and does'],
    ['What is CSS?', 'What is CS?'], ['what is ios', 'what is io'], ['What is red?', 'What is R?'], ['What is IT support?', 'What is support?'],
    ['What does vitamin A do?', 'What does a vitamin do?'], ['What is vitamin a good for?', 'What is a vitamin good for?'], ['What is an A record?', 'What is a record?'], ['What is :: in C++?', 'What is ; in C++?'],
  ]) assert.ok(apart(a, b), `${a} | ${b}`);
  for (const nothing of ['What can you do?', 'What does it mean?', 'how do you do it?']) assert.ok(!isGeneral(nothing, []), nothing);
  for (const plain of ['What is CI/CD?', "What's a well-known port?", 'What is C#?', 'What is the difference between TCP/IP and UDP?', 'What does "idempotent" mean?', 'How do I reverse a list in Python 3.12?']) assert.ok(isGeneral(plain, []), plain);
});

test('a repeated general question is answered from the chats, in any path, for 30 days', async () => {
  let now = Date.now();
  const d = desk(() => marked('Threads share memory.', true), { room: { now: () => now } });
  const first = await d.ask(d.tasks, QUESTION);
  assert.equal(first.text, 'Threads share memory.', 'the mark is not part of the answer');
  assert.ok(d.calls[0].prompt.includes('Always end with one more block that says whether your answer is general.'));
  now += 29 * DAY;
  const again = await d.ask(d.hub, SAME);
  assert.equal(d.calls.length, 1);
  assert.equal(again.text, 'Threads share memory.');
  assert.equal(again.from, 'codex');
  assert.deepEqual(again.saved, { at: first.at, question: QUESTION, path: d.tasks.id });
  assert.deepEqual(again.sources, [d.tasks.id]);
  now += 2 * DAY;
  await d.ask(d.hub, SAME);
  assert.equal(d.calls.length, 2, 'a copy does not make it younger');
});

test('an answer that is not marked, marked false or came with an action is never saved', async () => {
  for (const reply of [{ text: 'Threads share memory.' }, marked('It is in your notes.', false), { text: `${actions({ type: 'note', text: 'x' }).text}\n${json({ general: true })}` }]) {
    const d = desk(() => reply);
    await d.ask(d.tasks, QUESTION);
    await d.ask(d.tasks, QUESTION);
    assert.equal(d.calls.length, 2, reply.text);
  }
});

test('actions still work when the mark follows them', async () => {
  const d = desk(() => ({ text: `Noted.\n${actions({ type: 'note', text: 'Likes tea' }).text}\n\`\`\`json\n{"general": false}\n\`\`\`` }));
  const answer = await d.ask(d.tasks, QUESTION);
  assert.deepEqual(answer.actions.map(a => [a.type, a.state]), [['note', 'done']]);
  assert.doesNotMatch(answer.text, /general/);
});

test('a question with a level, one the Executive hands over and a path with a project folder ask an AI', async () => {
  const d = desk(() => marked('Threads share memory.', true));
  await d.ask(d.tasks, QUESTION);
  const strong = await d.ask(d.tasks, QUESTION, 'hard');
  assert.equal(strong.level, 'hard');
  d.chat.receive(d.hub.id, QUESTION, []);
  await d.chat.settled(d.hub.id);
  assert.equal(d.calls.length, 3);
  const code = desk(() => marked('Threads share memory.', true), { settings: { debateFolders: [process.cwd()] } });
  code.brain.update(code.hub.id, { repo: process.cwd() });
  await code.ask(code.hub, QUESTION);
  assert.doesNotMatch(code.calls[0].prompt, /whether your answer is general/);
  await code.ask(code.tasks, QUESTION);
  assert.equal(code.calls.length, 2);
});

test('Ask again asks an AI, and its answer counts from then on', async () => {
  let n = 0;
  const d = desk(() => marked(`Answer ${++n}.`, n !== 3));
  await d.ask(d.tasks, QUESTION);
  assert.throws(() => d.chat.retry(d.tasks.id, { fresh: true }), { code: 'NOTHING_TO_RETRY' });
  await d.ask(d.tasks, QUESTION);
  assert.throws(() => d.chat.retry(d.tasks.id), { code: 'NOTHING_TO_RETRY' });
  const fresh = async () => { d.chat.retry(d.tasks.id, { fresh: true }); await d.chat.settled(d.tasks.id); return d.brain.chat(d.tasks.id).at(-1); };
  assert.equal((await fresh()).text, 'Answer 2.');
  assert.equal((await d.ask(d.hub, QUESTION)).text, 'Answer 2.');
  assert.equal(d.calls.length, 2);
  d.chat.retry(d.hub.id, { fresh: true });
  await d.chat.settled(d.hub.id);
  assert.equal((await d.ask(d.work, QUESTION)).text, 'Answer 4.', 'the newest answer was not a general one, so the older one is not used either');
});

test('a saved answer needs no free slot and no AI', async () => {
  let refuse = false;
  const d = desk(() => (refuse ? { ok: false } : marked('Threads share memory.', true)));
  await d.ask(d.tasks, QUESTION);
  refuse = true;
  d.chat.ask(d.hub.id, { text: QUESTION });
  assert.equal(d.chat.thinking(d.hub.id), null);
  assert.equal(d.brain.chat(d.hub.id).at(-1).text, 'Threads share memory.');
  assert.equal(d.calls.length, 1);
});

test('an answer from a path that an AI may not read never reaches that AI, but the owner sees it', async () => {
  const d = desk(({ prompt }) => (prompt.includes('whether your answer is general') ? marked('Zebra threads.', true) : { text: 'ok' }));
  d.brain.update(d.tasks.id, { agents: ['claude'] });
  await d.ask(d.tasks, QUESTION);
  assert.equal((await d.ask(d.hub, QUESTION)).text, 'Zebra threads.');
  await d.ask(d.hub, 'and which one is faster');
  assert.equal(d.calls.at(-1).agent, 'codex');
  assert.doesNotMatch(d.calls.at(-1).prompt, /Zebra/);
});

test('an answer goes away with its path, and one from the Executive keeps what it was drawn from', async () => {
  const d = desk(() => marked('Threads share memory.', true));
  await d.ask(d.executive, QUESTION);
  const copy = await d.ask(d.hub, QUESTION);
  assert.ok(!(copy.sources ?? []).includes('executive'));
  const only = desk(() => marked('Threads share memory.', true));
  await only.ask(only.tasks, QUESTION);
  only.brain.update(only.tasks.id, { archived: true });
  only.brain.remove(only.tasks.id);
  await only.ask(only.hub, QUESTION);
  assert.equal(only.calls.length, 2);
});

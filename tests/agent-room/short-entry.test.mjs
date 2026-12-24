import assert from 'node:assert/strict';
import test from 'node:test';
import { readShort } from '../../scripts/agent-room/short-entry.mjs';

const now = new Date(2026, 11, 22, 14, 0);
const open = [{ n: 1, text: 'write the weekly report' }];
const read = (text, path = {}) => readShort(text, { path: { id: 'x', repo: null, tracker: null, ...path }, now, findTasks: words => open.filter(t => t.text.includes(words)) });

test('short entries are read by plain rules', () => {
  assert.deepEqual(read('task write the weekly report'), { type: 'task', text: 'write the weekly report' });
  assert.deepEqual(read('Task: write it down'), { type: 'task', text: 'write it down' });
  assert.deepEqual(read('bug login fails', { repo: 'D:\\x' }), { type: 'bug', text: 'login fails' });
  assert.deepEqual(read('done write the weekly report').matches.map(t => t.n), [1]);
  assert.equal(read('gym squat 80kg 3x5', { tracker: 'gym' }).values.kg, 80);
  assert.deepEqual(read('correct 500', { tracker: 'calories' }), { type: 'correct', kcal: 500 });
  assert.deepEqual(read('remind me tomorrow at 9 to call'), { type: 'remind', text: 'call', at: new Date(2026, 11, 23, 9).toISOString(), repeat: 'once' });
});

test('everything else goes to the AI', () => {
  for (const text of ['bug login fails', 'Done with the report, what is next', 'done something else', 'task lists: which app is best?', 'gym squat 80kg 3x5', 'correct 500', 'remind me to buy milk',
    'task one\ntwo', 'task', 'done', 'tasks for today', `task ${'x'.repeat(300)}`, 'done write the weekly report?']) assert.equal(read(text), null, text);
});

test('a sentence about a task is not a new task', () => {
  for (const text of ['task 2 is done', 'task #2 done', 'Task 3 finished', 'task is too big for me', 'task was already sent']) assert.equal(read(text), null, text);
  assert.deepEqual(read('task 2 slides for Friday'), { type: 'task', text: '2 slides for Friday' });
  assert.deepEqual(read('task: is the report ready'), { type: 'task', text: 'is the report ready' });
});

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { Brain } from '../../scripts/agent-room/brain.mjs';
import { Tasks } from '../../scripts/agent-room/tasks.mjs';
import { tempRoom, testSettings } from './helpers.mjs';

function lists() {
  const brain = new Brain(testSettings(tempRoom().buildsRoot));
  const [a, b] = ['Tasks', 'Hub'].map(name => brain.create({ name }).id);
  return { brain, tasks: new Tasks(brain), a, b };
}
const NOW = Date.parse('2026-12-22T10:00:00Z');

test('tasks are added, done, opened again and removed, and a number is never used twice', () => {
  const { brain, tasks, a, b } = lists();
  assert.deepEqual(tasks.list(a), []);
  assert.equal(existsSync(brain.file(a, 'tasks.json')), false);
  const first = tasks.add(a, { text: '  write the\nweekly report ' }, NOW);
  assert.deepEqual(first, { n: 1, text: 'write the weekly report', kind: 'task', at: '2026-12-22T10:00:00.000Z', doneAt: null, sources: [] });
  assert.equal(tasks.add(a, { text: 'login fails', kind: 'bug', sources: [b] }, NOW).n, 2);
  assert.equal(tasks.set(a, 1, true, NOW).doneAt, '2026-12-22T10:00:00.000Z');
  assert.equal(tasks.set(a, 1, true, NOW + 5000).doneAt, '2026-12-22T10:00:00.000Z', 'done twice keeps the first time');
  assert.equal(tasks.set(a, 1, false, NOW).doneAt, null);
  tasks.remove(a, 2);
  assert.equal(tasks.add(a, { text: 'next' }).n, 3);
  assert.deepEqual(new Tasks(brain).list(a).map(t => t.n), [1, 3]);
  assert.deepEqual(tasks.list(b), []);
  for (const run of [() => tasks.set(a, 2, true, NOW), () => tasks.remove(a, 9)]) assert.throws(run, { code: 'TASK_UNKNOWN' });
});

test('a task is one line of up to 300 characters', () => {
  const { tasks, a } = lists();
  for (const bad of [{ text: ' ' }, { text: 'x'.repeat(301) }, { text: 7 }, { text: 'x', kind: 'idea' }]) assert.throws(() => tasks.add(a, bad), { code: 'TASK_INVALID' });
});

test('an open task is found by its text or by its words', () => {
  const { tasks, a } = lists();
  for (const text of ['write the weekly report', 'send the report', 'Report', 'fix the login page', 'old report']) tasks.add(a, { text });
  tasks.set(a, 5, true, NOW);
  const find = words => tasks.find(a, words).map(t => t.n);
  assert.deepEqual(find('the report'), [1, 2]);
  assert.deepEqual(find('report'), [3], 'the exact text wins');
  assert.deepEqual(find('Weekly Report!'), [1]);
  assert.deepEqual(find('log'), [], 'part of a word is not the word');
  assert.deepEqual(find('...'), []);
});

test('a full list drops its oldest done tasks first, and refuses when all are open', () => {
  const { brain, tasks, a } = lists();
  const items = Array.from({ length: 500 }, (_, i) => ({ n: i + 1, text: `t${i + 1}`, kind: 'task', at: new Date(NOW).toISOString(), doneAt: i === 7 || i === 9 ? new Date(NOW - i).toISOString() : null, sources: [] }));
  writeFileSync(brain.file(a, 'tasks.json'), JSON.stringify({ next: 501, items }));
  tasks.add(a, { text: 'one more' });
  assert.deepEqual([tasks.list(a).length, tasks.list(a).some(t => t.n === 10), tasks.list(a).some(t => t.n === 8)], [500, false, true]);
  tasks.add(a, { text: 'and another' });
  assert.throws(() => tasks.add(a, { text: 'too many' }), { code: 'TASK_INVALID' });
});

test('one damaged list costs only itself and is never overwritten', () => {
  const { brain, tasks, a, b } = lists();
  tasks.add(b, { text: 'fine' });
  for (const damaged of ['{oops', '[]', '{"items": [null], "next": 2}', '{"items": [{"n": 1, "text": 7}], "next": 2}']) {
    writeFileSync(brain.file(a, 'tasks.json'), damaged);
    assert.throws(() => tasks.list(a), { code: 'TASKS_UNREADABLE' }, damaged);
    assert.throws(() => tasks.add(a, { text: 'x' }), { code: 'TASKS_UNREADABLE' });
    assert.equal(readFileSync(brain.file(a, 'tasks.json'), 'utf8'), damaged);
  }
  assert.equal(tasks.list(b).length, 1);
});

test('words that say nothing about a task never find one, unless they are the whole task', () => {
  const { tasks, a } = lists();
  tasks.add(a, { text: 'prepare the slides for today' });
  tasks.add(a, { text: 'print it' });
  const found = said => tasks.find(a, said).map(t => t.n);
  for (const said of ['for today', 'it', 'with that for now', 'the']) assert.deepEqual(found(said), [], said);
  assert.deepEqual([found('the slides'), found('slides for today'), found('print it')], [[1], [1], [2]]);
  tasks.add(a, { text: 'do it' });
  assert.deepEqual(found('do it'), [3]);
});

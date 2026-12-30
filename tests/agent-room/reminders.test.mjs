import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Brain } from '../../scripts/agent-room/brain.mjs';
import { Reminders, visionReminders } from '../../scripts/agent-room/reminders.mjs';
import { tempRoom, testSettings } from './helpers.mjs';

const ms = local => new Date(local).getTime(); // no zone in the text, so local time
const at = local => new Date(local).toISOString();

function lists() {
  const { buildsRoot } = tempRoom();
  const brain = new Brain(testSettings(buildsRoot));
  return { brain, reminders: new Reminders(brain), tasks: brain.create({ name: 'Tasks' }), file: join(brain.settings.brainRoot, 'reminders.json') };
}

test('a reminder missed while the PC was off shows once, marked late', () => {
  const { reminders, tasks } = lists();
  const r = reminders.add({ path: tasks.id, text: 'Write the log', at: at('2026-12-22T08:00'), repeat: 'daily' }, ms('2026-12-21T12:00'));
  const due = reminders.tick(ms('2026-12-25T09:00'));
  assert.deepEqual(due.map(d => [d.id, d.late, d.at]), [[r.id, true, at('2026-12-25T08:00')]]);
  assert.deepEqual(reminders.tick(ms('2026-12-25T09:01')), []);
});

test('marking the same one done twice does not skip a day', () => {
  const { reminders, tasks } = lists();
  const { id } = reminders.add({ path: tasks.id, text: 'Write the log', at: at('2026-12-22T08:00'), repeat: 'daily' }, ms('2026-12-21T12:00'));
  assert.equal(reminders.done(id, null, ms('2026-12-22T07:00')).at, at('2026-12-22T08:00'), 'not due yet, so nothing to do');
  const [due] = reminders.tick(ms('2026-12-22T08:00'));
  assert.equal(due.late, false);
  reminders.done(id, due.dueSince, ms('2026-12-22T08:05'));
  reminders.done(id, due.dueSince, ms('2026-12-22T08:06'));
  const [next] = reminders.list();
  assert.deepEqual([next.at, next.dueSince, next.doneAt, next.lastDone], [at('2026-12-23T08:00'), null, null, at('2026-12-22T08:05')]);
});

test('a daily one still open when its next time comes is due again, as one entry', () => {
  const { reminders, tasks } = lists();
  reminders.add({ path: tasks.id, text: 'Write the log', at: at('2026-12-22T08:00'), repeat: 'daily' }, ms('2026-12-21T12:00'));
  const [first] = reminders.tick(ms('2026-12-22T08:00'));
  const [second] = reminders.tick(ms('2026-12-23T08:00'));
  assert.equal(second.at, at('2026-12-23T08:00'));
  assert.notEqual(second.dueSince, first.dueSince);
  assert.equal(reminders.list().length, 1);
});

test('a reminder for one time never fires again once it is done, also when done early', () => {
  const { reminders, tasks } = lists();
  const add = text => reminders.add({ path: tasks.id, text, at: at('2026-12-22T08:00') }, ms('2026-12-21T12:00')).id;
  const [early, late] = [add('early'), add('late')];
  reminders.done(early, null, ms('2026-12-22T07:00'));
  assert.deepEqual(reminders.tick(ms('2026-12-22T08:00')).map(r => r.id), [late]);
  reminders.done(late, null, ms('2026-12-22T08:01')); // from a page that was opened before it was due
  assert.deepEqual(reminders.tick(ms('2026-12-23T08:00')), []);
  assert.deepEqual(reminders.list().map(r => [r.text, r.doneAt]), [['late', at('2026-12-22T08:01')], ['early', at('2026-12-22T07:00')]]);
});

test('weekly keeps its weekday, and weekdays never start on a Saturday', () => {
  const { reminders, tasks } = lists();
  const add = (time, repeat) => reminders.add({ path: tasks.id, text: repeat, at: at(time), repeat }, ms('2026-12-21T12:00'));
  const weekly = add('2026-12-25T16:00', 'weekly');
  assert.equal(add('2026-12-26T09:00', 'weekdays').at, at('2026-12-28T09:00'));
  const [due] = reminders.tick(ms('2026-12-25T16:00'));
  assert.equal(reminders.done(weekly.id, due.dueSince, ms('2026-12-27T10:00')).at, at('2027-01-01T16:00'));
});

test('open ones come first, by time', () => {
  const { reminders, tasks } = lists();
  for (const [text, time] of [['b', '2026-12-24T08:00'], ['a', '2026-12-23T08:00']]) reminders.add({ path: tasks.id, text, at: at(time) }, ms('2026-12-21T12:00'));
  assert.deepEqual(reminders.list().map(r => r.text), ['a', 'b']);
});

test('a reminder needs a text, a time ahead and a repeat Hub knows', () => {
  const { reminders, tasks, file } = lists();
  const good = { path: tasks.id, text: 'x', at: at('2026-12-22T08:00') };
  for (const bad of [{ text: ' ' }, { text: 'x'.repeat(301) }, { text: 7 }, { at: at('2026-12-21T11:00') }, { at: 'soon' }, { repeat: 'hourly' }]) {
    assert.throws(() => reminders.add({ ...good, ...bad }, ms('2026-12-21T12:00')), { code: 'REMINDER_INVALID' }, JSON.stringify(bad).slice(0, 40));
  }
  assert.equal(existsSync(file), false);
  assert.throws(() => reminders.done('r-000000000000', null), { code: 'REMINDER_UNKNOWN' });
  assert.throws(() => reminders.remove('r-000000000000'), { code: 'REMINDER_UNKNOWN' });
});

test('an archived path\'s reminders wait until it is restored, and a deleted path takes its own along', () => {
  const { brain, reminders, tasks } = lists();
  const other = brain.create({ name: 'Hub' });
  for (const path of [tasks, other]) reminders.add({ path: path.id, text: path.name, at: at('2026-12-22T08:00') }, ms('2026-12-21T12:00'));
  brain.update(tasks.id, { archived: true });
  assert.deepEqual(reminders.tick(ms('2026-12-22T08:00')).map(r => r.text), ['Hub']);
  brain.update(tasks.id, { archived: false });
  assert.deepEqual(reminders.tick(ms('2026-12-22T09:00')).map(r => [r.text, r.late]), [['Tasks', true]]);
  reminders.dropPath(tasks.id);
  assert.deepEqual(reminders.list().map(r => r.text), ['Hub']);
});

test('done ones are kept for 30 days', () => {
  const { reminders, tasks } = lists();
  const { id } = reminders.add({ path: tasks.id, text: 'old', at: at('2026-12-22T08:00') }, ms('2026-12-21T12:00'));
  reminders.done(id, null, ms('2026-12-22T08:00'));
  reminders.add({ path: tasks.id, text: 'new', at: at('2027-02-02T08:00') }, ms('2027-02-01T12:00'));
  assert.deepEqual(reminders.list().map(r => r.text), ['new']);
});

test('a damaged file is reported and never overwritten; no file is an empty list and creates nothing', () => {
  const { reminders, tasks, file } = lists();
  assert.deepEqual([reminders.list(), reminders.tick(Date.now()), existsSync(file)], [[], [], false]);
  reminders.dropPath(tasks.id);
  assert.equal(existsSync(file), false);
  for (const damaged of ['{oops', '{"items": 1}', '[{"id": "r-1", "text": "no time"}]', '[null]']) {
    writeFileSync(file, damaged);
    assert.throws(() => reminders.list(), { code: 'REMINDERS_UNREADABLE' }, damaged);
    assert.throws(() => reminders.add({ path: tasks.id, text: 'x', at: at('2026-12-22T08:00') }, ms('2026-12-21T12:00')), { code: 'REMINDERS_UNREADABLE' });
    assert.equal(readFileSync(file, 'utf8'), damaged);
  }
});

test('Vision\'s own open reminders are read and never changed', () => {
  const dir = join(tempRoom().dataDir, 'vision');
  assert.deepEqual(visionReminders(dir), []);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'promises.json');
  const promise = { id: 'a', what: 'send the slides', created: '2026-12-21T09:00:00', next: '2026-12-22T10:00:00', timed: false, status: 'open' };
  const text = JSON.stringify([promise, { ...promise, status: 'done' }, { ...promise, next: 'soon' }, null, { ...promise, what: 'call', next: '2026-12-21T10:00:00' }]);
  writeFileSync(file, text);
  assert.deepEqual(visionReminders(dir), [{ text: 'call', at: at('2026-12-21T10:00:00') }, { text: 'send the slides', at: at('2026-12-22T10:00:00') }]);
  assert.equal(readFileSync(file, 'utf8'), text);
  writeFileSync(file, '{oops');
  assert.deepEqual(visionReminders(dir), []);
  assert.equal(readFileSync(file, 'utf8'), '{oops');
});

test('later moves only the open one; a repeating one keeps its own time afterwards', () => {
  const { reminders, tasks } = lists();
  const { id } = reminders.add({ path: tasks.id, text: 'Write the log', at: at('2026-12-22T08:00'), repeat: 'daily' }, ms('2026-12-21T12:00'));
  const [due] = reminders.tick(ms('2026-12-22T08:00'));
  const moved = reminders.later(id, { at: at('2026-12-22T09:05'), dueSince: due.dueSince }, ms('2026-12-22T08:05'));
  assert.deepEqual([moved.at, moved.dueSince, moved.late], [at('2026-12-22T09:05'), null, false]);
  assert.deepEqual(reminders.tick(ms('2026-12-22T09:04')), []);
  const [again] = reminders.tick(ms('2026-12-22T09:05'));
  assert.equal(again.at, at('2026-12-22T09:05'));
  assert.deepEqual(reminders.tick(ms('2026-12-22T09:06')), []);
  assert.equal(reminders.done(id, again.dueSince, ms('2026-12-22T09:10')).at, at('2026-12-23T08:00'));
  assert.deepEqual(reminders.tick(ms('2026-12-23T08:00')).map(r => r.at), [at('2026-12-23T08:00')]);
});

test('one moved past its next time is told once, then goes on as before', () => {
  const { reminders, tasks } = lists();
  const { id } = reminders.add({ path: tasks.id, text: 'Write the log', at: at('2026-12-22T08:00'), repeat: 'daily' }, ms('2026-12-21T12:00'));
  const [due] = reminders.tick(ms('2026-12-22T08:00'));
  reminders.later(id, { at: at('2026-12-23T10:00'), dueSince: due.dueSince }, ms('2026-12-22T08:05'));
  assert.deepEqual(reminders.tick(ms('2026-12-23T08:00')), []);
  assert.deepEqual(reminders.tick(ms('2026-12-23T10:00')).map(r => r.at), [at('2026-12-23T10:00')]);
  // Nobody answers it: its next own time is the 24th at 8.
  assert.deepEqual(reminders.tick(ms('2026-12-23T23:00')), []);
  assert.deepEqual(reminders.tick(ms('2026-12-24T08:00')).map(r => r.at), [at('2026-12-24T08:00')]);
  // Missed for days after a move: once, as the latest of them.
  reminders.later(id, { at: at('2026-12-24T12:00'), dueSince: reminders.list()[0].dueSince }, ms('2026-12-24T08:01'));
  assert.deepEqual(reminders.tick(ms('2026-12-27T09:00')).map(r => [r.at, r.late]), [[at('2026-12-27T08:00'), true]]);
});

test('one that is not due yet can be moved too, also to an earlier time', () => {
  const { reminders, tasks } = lists();
  const now = ms('2026-12-21T12:00');
  const daily = reminders.add({ path: tasks.id, text: 'daily', at: at('2026-12-22T08:00'), repeat: 'daily' }, now);
  const once = reminders.add({ path: tasks.id, text: 'once', at: at('2026-12-25T08:00') }, now);
  reminders.later(daily.id, { at: at('2026-12-22T07:00') }, now);
  reminders.later(once.id, { at: at('2026-12-26T08:00') }, now);
  const [due] = reminders.tick(ms('2026-12-22T07:00'));
  assert.equal(due.text, 'daily');
  assert.deepEqual(reminders.tick(ms('2026-12-22T08:00')), [], 'it stood for the one at 8');
  assert.equal(reminders.done(daily.id, due.dueSince, ms('2026-12-22T08:01')).at, at('2026-12-23T08:00'));
  assert.equal(reminders.list().find(r => r.id === once.id).at, at('2026-12-26T08:00'));
});

test('later is refused for a time that is over and for one that is done, and a second click changes nothing', () => {
  const { reminders, tasks } = lists();
  const { id } = reminders.add({ path: tasks.id, text: 'Call back', at: at('2026-12-22T08:00') }, ms('2026-12-21T12:00'));
  const [due] = reminders.tick(ms('2026-12-22T08:00'));
  for (const wrong of [at('2026-12-22T08:00'), 'soon', undefined]) assert.throws(() => reminders.later(id, { at: wrong, dueSince: due.dueSince }, ms('2026-12-22T08:05')), { code: 'REMINDER_INVALID' });
  reminders.later(id, { at: at('2026-12-22T09:05'), dueSince: due.dueSince }, ms('2026-12-22T08:05'));
  assert.equal(reminders.later(id, { at: at('2026-12-22T09:06'), dueSince: due.dueSince }, ms('2026-12-22T08:06')).at, at('2026-12-22T09:05'));
  const [second] = reminders.tick(ms('2026-12-22T09:05'));
  reminders.done(id, second.dueSince, ms('2026-12-22T09:06'));
  assert.throws(() => reminders.later(id, { at: at('2026-12-23T08:00'), dueSince: null }, ms('2026-12-22T09:07')), { code: 'REMINDER_INVALID', message: /already done/ });
});

test('one of a path that rests can be moved, and comes when the path is back', () => {
  const { brain, reminders, tasks } = lists();
  const { id } = reminders.add({ path: tasks.id, text: 'Call back', at: at('2026-12-22T08:00') }, ms('2026-12-21T12:00'));
  brain.update(tasks.id, { archived: true });
  reminders.later(id, { at: at('2026-12-23T08:00') }, ms('2026-12-21T12:00'));
  assert.deepEqual(reminders.tick(ms('2026-12-23T08:00')), []);
  brain.update(tasks.id, { archived: false });
  assert.deepEqual(reminders.tick(ms('2026-12-23T08:01')).map(r => r.id), [id]);
});

test('a reminder can be changed: its time, its words, how often', () => {
  const { reminders, tasks } = lists();
  const now = ms('2026-12-21T12:00');
  const { id } = reminders.add({ path: tasks.id, text: 'Write the log', at: at('2026-12-22T08:00'), repeat: 'daily', sources: ['work-aaaaaa'] }, now);
  const [due] = reminders.tick(ms('2026-12-22T08:00'));
  assert.deepEqual(reminders.change(id, { text: 'Write the log' }, ms('2026-12-22T08:01')).sources, ['work-aaaaaa'], 'the same words stay as private as they were');
  // New words alone leave it due, and are the owner's own.
  const words = reminders.change(id, { text: '  Write   the report ' }, ms('2026-12-22T08:01'));
  assert.deepEqual([words.text, words.dueSince, words.sources], ['Write the report', due.dueSince, []]);
  const time = reminders.change(id, { at: at('2026-12-23T18:00') }, ms('2026-12-22T08:02'));
  assert.deepEqual([time.at, time.dueSince, time.repeat], [at('2026-12-23T18:00'), null, 'daily']);
  const [next] = reminders.tick(ms('2026-12-23T18:00'));
  assert.equal(reminders.done(id, next.dueSince, ms('2026-12-23T18:01')).at, at('2026-12-24T18:00'), 'the new time is its rhythm from now on');
  // 26 December 2026 is a Saturday.
  assert.equal(reminders.change(id, { at: at('2026-12-26T08:00'), repeat: 'weekdays' }, now).at, at('2026-12-28T08:00'));
  const before = reminders.list()[0];
  for (const wrong of [{ at: at('2026-12-20T08:00') }, { text: ' ' }, { text: 'x'.repeat(301) }, { repeat: 'yearly' }, {}]) assert.throws(() => reminders.change(id, wrong, now), { code: 'REMINDER_INVALID' });
  assert.deepEqual(reminders.list()[0], before);
  reminders.change(id, { repeat: 'once' }, now);
  reminders.done(id, null, now);
  assert.throws(() => reminders.change(id, { text: 'x' }, now), { code: 'REMINDER_INVALID', message: /already done/ });
});

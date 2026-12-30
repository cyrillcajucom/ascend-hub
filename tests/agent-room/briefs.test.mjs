import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { Briefs } from '../../scripts/agent-room/briefs.mjs';
import { briefPrompt } from '../../scripts/agent-room/brain-prompt.mjs';
import { EXECUTIVE } from '../../scripts/agent-room/brain.mjs';
import { desk, makeDiary } from './desk-helpers.mjs';

const at = (time, day = 24) => { const [h, m] = time.split(':').map(Number); return new Date(2026, 11, day, h, m).getTime(); };
const iso = (...when) => new Date(at(...when)).toISOString();

function setUp(respond = () => ({ text: 'Start with the report.' }), { sessions = () => [], ...options } = {}) {
  const d = desk(respond, { room: { now: () => at('08:00') }, ...options });
  return { ...d, briefs: new Briefs({ brain: d.brain, tasks: d.lists, reminders: d.reminders, trackers: d.trackers, sessions }) };
}

test('briefs are off until a time is set, and looking creates nothing', () => {
  const { briefs, brain } = setUp();
  assert.deepEqual([briefs.times(), briefs.due(at('08:00')), existsSync(brain.file(EXECUTIVE))], [{ morning: null, evening: null }, null, false]);
  assert.deepEqual(briefs.setTimes({ morning: '08:00', evening: '' }), { morning: '08:00', evening: null });
  assert.deepEqual(briefs.times(), { morning: '08:00', evening: null });
  for (const wrong of ['8', '24:00', '08:60', 800, '08:00 ']) assert.throws(() => briefs.setTimes({ morning: wrong, evening: null }), { code: 'BRIEF_TIME_INVALID' });
  assert.deepEqual(briefs.times(), { morning: '08:00', evening: null });
});

test('a brief is due for four hours after its time, once a day, and never past midnight', () => {
  const { briefs } = setUp();
  briefs.setTimes({ morning: '08:00', evening: '22:00' });
  assert.deepEqual(['07:59', '08:00', '12:00', '12:01', '21:59', '22:00', '23:59'].map(t => briefs.due(at(t))), [null, 'morning', 'morning', null, null, 'evening', 'evening']);
  assert.equal(briefs.due(at('00:30', 25)), null);
  briefs.sent('morning', at('08:00'));
  briefs.setTimes({ morning: '09:00', evening: '22:00' });
  assert.deepEqual([briefs.due(at('09:30')), briefs.due(at('22:00')), briefs.due(at('09:30', 25))], [null, 'evening', 'morning']);
});

test('a damaged briefs file means off, says so, and a new time repairs it', () => {
  const { briefs, brain } = setUp();
  mkdirSync(dirname(brain.file(EXECUTIVE, 'briefs.json')), { recursive: true });
  for (const text of ['{oops', '[]', '3']) {
    writeFileSync(brain.file(EXECUTIVE, 'briefs.json'), text);
    assert.deepEqual([briefs.times(), briefs.due(at('08:00'))], [{ morning: null, evening: null }, null]);
    assert.match(briefs.today(at('08:00')).problems.join(), /briefs\.json/);
  }
  briefs.setTimes({ morning: '08:00', evening: null });
  assert.deepEqual([briefs.due(at('08:00')), briefs.today(at('08:00')).problems], ['morning', []]);
});

test('the morning facts are what is due, what comes today, Vision\'s own reminders and the open tasks', () => {
  const { briefs, brain, settings, reminders, lists, work, tasks, hub } = setUp();
  reminders.add({ path: tasks.id, text: 'submit the log', at: iso('07:00') }, at('06:00'));
  reminders.add({ path: EXECUTIVE, text: 'call home', at: iso('11:00') }, at('06:00'));
  reminders.add({ path: EXECUTIVE, text: 'not today', at: iso('11:00', 25) }, at('06:00'));
  reminders.tick(at('07:10'));
  mkdirSync(settings.visionData, { recursive: true });
  writeFileSync(join(settings.visionData, 'promises.json'), JSON.stringify([{ what: 'send the slides', next: iso('10:00'), status: 'open' }, { what: 'next week', next: iso('10:00', 30), status: 'open' }]));
  lists.add(tasks.id, { text: 'write the report', sources: [work.id] }, at('06:00'));
  lists.add(hub.id, { text: 'old one' }, at('06:00'));
  lists.set(hub.id, 1, true, at('06:30'));
  assert.deepEqual(briefs.facts('morning', at('08:00')), [
    { text: 'Reminder, due since 07:00: submit the log (Work / Tasks)', sources: [tasks.id] },
    { text: 'Reminder at 11:00: call home', sources: [] },
    { text: 'Vision reminds you at 10:00: send the slides', sources: [] },
    { text: 'Task: write the report (Work / Tasks)', sources: [tasks.id, work.id] },
  ]);
  for (let i = 0; i < 25; i++) lists.add(hub.id, { text: `job ${i}` }, at('06:00'));
  const many = briefs.facts('morning', at('08:00'));
  assert.deepEqual([many.length, many.at(-1).text], [24, 'And 6 more open tasks.']);
  assert.deepEqual(many.at(-1).sources, [hub.id]);
  brain.update(work.id, { archived: true });
  assert.doesNotMatch(JSON.stringify(briefs.facts('morning', at('08:00'))), /submit|report/);
});

test('the evening facts are only what was recorded today', () => {
  const sessions = since => { assert.equal(since, at('00:00')); return [{ title: 'Add a dark mode', stage: 'done' }, { title: 'Old idea', stage: 'stopped' }]; };
  const { briefs, brain, settings, reminders, lists, trackers, tasks, hub, projects, work } = setUp(undefined, { sessions });
  for (const text of ['today', 'yesterday', 'open']) lists.add(tasks.id, { text }, at('06:00', 22));
  lists.set(tasks.id, 1, true, at('10:00'));
  lists.set(tasks.id, 2, true, at('10:00', 23));
  const once = reminders.add({ path: EXECUTIVE, text: 'call home', at: iso('09:00') }, at('06:00'));
  const daily = reminders.add({ path: hub.id, text: 'stand up', at: iso('09:00'), repeat: 'daily' }, at('06:00'));
  reminders.add({ path: hub.id, text: 'never done', at: iso('09:00') }, at('06:00'));
  const [first] = reminders.tick(at('09:01'));
  reminders.done(once.id, first.dueSince, at('09:05'));
  reminders.done(daily.id, first.dueSince, at('09:06'));
  brain.update(hub.id, { tracker: 'weight' });
  trackers.add(hub.id, 'weight', { kg: 71 }, { now: at('07:00', 23) });
  trackers.add(hub.id, 'weight', { kg: 70 }, { now: at('07:00'), sources: [tasks.id] });
  makeDiary(settings);
  for (const p of [projects, work]) brain.update(p.id, { tracker: 'calories' });
  trackers.add(work.id, 'calories', { ml: 500 }, { now: at('07:30') });
  assert.deepEqual(briefs.facts('evening', at('21:00')), [
    { text: 'Task done: today (Work / Tasks)', sources: [tasks.id] },
    { text: 'Reminder done: call home', sources: [] },
    { text: 'Reminder done: stand up (Projects / Hub)', sources: [hub.id] },
    { text: 'Logged: 70 kg (Projects / Hub)', sources: [hub.id, tasks.id] },
    { text: 'Logged: water, 500 ml (Work)', sources: [work.id, projects.id] },
    { text: 'Agent Room, done: Add a dark mode', sources: [] },
    { text: 'Agent Room, stopped: Old idea', sources: [] },
  ]);
});

test('the whole list is posted at once, and Claude adds two sentences about what it may read', async () => {
  const gate = Promise.withResolvers();
  const { briefs, brain, chat, calls, lists, tasks, hub } = setUp(async () => { await gate.promise; return { text: 'Start with the logo.' }; });
  lists.add(tasks.id, { text: 'SECRET job' });
  lists.add(hub.id, { text: 'draw the logo' });
  lists.add(hub.id, { text: 'pass on SECRET words', sources: [tasks.id] });
  brain.update(tasks.id, { agents: ['codex'] });
  assert.equal(chat.brief('morning', briefs.facts('morning', at('08:00'))), true);
  const [list] = brain.chat(EXECUTIVE);
  assert.deepEqual([list.from, list.brief, list.text], ['hub', 'morning', 'Your day:\n- Task: SECRET job (Work / Tasks)\n- Task: draw the logo (Projects / Hub)\n- Task: pass on SECRET words (Projects / Hub)']);
  assert.equal(chat.brief('morning', []), false, 'the Executive is busy');
  gate.resolve();
  await chat.settled(EXECUTIVE);
  assert.deepEqual([calls.length, calls[0].agent, calls[0].args.includes('haiku')], [1, 'claude', true]);
  assert.match(calls[0].prompt, /draw the logo[\s\S]*2 more lines/);
  assert.doesNotMatch(calls[0].prompt, /SECRET/);
  const said = brain.chat(EXECUTIVE).at(-1);
  assert.deepEqual([said.from, said.text, said.sources], ['claude', 'Start with the logo.', [hub.id]]);
  chat.ask(EXECUTIVE, { text: 'and then?' });
  await chat.settled(EXECUTIVE);
  assert.doesNotMatch(calls.at(-1).prompt, /SECRET/);
});

test('when Claude fails the list stands alone, and with no facts no AI is asked', async () => {
  const { briefs, brain, chat, calls, lists, hub } = setUp(() => ({ ok: false }));
  assert.equal(chat.brief('morning', briefs.facts('morning', at('08:00'))), true);
  assert.equal(chat.brief('evening', briefs.facts('evening', at('21:00'))), true);
  assert.deepEqual([brain.chat(EXECUTIVE).map(m => m.text), calls.length], [['Nothing is planned for today.', 'Nothing was finished or logged today.'], 0]);
  lists.add(hub.id, { text: 'draw the logo' });
  chat.brief('morning', briefs.facts('morning', at('08:00')));
  await chat.settled(EXECUTIVE);
  assert.deepEqual([calls.length, brain.chat(EXECUTIVE).length], [1, 3]);
});

test('at most three goals of 1 to 200 characters, and they survive new brief times and a sent brief', () => {
  const { briefs } = setUp();
  assert.deepEqual([briefs.goals(), briefs.today(at('08:00')).today.goals], [[], []]);
  assert.deepEqual(briefs.setGoals([' Finish the\nlogin page ', 'Answer Alex']), ['Finish the login page', 'Answer Alex']);
  for (const wrong of [['a', 'b', 'c', 'd'], ['x'.repeat(201)], [' '], [3], 'a', null]) assert.throws(() => briefs.setGoals(wrong), { code: 'GOALS_INVALID' });
  briefs.setTimes({ morning: '08:00' });
  briefs.sent('morning', at('08:00'));
  assert.deepEqual([briefs.goals(), briefs.times().morning, briefs.due(at('08:01'))], [['Finish the login page', 'Answer Alex'], '08:00', null]);
  briefs.setGoals(['Only one']);
  assert.deepEqual([briefs.times().morning, briefs.due(at('08:01')), briefs.today(at('08:00')).today.goals], ['08:00', null, ['Only one']]);
  assert.deepEqual(briefs.setGoals([]), []);
});

test('the evening summary begins with the goals, and Claude says what was done for each', async () => {
  const { briefs, brain, chat, calls, lists, tasks } = setUp(() => ({ text: 'The login page: nothing on the list.' }));
  briefs.setGoals(['Finish the login page']);
  assert.deepEqual(briefs.facts('morning', at('08:00')), []);
  assert.deepEqual(briefs.facts('evening', at('21:00')), [{ text: 'Goal: Finish the login page', sources: [] }]);
  chat.brief('evening', briefs.facts('evening', at('21:00')));
  await chat.settled(EXECUTIVE);
  assert.equal(brain.chat(EXECUTIVE)[0].text, 'Today:\n- Goal: Finish the login page\nNothing was finished or logged today.');
  assert.match(calls[0].prompt, /for each goal/i);
  lists.add(tasks.id, { text: 'draw the logo' }, at('06:00'));
  lists.set(tasks.id, 1, true, at('10:00'));
  const facts = briefs.facts('evening', at('21:00'));
  assert.deepEqual(facts.map(f => f.text), ['Goal: Finish the login page', 'Task done: draw the logo (Work / Tasks)']);
  chat.brief('evening', facts);
  await chat.settled(EXECUTIVE);
  assert.doesNotMatch(brain.chat(EXECUTIVE).at(-2).text, /Nothing was finished/);
  assert.doesNotMatch(briefPrompt({ kind: 'evening', facts: ['Task done: draw the logo'] }), /goal/i);
});

test('Today has the due, the next seven days, Vision\'s and the open tasks', () => {
  const { briefs, reminders, lists, tasks, hub } = setUp();
  reminders.add({ path: tasks.id, text: 'submit the log', at: iso('07:00') }, at('06:00'));
  for (const text of ['a', 'b', 'c']) reminders.add({ path: hub.id, text, at: iso('12:00', 30) }, at('06:00'));
  for (let d = 0; d < 12; d++) reminders.add({ path: EXECUTIVE, text: `r${d}`, at: new Date(at('12:00') + d * 12 * 60 * 60_000).toISOString() }, at('06:00'));
  reminders.add({ path: EXECUTIVE, text: 'far', at: iso('09:00', 31) }, at('06:00'));
  reminders.tick(at('07:01'));
  for (let i = 0; i < 52; i++) lists.add(hub.id, { text: `job ${i}` }, at('06:00'));
  const { today, problems } = briefs.today(at('08:00'));
  assert.deepEqual([today.due.map(r => [r.text, r.pathName]), today.next.length, today.moreNext, today.next[0].text, today.next[0].pathName], [[['submit the log', 'Work / Tasks']], 10, 3, 'r0', 'Executive']);
  assert.deepEqual([today.tasks.length, today.moreTasks, today.tasks[0]], [50, 2, { path: hub.id, pathName: 'Projects / Hub', n: 1, text: 'job 0', kind: 'task' }]);
  assert.deepEqual([today.vision, today.briefs, problems], [[], { morning: null, evening: null }, []]);
});

test('a brief that waits for its turn obeys a path that refuses Claude meanwhile', async () => {
  const gate = Promise.withResolvers();
  const { briefs, brain, chat, calls, lists, tasks, hub, work } = setUp(async () => { await gate.promise; return { text: 'ok' }; });
  lists.add(tasks.id, { text: 'SECRET job' });
  lists.add(hub.id, { text: 'draw the logo' });
  for (const p of [work, hub]) chat.ask(p.id, { text: 'hi' }); // both slots are taken
  assert.equal(chat.brief('morning', briefs.facts('morning', at('08:00'))), true);
  brain.update(tasks.id, { agents: ['codex'] });
  gate.resolve();
  await chat.settled(EXECUTIVE);
  assert.match(calls.at(-1).prompt, /draw the logo[\s\S]*1 more line/);
  assert.doesNotMatch(calls.at(-1).prompt, /SECRET/);
});

const inHouse = (d, own) => { d.brain.settings.house = true; const file = d.brain.file(EXECUTIVE, 'house.json'); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(own)); };

test('in the house a brief has five parts, what needs the owner first, and asks no AI when nothing changed', async () => {
  const d = setUp(), { briefs, brain } = d;
  const path = brain.create({ name: 'Lamp' });
  inHouse(d, { here: at('07:00'), needs: [1, 2, 3, 4].map(n => ({ text: `Order ${n}`, sources: [] })), changed: [{ text: 'old', at: at('06:00', 23) }, { text: 'Lamp: 2 entries', at: at('07:00'), sources: [path.id] }], looked: [{ text: '1 assistant' }], missed: [] });
  for (const n of [1, 2, 3, 4]) d.lists.add(path.id, { text: `Step ${n}` }, at('06:00'));
  const facts = briefs.facts('morning', at('08:00'), at('08:00', 23));
  assert.deepEqual([...new Set(facts.map(f => f.part))], ['Needs you', 'What changed', 'Looked at', 'Next']);
  const of = part => facts.filter(f => f.part === part).map(f => f.text);
  assert.deepEqual(of('Needs you'), ['Order 1', 'Order 2', 'Order 3', 'And 1 more on Today.']);
  assert.deepEqual(of('What changed'), ['Lamp: 2 entries']);
  assert.deepEqual(of('Next'), ['Step 1 (Lamp)', 'Step 2 (Lamp)', 'Step 3 (Lamp)']);
  assert.deepEqual(facts.find(f => f.text === 'Lamp: 2 entries').sources, [path.id]);
  inHouse(d, { here: at('07:00') });
  let asked = 0;
  d.chat.start = () => { asked++; };
  d.chat.brief('morning', briefs.facts('morning', at('08:00')));
  assert.match(brain.chat(EXECUTIVE).at(-1).text, /^\*\*Looked at\*\*\n\n- 5 paths, 4 open tasks, 0 reminders\n\n\*\*Next\*\*\n\n- Step 1/);
  assert.equal(asked, 0);
  inHouse(d, { here: at('07:00'), needs: [{ text: 'Order 1' }] });
  d.chat.brief('morning', briefs.facts('morning', at('08:00')));
  assert.equal(asked, 1);
});

test('after days away there is one brief, and it comes when somebody is there again', () => {
  const d = setUp(), { briefs } = d;
  briefs.setTimes({ morning: '08:00', evening: '20:00' });
  inHouse(d, { here: at('08:30', 1) });
  assert.equal(briefs.due(at('20:00', 1)), 'evening');
  briefs.sent('evening', at('20:00', 1));
  assert.deepEqual([briefs.due(at('08:00', 2)), briefs.next(at('08:00', 2)), briefs.due(at('20:00', 14))], [null, null, null]);
  inHouse(d, { here: at('15:00', 15) });
  assert.equal(briefs.due(at('15:01', 15)), 'morning', 'at once, not at the next time');
  briefs.sent('morning', at('15:01', 15));
  assert.equal(briefs.due(at('15:02', 15)), null);
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { EXECUTIVE } from '../../scripts/agent-room/brain.mjs';
import { actions, desk, makeDiary } from './desk-helpers.mjs';

const CLAUDE_LIMIT = { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: 'You\'ve hit your limit · resets 11:50pm' };

test('the Executive is a chat, not a path', () => {
  const { brain, hub } = desk(() => ({ text: 'x' }));
  assert.deepEqual(brain.get(EXECUTIVE), { id: 'executive', name: 'Executive', kind: 'executive', parent: null, looks: [], agents: ['claude'], repo: null, tracker: null, archived: false });
  assert.equal(brain.list().some(p => p.id === EXECUTIVE), false);
  for (const change of [() => brain.update(EXECUTIVE, { name: 'Boss' }), () => brain.remove(EXECUTIVE)]) assert.throws(change, { code: 'PATH_FIXED' });
  assert.throws(() => brain.create({ name: 'x', parent: EXECUTIVE }), { code: 'PATH_PARENT_INVALID' });
  assert.throws(() => brain.update(hub.id, { looks: [EXECUTIVE] }), { code: 'PATH_LOOKS_INVALID' });
});

test('it reads every active path that allows Claude', () => {
  const { brain, work, tasks, projects, hub } = desk(() => ({ text: 'x' }));
  brain.update(tasks.id, { agents: ['codex'] });
  brain.update(projects.id, { archived: true });
  assert.deepEqual(brain.sources(EXECUTIVE).map(p => p.id), [work.id]);
  assert.deepEqual(brain.readers(EXECUTIVE), ['claude']);
  assert.equal(brain.get(hub.id).archived, true);
});

test('asking on an empty Desk works and makes only its own folder', async () => {
  const { settings, brain, chat, work, tasks, projects, hub, calls } = desk(() => ({ text: 'Hello.' }));
  for (const p of [tasks, hub, work, projects]) { brain.update(p.id, { archived: true }); brain.remove(p.id); }
  settings.brainRoot = join(settings.brainRoot, 'fresh');
  assert.deepEqual([brain.chat(EXECUTIVE), brain.notes(EXECUTIVE).text, existsSync(settings.brainRoot)], [[], '', false]);
  chat.ask(EXECUTIVE, { text: 'hi' });
  await chat.settled(EXECUTIVE);
  assert.equal(brain.chat(EXECUTIVE).at(-1).text, 'Hello.');
  assert.deepEqual(readdirSync(settings.brainRoot).filter(f => !f.startsWith('.git')), ['executive']);
  assert.match(calls[0].prompt, /no paths yet/);
  chat.ask(EXECUTIVE, { text: 'task buy paper' });
  assert.equal(brain.chat(EXECUTIVE).at(-1).text, 'Add a path first.');
});

test('a task typed to the Executive lands in the path with the list, without any AI', async () => {
  const { tasksOf, tasks, calls, ask, act, executive } = desk(() => ({ text: 'x' }));
  await ask(tasks, 'task read the handbook');
  const answer = await ask(executive, 'task write the weekly report');
  assert.equal(calls.length, 0);
  assert.deepEqual(tasksOf(tasks).map(t => t.text), ['read the handbook', 'write the weekly report']);
  assert.deepEqual([answer.actions[0].path, answer.text], [tasks.id, 'Added to Work / Tasks.']);
  act(executive, answer, 1, 'undo');
  assert.deepEqual(tasksOf(tasks).map(t => t.text), ['read the handbook']);
});

test('a path named at the end takes the entry; a name that two paths have does not count', async () => {
  const { brain, projects, hub, tasks, tasksOf, reminders, lists, ask, executive } = desk(() => ({ text: 'x' }));
  await ask(tasks, 'task read the handbook');
  await ask(executive, 'task draw the logo in Projects / hub');
  await ask(executive, 'task call Alex in projects');
  assert.deepEqual([tasksOf(hub).map(t => t.text), tasksOf(projects).map(t => t.text)], [['draw the logo'], ['call Alex']]);
  await ask(executive, 'done handbook in Tasks');
  assert.ok(tasksOf(tasks)[0].doneAt);
  for (const text of ['remind me tomorrow at 9 to call the bank in Tasks', 'remind me to call the bank tomorrow at 10 in Tasks', 'remind me tomorrow at 11 to call home']) await ask(executive, text);
  assert.deepEqual(reminders.list().map(r => [r.text, r.path]), [['call the bank', tasks.id], ['call the bank', tasks.id], ['call home', EXECUTIVE]]);
  brain.create({ name: 'Tasks', parent: projects.id });
  for (const p of [projects, hub]) for (const t of tasksOf(p)) lists.remove(p.id, t.n);
  await ask(executive, 'task sort it in Tasks');
  assert.equal(tasksOf(tasks).at(-1).text, 'sort it in Tasks');
});

test('with several lists the Executive asks once, and one click closes the rest', async () => {
  const { tasks, hub, tasksOf, chat, brain, ask, act, executive } = desk(() => ({ text: 'x' }));
  const open = await ask(executive, 'task sort the photos');
  assert.deepEqual(open.actions.map(a => a.state), Array(4).fill('waiting'), 'no list yet, so every path is offered');
  for (const p of [tasks, hub]) await ask(p, 'task something');
  const answer = await ask(executive, 'task sort the photos');
  assert.match(answer.text, /^Which path is it for\?/);
  assert.deepEqual(answer.actions.map(a => [a.path, a.state]), [[tasks.id, 'waiting'], [hub.id, 'waiting']]);
  const added = act(executive, answer, 2, 'accept');
  assert.equal(added.state, 'done');
  assert.deepEqual(brain.chat(EXECUTIVE).at(-1).actions.map(a => a.state), ['undone', 'done']);
  assert.deepEqual([tasksOf(tasks).length, tasksOf(hub).map(t => t.text)], [1, ['something', 'sort the photos']]);
  assert.throws(() => chat.act(EXECUTIVE, { message: answer.id, n: 1, do: 'accept' }), { code: 'ACTION_CLOSED' });
  act(executive, answer, 2, 'undo');
  assert.equal(tasksOf(hub).length, 1);
});

test('done looks through every list, and a tracker entry finds its tracker', async () => {
  const { brain, settings, tasks, hub, tasksOf, trackers, calls, ask, executive } = desk(() => ({ text: 'x' }));
  await ask(tasks, 'task write the report');
  await ask(hub, 'task fix the report page');
  const several = await ask(executive, 'done report');
  assert.match(several.text, /write the report \(Work \/ Tasks\)[\s\S]*fix the report page \(Projects \/ Hub\)/);
  await ask(executive, 'done write the report');
  assert.ok(tasksOf(tasks)[0].doneAt);
  brain.update(hub.id, { tracker: 'gym' });
  await ask(executive, 'gym squat 80kg 3x5');
  assert.equal(trackers.recent(hub.id, 'gym')[0].text, 'squat, 80 kg, 3x5');
  const db = makeDiary(settings);
  for (const p of [tasks, brain.create({ name: 'Extra' })]) brain.update(p.id, { tracker: 'calories' });
  await ask(executive, 'water 500 ml'); // two paths, one diary: nothing to ask
  assert.deepEqual(db('select ml from water'), [{ ml: 500 }]);
  assert.equal(calls.length, 0);
});

test('its message keeps how it feels', async () => {
  const d = desk(({ prompt }) => ({ text: `Good.\n\`\`\`json\n${JSON.stringify(prompt.includes('second') ? { actions: [] } : { feeling: 'delighted' })}\n\`\`\`` }));
  assert.deepEqual([(await d.ask(d.executive, 'my first news')).feeling, 'feeling' in await d.ask(d.executive, 'my second news')], ['delighted', false]);
});

test('only Claude answers, and when it cannot, nobody else does', async () => {
  const { calls, ask, executive } = desk(({ emit }) => { emit(CLAUDE_LIMIT); return { ok: false }; }, { room: { now: () => new Date(2026, 11, 24, 10).getTime() } });
  const answer = await ask(executive, 'what is on today?');
  assert.deepEqual(calls.map(c => c.agent), ['claude']);
  assert.match(answer.text, /Claude is at its limit until \d\d:\d\d\. Reminders, Today and short entries such as "task …" still work\./);
  assert.equal(answer.failed, true);
});

test('a missing tool is named', async () => {
  const result = { ok: false, text: '', stderr: '', error: 'spawn claude.exe ENOENT', code: null, timedOut: false, aborted: false, durationMs: 1 };
  const { ask, executive } = desk(null, { room: { runTurn: async () => result } });
  assert.match((await ask(executive, 'hi')).text, /^Claude's command-line tool is not installed on this PC\. Reminders, Today/);
});

test('a Claude that is signed out says how to sign in', async () => {
  const expired = { type: 'result', is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed' };
  const { ask, executive, settings } = desk(({ emit }) => { emit(expired); return { ok: false }; });
  settings.agents.claude.command = 'C:\\Some One\\claude.exe';
  const answer = await ask(executive, 'hi');
  assert.match(answer.text, /^Claude is not signed in on this PC\. Run this in a PowerShell window, then ask again: `& "C:\\Some One\\claude\.exe" auth login`\. Reminders, Today/);
  assert.deepEqual(answer.tried.map(t => t.why), ['not signed in']);
});

test('a short question gets the quick model although the Executive reads every path', async () => {
  const { ask, executive } = desk(() => ({ text: 'ok' }));
  const answer = await ask(executive, 'what is on today?');
  assert.deepEqual([answer.model, answer.level], ['haiku', 'quick']);
});

test('its prompt has the paths with what they keep, their notes and lists, Vision\'s reminders and the Agent Room', async () => {
  const { brain, settings, tasks, hub, calls, ask, executive } = desk(() => ({ text: 'ok' }));
  brain.addNote(tasks.id, 'Mentor is Alex');
  brain.update(tasks.id, { tracker: 'weight' });
  const repo = join(settings.buildsRoot, 'site');
  mkdirSync(repo, { recursive: true });
  brain.update(hub.id, { repo });
  await ask(tasks, 'task write the report');
  await ask(executive, 'remind me tomorrow at 11 to call home');
  mkdirSync(settings.visionData, { recursive: true });
  writeFileSync(join(settings.visionData, 'promises.json'), JSON.stringify([{ id: 'a', what: 'send the slides', next: '2030-01-05T10:00:00', status: 'open' }]));
  await ask(executive, 'what is on today?');
  const { prompt } = calls.at(-1);
  for (const part of [/You are Claude, the Executive/, new RegExp(`${tasks.id} \\| Work / Tasks \\| task list, weight tracker`), new RegExp(`${hub.id} \\| Projects / Hub \\| project folder`), /- Mentor is Alex/, /- task 1: write the report/,
    /11:00: call home/, /send the slides/, /Agent Room: It is idle\./, /"type": "handoff"/, /"type": "ask", "agent": "codex"/, /"type": "start", "mode": "debate"/]) assert.match(prompt, part);
  assert.doesNotMatch(prompt, /You cannot start builds/);
});

test('a path that refuses Claude shows only its name and reminder times', async () => {
  const { brain, tasks, calls, ask, executive } = desk(() => ({ text: 'ok' }));
  brain.addNote(tasks.id, 'SECRET note');
  brain.update(tasks.id, { agents: ['codex'] });
  await ask(tasks, 'task SECRET task');
  await ask(tasks, 'remind me tomorrow at 9 to SECRET call');
  await ask(executive, 'task SECRET second task');
  await ask(executive, 'done SECRET second task');
  await ask(executive, 'done SECRET');
  await ask(executive, 'what is on today?');
  assert.match(calls.at(-1).prompt, /Tasks/);
  assert.match(calls.at(-1).prompt, /09:00/);
  assert.doesNotMatch(calls.at(-1).prompt, /SECRET/);
});

test('an entry offered to several paths stays hidden while one of them refuses Claude', async () => {
  const { brain, tasks, calls, ask, executive } = desk(() => ({ text: 'ok' }));
  brain.update(tasks.id, { agents: ['codex'] });
  await ask(executive, 'task SECRET errand');
  await ask(executive, 'what is on today?');
  assert.doesNotMatch(calls.at(-1).prompt, /SECRET/);
});

test('Claude may add, finish and log in a path, and set reminders, always with Undo', async () => {
  const at = `${new Date().getFullYear() + 1}-06-01T10:00`;
  let id;
  const { brain, tasks, hub, tasksOf, reminders, trackers, ask, act, executive } = desk(() => actions({ type: 'task', text: 'book a room', path: id }, { type: 'done', task: 1, path: 'Work / Tasks' }, { type: 'remind', text: 'the dentist', at },
    { type: 'log', values: { kg: 70 }, path: id }, { type: 'note', text: 'Likes tea', path: id }, { type: 'task', text: 'x', path: 'Nowhere' }, { type: 'task', text: 'y' }, { type: 'note', text: 'Is an early bird' }, { type: 'new-path', name: 'Garden' }));
  id = tasks.id;
  brain.update(tasks.id, { tracker: 'weight' });
  await ask(tasks, 'task write the report');
  await ask(hub, 'task other list');
  const answer = await ask(executive, 'sort it out');
  assert.deepEqual(answer.actions.map(a => [a.type, a.state, a.path]), [['task', 'done', id], ['done', 'done', id], ['remind', 'done', undefined], ['log', 'done', id], ['note', 'refused', undefined], ['task', 'refused', undefined], ['task', 'refused', undefined], ['note', 'done', undefined], ['new-path', 'waiting', undefined]]);
  assert.match(answer.actions[4].why, /notes of a path/);
  assert.match(answer.actions[5].why, /no path called "Nowhere"/);
  assert.match(answer.actions[6].why, /which path/);
  assert.deepEqual([tasksOf(tasks).map(t => [t.text, Boolean(t.doneAt)]), reminders.list()[0].path, trackers.recent(id, 'weight')[0].text], [[['write the report', true], ['book a room', false]], EXECUTIVE, '70 kg']);
  assert.match(brain.notes(EXECUTIVE).text, /early bird/);
  for (const n of [1, 2, 3, 4, 8]) act(executive, answer, n, 'undo');
  assert.deepEqual([tasksOf(tasks).map(t => [t.text, Boolean(t.doneAt)]), reminders.list(), brain.notes(EXECUTIVE).text], [[['write the report', false]], [], '']);
  assert.equal(brain.get(act(executive, answer, 9, 'accept').made).parent, null);
});

test('words Claude read in one path stay private when it writes them into another', async () => {
  const { brain, tasks, hub, tasksOf, ask, calls, executive } = desk(({ agent }) => (agent === 'claude' ? actions({ type: 'task', text: 'Use the SECRET code', path: hub.id }) : { text: 'ok' }));
  brain.addNote(tasks.id, 'The code is SECRET');
  brain.update(tasks.id, { agents: ['claude'] });
  await ask(executive, 'Tell the Hub path about the code');
  assert.ok(tasksOf(hub)[0].sources.includes(tasks.id));
  await ask(hub, 'hi', 'quick');
  assert.deepEqual([calls.at(-1).agent, calls.at(-1).prompt.includes('SECRET')], ['codex', false]);
});

test('a message handed to a path does not carry private text to an AI that may not read it', async () => {
  const { brain, chat, tasks, hub, calls, ask, act, executive } = desk(({ agent }) => (agent === 'claude' ? actions({ type: 'handoff', path: hub.id, text: 'SECRET first, then the login' }) : { text: 'ok' }));
  brain.addNote(tasks.id, 'SECRET note');
  brain.update(tasks.id, { agents: ['claude'] });
  const answer = await ask(executive, 'Tell Hub what comes first');
  assert.deepEqual([answer.actions[0].state, answer.actions[0].text, brain.chat(hub.id).length, calls.length], ['waiting', 'SECRET first, then the login', 0, 1]);
  assert.equal(act(executive, answer, 1, 'accept').state, 'accepted');
  await chat.settled(hub.id);
  assert.equal(brain.chat(hub.id)[0].via, 'executive');
  assert.equal(brain.chat(hub.id)[1].text, 'ok');
});

test('a handed message runs at once when every AI there may read what it came from', async () => {
  const { brain, chat, tasks, hub, ask, executive } = desk(({ agent, prompt }) => (prompt.includes('the Executive,') ? actions({ type: 'handoff', path: hub.id, text: 'First the login page' }) : { text: `${agent} got it` }));
  brain.addNote(tasks.id, 'The login page comes first');
  const answer = await ask(executive, 'Tell Hub what comes first');
  assert.equal(answer.actions[0].state, 'done');
  await chat.settled(hub.id);
  const [message, reply] = brain.chat(hub.id);
  assert.deepEqual([message.from, message.via, message.text, reply.text], ['you', 'executive', 'First the login page', 'codex got it']);
  assert.ok(message.sources.includes(tasks.id), 'a later change of who may read Tasks still counts');
  brain.update(tasks.id, { agents: ['claude'] });
  chat.ask(hub.id, { text: 'and now?', level: 'quick' });
  await chat.settled(hub.id);
  assert.equal(brain.chat(hub.id).at(-1).sources, undefined);
});

test('a message is not handed to a path that is busy, archived or unknown', async () => {
  const gate = Promise.withResolvers();
  let target;
  const { brain, chat, hub, projects, ask, executive } = desk(async ({ prompt }) => {
    if (prompt.includes('the Executive,')) return actions({ type: 'handoff', path: target, text: 'hi' });
    await gate.promise;
    return { text: 'ok' };
  });
  chat.ask(hub.id, { text: 'wait' });
  const why = async path => { target = path; return (await ask(executive, 'say hi')).actions[0].why; };
  assert.match(await why(hub.id), /still answering/);
  gate.resolve();
  await chat.settled(hub.id);
  brain.update(projects.id, { archived: true });
  assert.match(await why(projects.id), /no path called/);
  assert.match(await why('executive'), /no path called/);
  assert.equal(brain.chat(projects.id).length, 0);
});

test('a question for Codex that may hold private text waits for the owner', async () => {
  const { brain, chat, tasks, calls, ask, act, executive } = desk(({ agent }) => (agent === 'claude' ? actions({ type: 'ask', agent: 'codex', text: 'Is the hidden plan sane?' }) : { text: 'Yes, mostly.' }));
  brain.update(tasks.id, { agents: ['claude'] });
  const answer = await ask(executive, 'Ask Codex about it');
  assert.deepEqual([answer.actions[0].state, calls.length], ['waiting', 1]);
  act(executive, answer, 1, 'accept');
  await chat.settled(executive.id);
  assert.deepEqual([calls.at(-1).agent, brain.chat(executive.id).at(-1).from], ['codex', 'codex']);
  assert.match(calls.at(-1).prompt, /Is the hidden plan sane\?/);
  assert.doesNotMatch(calls.at(-1).prompt, /Work \/ Tasks/, 'Codex gets the question and nothing else');
  assert.deepEqual(brain.chat(executive.id).at(-1).sources, answer.sources, 'the answer is as private as the question');
  brain.update(tasks.id, { agents: ['codex'] });
  await ask(executive, 'And what next?');
  assert.doesNotMatch(calls.findLast(c => c.agent === 'claude').prompt, /Yes, mostly/);
});

test('a question in the owner\'s own words goes out at once, and a failure is said', async () => {
  let up = true;
  const { brain, tasks, calls, ask, executive } = desk(({ agent }) => (agent === 'claude' ? actions({ type: 'ask', agent: 'agy', text: 'Which of the two logos is better?' }) : up ? { text: 'The first.' } : { ok: false }));
  brain.update(tasks.id, { agents: ['claude'] });
  const answer = await ask(executive, 'Ask Gemini which of the two logos is better');
  assert.deepEqual([answer.from, answer.text, answer.sources], ['agy', 'The first.', undefined]);
  assert.deepEqual(calls.map(c => c.agent), ['claude', 'agy']);
  up = false;
  assert.equal((await ask(executive, 'Ask Gemini which of the two logos is better')).text, 'Gemini could not answer: stopped with code 1.');
  assert.equal(calls.length, 4, 'nobody else is asked instead');
});

test('a build or debate waits for a click and then joins the Agent Room\'s queue', async () => {
  const { settings, brain, hub, tasks, started, ask, act, executive } = desk(() => actions({ type: 'start', mode: 'debate', text: 'Which database?' }, { type: 'start', mode: 'build', text: 'Add a dark mode', path: hub.id }, { type: 'start', mode: 'build', text: 'A tiny timer app' },
    { type: 'start', mode: 'debate', text: 'Is it fast enough?', path: hub.id }, { type: 'start', mode: 'war', text: 'x' }, { type: 'start', mode: 'team', text: 'A map site' }));
  const repo = join(settings.buildsRoot, 'site');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  settings.debateFolders = [repo];
  brain.update(hub.id, { repo });
  const answer = await ask(executive, 'go');
  assert.deepEqual([answer.actions.map(a => a.state), started], [['waiting', 'waiting', 'waiting', 'waiting', 'refused', 'waiting'], []]);
  for (const n of [1, 2, 3, 4, 6]) assert.equal(act(executive, answer, n, 'accept').state, 'accepted');
  assert.deepEqual(started, [
    { mode: 'debate', question: 'Which database?', folder: 'D:\\code' },
    { template: 'feature', repo, task: 'Add a dark mode' },
    { template: 'feature', task: 'A tiny timer app' },
    { mode: 'debate', question: 'Is it fast enough?', folder: repo },
    { template: 'feature', task: 'A map site', way: 'team' },
  ]);
  settings.debateFolders = [];
  assert.match((await ask(executive, 'again')).actions[1].why, /Agent Room cannot build/);
  assert.equal(tasks.archived, false);
});

test('another AI as the Executive can ask Claude, and Claude\'s answer is not the Executive\'s', async () => {
  const { brain, calls, ask, executive } = desk(({ agent }) => (agent === 'codex' ? actions({ type: 'ask', agent: 'claude', text: 'Which of the two logos is better?' }) : { text: 'The first.' }));
  await ask(executive, 'Hello');
  assert.match(calls.at(-1).prompt, /asks Codex \("codex"\) or Gemini \("agy"\) one question/);
  brain.update('executive', { ai: 'codex' });
  await ask(executive, 'Ask Claude which logo is better');
  assert.match(calls.at(-2).prompt, /asks Claude \("claude"\) or Gemini \("agy"\) one question/);
  assert.deepEqual(brain.chat('executive').slice(-2).map(m => [m.from, m.lead]), [['codex', true], ['claude', false]]);
});

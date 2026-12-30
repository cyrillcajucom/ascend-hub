import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { projectKey } from '../../scripts/agent-room/project-page.mjs';
import { startRoomServer } from '../../scripts/agent-room/server.mjs';
import { readJson } from '../../scripts/agent-room/store.mjs';
import { fakeRunTurn, json, tempRoom, testSettings } from './helpers.mjs';

// The room closes with the test, so a failing one ends instead of hanging.
async function boot(t, { respond = () => ({ text: 'ok' }), temp = tempRoom(), notify = null, ...options } = {}) {
  const settings = { ...testSettings(temp.buildsRoot), notify };
  const pushes = [];
  let ahead = 0;
  const clock = { add: ms => { ahead += ms; } };
  const room = await startRoomServer({ dataDir: temp.dataDir, settings, runTurn: fakeRunTurn(respond), probe: async () => ({ state: 'ready' }), port: 0, tickMs: 20,
    now: () => Date.now() + ahead, fetchImpl: async (_url, init) => { pushes.push(init); return { ok: true }; }, ...options });
  t.after(() => room.close());
  const call = async (method, path, body, token = room.token) => {
    const res = await fetch(`http://127.0.0.1:${room.port}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const make = async body => (await call('POST', '/desk/paths', body)).body.path;
  const answered = async id => {
    for (let i = 0; i < 200; i++) {
      const { body } = await call('GET', `/desk/paths/${id}`);
      if (!body.thinking) return body;
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error('still thinking');
  };
  return { room, call, make, answered, temp, settings, clock, pushes };
}

async function until(want) {
  for (let i = 0; i < 200; i++) {
    if (await want()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('it never happened');
}

test('a new machine has an empty Desk, and looking at it creates nothing', async t => {
  const { call, settings } = await boot(t);
  const none = { waiting: 0, thinking: null, due: 0 };
  const today = { goals: [], due: [], next: [], vision: [], tasks: [], moreNext: 0, moreTasks: 0, briefs: { morning: null, evening: null }, room: { session: null, queued: 0 }, quota: { claude: null, codex: null, agy: null } };
  assert.deepEqual(await call('GET', '/desk'), { status: 200, body: { paths: [], folders: [], executive: none, today, problems: [] } });
  const { body } = await call('GET', '/desk/paths/executive');
  assert.deepEqual([body.path.name, body.messages, body.tasks, body.reminders, body.tracker, body.problems], ['Executive', [], [], [], null, []]);
  assert.equal(existsSync(settings.brainRoot), false);
});

test('add two paths, chat in one, and find everything again after a restart', async t => {
  const { room, call, make, answered, temp } = await boot(t, { respond: () => ({ text: `Noted.\n${json({ actions: [{ type: 'note', text: 'Report is due Friday' }, { type: 'new-path', name: 'Reports' }] })}` }) });
  const added = await call('POST', '/desk/paths', { name: 'Work' });
  assert.equal(added.status, 201);
  const work = added.body.path;
  const tasks = await make({ name: 'Tasks', parent: work.id });
  const asked = await call('POST', `/desk/paths/${tasks.id}/chat`, { text: 'The report is due Friday', level: 'auto' });
  assert.equal(asked.status, 202);
  assert.equal(asked.body.message.from, 'you');
  const open = await answered(tasks.id);
  assert.deepEqual(open.messages.map(m => m.from), ['you', 'codex']);
  assert.equal(open.notes.text, '- Report is due Friday\n');
  assert.deepEqual(open.readers, ['codex', 'claude', 'agy']);
  const list = (await call('GET', '/desk')).body.paths;
  assert.deepEqual(list.map(p => [p.name, p.waiting, p.thinking, p.readers.length]), [['Work', 0, null, 3], ['Tasks', 1, null, 3]]);
  assert.deepEqual((await call('GET', `/desk/paths/${work.id}`)).body.sources, [{ id: tasks.id, name: 'Tasks' }]);
  await room.close();
  const again = await boot(t, { temp });
  assert.deepEqual((await again.call('GET', `/desk/paths/${tasks.id}`)).body.messages, open.messages);
  const { body } = await again.call('POST', `/desk/paths/${tasks.id}/act`, { message: open.messages[1].id, n: 2, do: 'accept' });
  assert.equal(body.message.actions[1].state, 'accepted');
  assert.equal((await again.call('GET', '/desk')).body.paths.length, 3);
});

test('a photo and a folder go in with a message and come back as they were', async t => {
  const { room, call, make, answered } = await boot(t);
  const work = await make({ name: 'Work' });
  const png = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(3 * 1024 * 1024, 7)]);
  const files = [{ path: 'ssd.png', data: png.toString('base64') }, { path: 'site/page.html', data: Buffer.from('<script>1</script>').toString('base64') }];
  const { status, body } = await call('POST', `/desk/paths/${work.id}/chat`, { text: '', files });
  assert.equal(status, 202, 'more than an ordinary message may weigh');
  await answered(work.id);
  const get = (n, id = work.id) => fetch(`http://127.0.0.1:${room.port}/desk/paths/${id}/files/${body.message.id}/${n}`, { headers: { authorization: `Bearer ${room.token}` } });
  const photo = await get(0);
  assert.deepEqual([photo.status, photo.headers.get('content-type'), Buffer.from(await photo.arrayBuffer()).equals(png)], [200, 'image/png', true]);
  const page = await get(1);
  assert.equal(page.headers.get('content-type'), 'text/plain; charset=utf-8', 'a page the owner attached never runs');
  assert.match(page.headers.get('content-disposition'), /^inline; filename="page\.html"/);
  for (const [n, id] of [[2], [0, 'executive']]) assert.equal((await get(n, id)).status, 404);
  const refused = await call('POST', `/desk/paths/${work.id}/chat`, { text: 'x', files: [{ path: 'a.docx', data: Buffer.from([80, 75, 0]).toString('base64') }] });
  assert.deepEqual([refused.status, refused.body.error], [400, 'ATTACHMENT_TYPE']);
  assert.match(refused.body.message, /a\.docx: the AIs can read pictures/);
  assert.equal((await call('POST', `/desk/paths/${work.id}/notes`, { text: 'x'.repeat(70_000), version: '' })).status, 413, 'only a message may be this large');
});

test('copies left by a turn that Hub was closed in are gone after a start, but not when a second room fails to start', async t => {
  const temp = tempRoom();
  const left = join(temp.buildsRoot, '.desk-files', 'abc');
  mkdirSync(left, { recursive: true });
  const { room } = await boot(t, { temp });
  await until(() => !existsSync(left));
  mkdirSync(left, { recursive: true });
  await assert.rejects(boot(t, { temp, port: room.port }), { code: 'EADDRINUSE' });
  assert.ok(existsSync(left), 'a running turn may be using it');
});

test('a stale notes version is refused and brings the newer notes', async t => {
  const { call, make } = await boot(t);
  const work = await make({ name: 'Work' });
  const { version } = (await call('GET', `/desk/paths/${work.id}`)).body.notes;
  const saved = await call('POST', `/desk/paths/${work.id}/notes`, { text: 'first', version });
  assert.deepEqual([saved.status, saved.body.notes.text], [200, 'first']);
  const stale = await call('POST', `/desk/paths/${work.id}/notes`, { text: 'second', version });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, 'NOTES_CHANGED');
  assert.deepEqual(stale.body.notes, saved.body.notes);
});

test('archive, restore and delete, with the name typed to confirm', async t => {
  const { call, make } = await boot(t);
  const work = await make({ name: 'Work' });
  const at = `/desk/paths/${work.id}`;
  assert.equal((await call('POST', `${at}/delete`, { name: 'Work' })).body.error, 'PATH_NOT_ARCHIVED');
  assert.equal((await call('POST', at, { archived: true })).body.path.archived, true);
  assert.equal((await call('POST', `${at}/chat`, { text: 'hi' })).status, 409);
  assert.deepEqual([(await call('POST', `${at}/delete`, { name: 'work' })).body.error, (await call('POST', `${at}/delete`)).body.error], ['PATH_NAME_MISMATCH', 'PATH_NAME_MISMATCH']);
  assert.deepEqual((await call('POST', `${at}/delete`, { name: 'Work' })).body, { ok: true });
  assert.equal((await call('GET', at)).status, 404);
});

test('bad requests get a clear answer, never a crash', async t => {
  const { call, make } = await boot(t);
  const work = await make({ name: 'Work' });
  assert.equal((await call('GET', '/desk', undefined, 'wrong')).status, 401);
  assert.equal((await call('POST', '/desk/paths', { name: '' })).status, 400);
  assert.equal((await call('GET', '/desk/paths/nope-aaaaaa')).status, 404);
  assert.equal((await call('GET', '/desk/paths/..%2F..%2Fx')).status, 404);
  assert.equal((await call('GET', `/desk/paths/${work.id}/rm`)).status, 404);
  assert.equal((await call('POST', `/desk/paths/${work.id}/chat`, { text: '' })).status, 400);
  assert.deepEqual([(await call('POST', `/desk/paths/${work.id}/retry`)).status, (await call('POST', `/desk/paths/${work.id}/act`, { message: 'm', n: 1, do: 'undo' })).status], [409, 404]);
});

test('chats and a build session do not wait for each other', async t => {
  const gate = Promise.withResolvers();
  const { call, make, answered } = await boot(t, { respond: async ({ stage }) => {
    if (stage) { await gate.promise; return { text: json({ tasks: [{ title: 'A', assignee: 'claude', description: 'd' }] }) }; }
    return { text: 'hello' };
  } });
  await new Promise(r => setTimeout(r, 20));
  const work = await make({ name: 'Work' });
  assert.equal((await call('POST', '/sessions', { project: 'p', task: 't', roles: { orchestrator: 'codex', coders: ['claude'], reviewer: null } })).status, 201);
  assert.equal((await call('POST', `/desk/paths/${work.id}/chat`, { text: 'hi' })).status, 202);
  assert.equal((await answered(work.id)).messages.at(-1).text, 'hello');
  assert.equal((await call('GET', '/status')).body.session.project, 'p');
  gate.resolve();
  await call('POST', '/sessions/current/stop');
});

test('closing the room stops a chat, and the question waits for Try again', async t => {
  const { room, call, make, temp } = await boot(t, { respond: ({ signal }) => new Promise(resolve => signal.addEventListener('abort', () => resolve({ aborted: true }))) });
  const work = await make({ name: 'Work' });
  await call('POST', `/desk/paths/${work.id}/chat`, { text: 'hi' });
  assert.equal((await call('POST', `/desk/paths/${work.id}/chat`, { text: 'again' })).body.error, 'PATH_BUSY');
  await room.close();
  const again = await boot(t, { temp });
  assert.deepEqual((await again.answered(work.id)).messages.map(m => m.from), ['you']);
  assert.equal((await again.call('POST', `/desk/paths/${work.id}/retry`)).status, 202);
  assert.equal((await again.answered(work.id)).messages.at(-1).text, 'ok');
});

test('project folders to choose from are the allowed ones', async t => {
  const temp = tempRoom();
  const site = join(temp.buildsRoot, 'site');
  mkdirSync(site, { recursive: true });
  const { call, make } = await boot(t, { temp });
  assert.deepEqual((await call('GET', '/desk')).body.folders, [site]);
  const work = await make({ name: 'Work' });
  assert.equal((await call('POST', `/desk/paths/${work.id}`, { repo: site })).body.path.repo, site);
  assert.equal((await call('POST', `/desk/paths/${work.id}`, { repo: temp.dataDir })).body.error, 'FOLDER_NOT_ALLOWED');
  assert.equal((await call('GET', `/desk/paths/${work.id}`)).body.page, projectKey({ projectDir: site }), 'it links to the page of its project');
});

test('a reminder set in Tasks reaches the Executive, the tray and the phone on time, once', async t => {
  const { call, make, answered, clock, pushes } = await boot(t, { notify: { ntfy: 'https://ntfy.example/x' } });
  const tasks = await make({ name: 'Tasks' });
  await call('POST', `/desk/paths/${tasks.id}/chat`, { text: 'remind me in 20 minutes to submit the log' });
  await answered(tasks.id);
  clock.add(21 * 60_000);
  await until(async () => (await call('GET', '/desk')).body.today.due.length === 1);
  const { body } = await call('GET', '/desk');
  assert.deepEqual([body.today.due[0].text, body.today.due[0].pathName, body.paths[0].due, body.executive.due], ['submit the log', 'Tasks', 1, 0]);
  const tray = (await call('GET', '/tray')).body;
  assert.deepEqual([tray.needs, tray.notice.text], ['Reminder: submit the log', 'submit the log']);
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(pushes.map(p => p.body), ['Reminder: submit the log']);
  const { due } = (await call('GET', '/desk/due')).body;
  assert.deepEqual([due.length, Object.keys(due[0]).sort()], [1, ['at', 'dueSince', 'id', 'text']]);
  assert.equal((await call('GET', '/desk/due', undefined, 'wrong')).status, 401);
  const [reminder] = (await call('GET', `/desk/paths/${tasks.id}`)).body.reminders;
  assert.deepEqual((await call('POST', `/desk/paths/${tasks.id}/items`, { list: 'reminders', ref: reminder.id, do: 'done', dueSince: reminder.dueSince })).body, { ok: true });
  assert.deepEqual([(await call('GET', '/desk/due')).body.due, (await call('GET', '/tray')).body.needs], [[], null]);
});

test('tasks, reminders and entries are ticked off and removed by their own path only', async t => {
  const { call, make } = await boot(t);
  const a = await make({ name: 'A' });
  const b = await make({ name: 'B' });
  const say = text => call('POST', `/desk/paths/${a.id}/chat`, { text });
  const item = (body, id = a.id) => call('POST', `/desk/paths/${id}/items`, body);
  const view = async () => (await call('GET', `/desk/paths/${a.id}`)).body;
  await call('POST', `/desk/paths/${a.id}`, { tracker: 'weight' });
  for (const text of ['task one', 'remind me tomorrow at 9 to call', 'weight 70']) await say(text);
  const { tasks, reminders, tracker } = await view();
  assert.deepEqual([tasks[0].text, reminders[0].text, tracker.kind, tracker.today[0].text, tracker.recent.length, tracker.problem], ['one', 'call', 'weight', '70 kg', 1, null]);
  assert.equal((await item({ list: 'tasks', ref: 1, do: 'done' })).status, 200);
  assert.ok((await view()).tasks[0].doneAt);
  await item({ list: 'tasks', ref: 1, do: 'open' });
  assert.equal((await view()).tasks[0].doneAt, null);
  const entry = tracker.today[0].ref;
  assert.deepEqual((await Promise.all([
    item({ list: 'tasks', ref: 9, do: 'done' }), item({ list: 'reminders', ref: reminders[0].id, do: 'remove' }, b.id), item({ list: 'tracker', ref: entry, do: 'remove' }, b.id),
    item({ list: 'files', ref: 1, do: 'remove' }), item({ list: 'tasks', ref: 1, do: 'burn' }), item({ list: 'reminders', ref: reminders[0].id, do: 'open' }), item({ list: 'tracker', ref: entry, do: 'done' }), item({}),
  ])).map(r => r.status), [404, 404, 404, 400, 400, 400, 400, 400]);
  for (const body of [{ list: 'tasks', ref: 1 }, { list: 'reminders', ref: reminders[0].id }, { list: 'tracker', ref: entry }]) assert.equal((await item({ ...body, do: 'remove' })).status, 200);
  const empty = await view();
  assert.deepEqual([empty.tasks, empty.reminders, empty.tracker.today], [[], [], []]);
});

test('a due reminder is moved or changed by its own path only', async t => {
  const { call, make, clock } = await boot(t);
  const work = await make({ name: 'Work' });
  const other = await make({ name: 'Projects' });
  const set = await call('POST', `/desk/paths/${work.id}/chat`, { text: 'remind me tomorrow at 9:00 to call back' });
  assert.equal(set.status, 202);
  const one = async () => (await call('GET', `/desk/paths/${work.id}`)).body.reminders[0];
  const { id, at } = await one();
  clock.add(48 * 60 * 60_000);
  await until(async () => (await one()).dueSince);
  const { dueSince } = await one();
  const soon = new Date(Date.now() + 49 * 60 * 60_000).toISOString();
  const change = (path, body) => call('POST', `/desk/paths/${path.id}/items`, { list: 'reminders', ref: id, ...body });
  assert.equal((await change(other, { do: 'later', at: soon, dueSince })).status, 404);
  assert.equal((await change(work, { do: 'later', at, dueSince })).status, 400, 'a time that is over');
  assert.equal((await change(work, { do: 'later', at: soon, dueSince })).status, 200);
  assert.deepEqual([(await one()).at, (await one()).dueSince], [soon, null]);
  assert.equal((await change(work, { do: 'change', text: 'Call the shop', repeat: 'weekly' })).status, 200);
  assert.deepEqual([(await one()).text, (await one()).repeat, (await one()).at], ['Call the shop', 'weekly', soon]);
});

test('Vision asking what is due does not keep an unused room open', async t => {
  const { call } = await boot(t, { idleMs: 300 });
  const until = Date.now() + 5000;
  let closed = false;
  while (!closed && Date.now() < until) {
    closed = await call('GET', '/desk/due').then(() => false, () => true);
    await new Promise(r => setTimeout(r, 40));
  }
  assert.ok(closed);
});

test('one question with several answers waits as one', async t => {
  const { call, make } = await boot(t);
  await make({ name: 'A' });
  await make({ name: 'B' });
  await call('POST', '/desk/paths/executive/chat', { text: 'task buy paper' });
  assert.equal((await call('GET', '/desk/paths/executive')).body.messages.at(-1).actions.length, 2);
  assert.equal((await call('GET', '/desk')).body.executive.waiting, 1);
});

test('the Executive cannot be changed or deleted', async t => {
  const { call } = await boot(t);
  assert.deepEqual([(await call('POST', '/desk/paths/executive', { name: 'Boss' })).status, (await call('POST', '/desk/paths/executive/delete', { name: 'Executive' })).status], [409, 409]);
});

test('damaged lists are named and never stop the Desk or the room', async t => {
  const { call, make, settings } = await boot(t);
  const work = await make({ name: 'Work' });
  writeFileSync(join(settings.brainRoot, 'reminders.json'), '{oops');
  writeFileSync(join(settings.brainRoot, 'paths', work.id, 'tasks.json'), '[]');
  const list = await call('GET', '/desk');
  const one = await call('GET', `/desk/paths/${work.id}`);
  assert.deepEqual([list.status, one.status, (await call('GET', '/status')).status, (await call('GET', '/tray')).status], [200, 200, 200, 200]);
  for (const { body } of [list, one]) assert.match(body.problems.join(' '), /reminders\.json[\s\S]*tasks\.json|tasks\.json[\s\S]*reminders\.json/);
  assert.equal((await call('POST', `/desk/paths/${work.id}/chat`, { text: 'hi' })).status, 202);
  assert.equal((await call('GET', '/desk/due')).status, 409);
  assert.equal((await call('POST', `/desk/paths/${work.id}`, { archived: true })).status, 200);
});

test('deleting a path drops its reminders, and Vision\'s own ones are shown', async t => {
  const { call, make, settings } = await boot(t);
  const work = await make({ name: 'Work' });
  await call('POST', `/desk/paths/${work.id}/chat`, { text: 'remind me tomorrow at 9 to call' });
  assert.equal((await call('GET', '/desk')).body.today.next.length, 1);
  await call('POST', `/desk/paths/${work.id}`, { archived: true });
  assert.equal((await call('GET', '/desk')).body.today.next.length, 0);
  await call('POST', `/desk/paths/${work.id}/delete`, { name: 'Work' });
  assert.deepEqual(readJson(join(settings.brainRoot, 'reminders.json')), []);
  const at = new Date(Date.now() + 60 * 60_000).toISOString();
  mkdirSync(settings.visionData, { recursive: true });
  writeFileSync(join(settings.visionData, 'promises.json'), JSON.stringify([{ what: 'send the slides', next: at, status: 'open' }]));
  assert.deepEqual((await call('GET', '/desk')).body.today.vision, [{ text: 'send the slides', at }]);
});

test('a brief comes by itself at its time, once', async t => {
  const { call, clock } = await boot(t, { respond: () => ({ text: 'Rest well.' }) });
  const nine = new Date(); nine.setDate(nine.getDate() + 1); nine.setHours(9, 0, 0, 0);
  clock.add(nine.getTime() - Date.now());
  assert.equal((await call('POST', '/desk/briefs', { morning: '9am', evening: null })).status, 400);
  assert.deepEqual((await call('POST', '/desk/briefs', { morning: '08:30', evening: null })).body, { briefs: { morning: '08:30', evening: null } });
  const messages = async () => (await call('GET', '/desk/paths/executive')).body.messages;
  await until(async () => (await messages()).length);
  await new Promise(r => setTimeout(r, 80));
  assert.deepEqual((await messages()).map(m => m.text), ['Nothing is planned for today.']);
});

test('goals are set and read over the Desk, and a fourth one is refused', async t => {
  const { call } = await boot(t);
  assert.deepEqual((await call('POST', '/desk/goals', { goals: ['Finish the login page'] })).body, { goals: ['Finish the login page'] });
  assert.deepEqual((await call('GET', '/desk')).body.today.goals, ['Finish the login page']);
  const fourth = await call('POST', '/desk/goals', { goals: ['a', 'b', 'c', 'd'] });
  assert.deepEqual([fourth.status, fourth.body.error], [400, 'GOALS_INVALID']);
  assert.match(fourth.body.message, /three goals/);
});

test('an open reminder or a brief time keeps the room up; without them it closes itself', async t => {
  const alive = async room => { await new Promise(r => setTimeout(r, 200)); return fetch(`http://127.0.0.1:${room.port}/`).then(() => true, () => false); };
  const [quiet, reminded, briefed] = await Promise.all([1, 2, 3].map(() => boot(t, { idleMs: 60 })));
  await Promise.all([reminded.call('POST', '/desk/paths/executive/chat', { text: 'remind me tomorrow at 9 to call' }), briefed.call('POST', '/desk/briefs', { morning: '08:00', evening: null })]);
  assert.deepEqual(await Promise.all([quiet, reminded, briefed].map(b => alive(b.room))), [false, true, true]);
});

test('a debate from the Executive starts in the Agent Room after the click', async t => {
  const temp = tempRoom();
  mkdirSync(join(temp.buildsRoot, 'site'), { recursive: true });
  const gate = Promise.withResolvers();
  const { call, answered } = await boot(t, { temp, respond: async ({ stage }) => {
    if (stage) { await gate.promise; return { text: 'An answer.' }; }
    return { text: json({ actions: [{ type: 'start', mode: 'debate', text: 'Which database?' }] }) };
  } });
  await until(async () => Object.values((await call('GET', '/status')).body.agents).every(a => a.state === 'ready'));
  await call('POST', '/desk/paths/executive/chat', { text: 'Let them debate which database fits' });
  const message = (await answered('executive')).messages.at(-1);
  assert.equal((await call('GET', '/desk')).body.executive.waiting, 1);
  assert.equal((await call('POST', '/desk/paths/executive/act', { message: message.id, n: 1, do: 'accept' })).status, 200);
  assert.deepEqual((await call('GET', '/desk')).body.today.room, { session: { title: 'Which database?', stage: 'opening', needs: null }, queued: 0 });
  gate.resolve();
  await call('POST', '/sessions/current/stop');
});

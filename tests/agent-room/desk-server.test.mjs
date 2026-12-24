import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { startRoomServer } from '../../scripts/agent-room/server.mjs';
import { fakeRunTurn, json, tempRoom, testSettings } from './helpers.mjs';

// The room closes with the test, so a failing one ends instead of hanging.
async function boot(t, { respond = () => ({ text: 'ok' }), temp = tempRoom(), ...options } = {}) {
  const settings = testSettings(temp.buildsRoot);
  const room = await startRoomServer({ dataDir: temp.dataDir, settings, runTurn: fakeRunTurn(respond), probe: async () => ({ state: 'ready' }), port: 0, ...options });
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
  return { room, call, make, answered, temp, settings };
}

test('a new machine has an empty Desk, and looking at it creates nothing', async t => {
  const { call, settings } = await boot(t);
  assert.deepEqual(await call('GET', '/desk'), { status: 200, body: { paths: [], folders: [] } });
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
});

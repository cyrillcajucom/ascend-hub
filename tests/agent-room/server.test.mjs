import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { commitAll, createProject } from '../../scripts/agent-room/project.mjs';
import { idleFromEnv, startRoomServer } from '../../scripts/agent-room/server.mjs';
import { RoomSession } from '../../scripts/agent-room/session.mjs';
import { fakeRunTurn, json, tempRoom, testSettings } from './helpers.mjs';

const ROLES = { orchestrator: 'codex', coders: ['claude'], reviewer: null };

async function boot({ probe = async () => ({ state: 'ready' }), respond, quota, ...options } = {}) {
  const { dataDir, buildsRoot } = tempRoom();
  if (quota) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'quota.json'), JSON.stringify(quota));
  }
  const runTurn = fakeRunTurn(respond ?? (({ stage }) => (stage === 'plan' ? { text: json({ tasks: [{ title: 'A', assignee: 'claude', description: 'd' }] }) } : { text: 'x' })));
  const room = await startRoomServer({ dataDir, settings: testSettings(buildsRoot), runTurn, probe, port: 0, ...options });
  const call = (method, path, body, token = room.token) => fetch(`http://127.0.0.1:${room.port}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { room, call, dataDir };
}

test('writes server.json, requires the token, removes server.json on close', async () => {
  const { room, call, dataDir } = await boot();
  const info = JSON.parse(readFileSync(join(dataDir, 'server.json'), 'utf8'));
  assert.equal(info.port, room.port);
  assert.equal(info.token, room.token);
  assert.equal((await call('GET', '/status', undefined, 'wrong')).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${room.port}/status`)).status, 401);
  await room.close();
  assert.equal(existsSync(join(dataDir, 'server.json')), false);
});

test('uses a supplied token so Hub can share it through .env.local', async () => {
  const { dataDir, buildsRoot } = tempRoom();
  const room = await startRoomServer({ dataDir, settings: testSettings(buildsRoot), probe: async () => ({ state: 'ready' }), port: 0, token: 'shared-secret' });
  assert.equal(room.token, 'shared-secret');
  const res = await fetch(`http://127.0.0.1:${room.port}/status`, { headers: { authorization: 'Bearer shared-secret' } });
  assert.equal(res.status, 200);
  await room.close();
});

test('a second room on a taken port touches nothing before failing', async () => {
  const { dataDir, buildsRoot } = tempRoom();
  const settings = testSettings(buildsRoot);
  RoomSession.create({ dataDir, settings, runTurn: async () => { throw new Error('unused'); } }, { project: 'live', task: 't' });
  const blocker = createServer().listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  const calls = [];
  const probes = [];
  await assert.rejects(startRoomServer({
    dataDir, settings, runTurn: fakeRunTurn(() => ({ text: 'x' }), calls),
    probe: async id => { probes.push(id); return { state: 'ready' }; }, port: blocker.address().port,
  }), { code: 'EADDRINUSE' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(calls, []);
  assert.deepEqual(probes, []);
  blocker.close();
});

test('status reports agent availability, and a role for an AI that is not there is refused', async t => {
  const { room, call } = await boot({ probe: async id => (id === 'agy' ? { state: 'offline', detail: 'not signed in' } : { state: 'ready' }) });
  t.after(() => room.close());
  await new Promise(resolve => setTimeout(resolve, 20));
  const status = await (await call('GET', '/status')).json();
  assert.deepEqual(status.agents.agy, { state: 'offline', detail: 'not signed in' });
  assert.equal(status.agents.codex.state, 'ready');
  const res = await call('POST', '/sessions', { project: 'p', task: 't', roles: { ...ROLES, reviewer: 'agy' } });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'ROLE_NOT_READY');
  assert.equal((await call('POST', '/sessions', { project: 'p', task: 't', roles: ROLES })).status, 201, 'the others can work');
  const { session } = await (await call('GET', '/sessions/current')).json();
  assert.deepEqual(session.agents, ['codex', 'claude']);
});

test('one session at a time; gate, view and stop through the API', async () => {
  const { room, call } = await boot();
  await new Promise(resolve => setTimeout(resolve, 20));
  const created = await call('POST', '/sessions', { project: 'p', task: 't', roles: ROLES });
  assert.equal(created.status, 201);
  assert.equal((await call('POST', '/sessions', { project: 'q', task: 't' })).status, 409);
  await room.getSession().loop;
  const view = (await (await call('GET', '/sessions/current')).json()).session;
  assert.equal(view.stage, 'gate-plan');
  assert.ok(Array.isArray(view.transcript));
  const badGate = await call('POST', '/sessions/current/gate', { gate: 'roles', decision: 'approve' });
  assert.equal(badGate.status, 400);
  assert.equal((await badGate.json()).error, 'GATE_NOT_OPEN');
  assert.equal((await call('POST', '/sessions/current/stop', {})).status, 200);
  assert.equal(room.getSession().state.stage, 'stopped');
  assert.equal((await call('POST', '/sessions', { project: 'p', task: 't' })).status, 409, 'project folder already exists');
  await room.close();
});

test('rejects bad bodies and unknown routes; only starting a session may carry attachments', async () => {
  const { room, call } = await boot();
  try {
    const bad = await fetch(`http://127.0.0.1:${room.port}/sessions`, { method: 'POST', headers: { authorization: `Bearer ${room.token}` }, body: '[1]' });
    assert.equal(bad.status, 400);
    assert.equal((await call('POST', '/memory', { key: 'k', notes: ['x'.repeat(70_000)] })).status, 413, 'ordinary routes keep the 64 KB limit');
    assert.equal((await call('POST', '/sessions', { project: 'p', task: 'x'.repeat(70_000) })).status, 400, 'the start route reads it, then refuses the task');
    assert.equal((await call('POST', '/sessions', { project: 'p', task: 't', attachments: [{ name: 'a.md', data: 'x'.repeat(18 * 1024 * 1024) }] })).status, 413);
    assert.equal((await call('GET', '/nope')).status, 404);
    assert.equal((await call('POST', '/sessions/current/stop', {})).status, 404);
  } finally {
    await room.close();
  }
});

test('restores an unfinished session from disk on start', async () => {
  const { dataDir, buildsRoot } = tempRoom();
  const settings = testSettings(buildsRoot);
  const runTurn = fakeRunTurn(({ stage }) => (stage === 'plan' ? { text: json({ tasks: [{ title: 'A', assignee: 'claude', description: 'd' }] }) } : { text: 'x' }));
  const first = await startRoomServer({ dataDir, settings, runTurn, probe: async () => ({ state: 'ready' }), port: 0 });
  await new Promise(resolve => setTimeout(resolve, 20));
  await fetch(`http://127.0.0.1:${first.port}/sessions`, { method: 'POST', headers: { authorization: `Bearer ${first.token}` }, body: JSON.stringify({ project: 'p', task: 't', roles: ROLES }) });
  await first.getSession().loop;
  await first.close();
  const second = await startRoomServer({ dataDir, settings, runTurn, probe: async () => ({ state: 'ready' }), port: 0 });
  assert.equal(second.getSession().state.stage, 'gate-plan');
  await second.close();
});

test('status lists debate folders and a debate session starts through the API', async () => {
  const { dataDir, buildsRoot } = tempRoom();
  const folder = join(dataDir, '..', 'repo');
  mkdirSync(folder, { recursive: true });
  const settings = { ...testSettings(buildsRoot), debateFolders: [folder], timeouts: { chat: 1000, build: 1000, debate: 1000 } };
  const runTurn = fakeRunTurn(({ agent, stage }) => ({ text: `${agent} ${stage}` }));
  const room = await startRoomServer({ dataDir, settings, runTurn, probe: async () => ({ state: 'ready' }), port: 0 });
  await new Promise(resolve => setTimeout(resolve, 20));
  const call = (method, path, body) => fetch(`http://127.0.0.1:${room.port}${path}`, {
    method, headers: { authorization: `Bearer ${room.token}` }, body: body && JSON.stringify(body),
  });
  const status = await (await call('GET', '/status')).json();
  assert.deepEqual(status.folders, [folder]);
  assert.deepEqual(status.repos, [], 'a folder without .git is not offered for repo sessions');
  mkdirSync(join(folder, '.git'));
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const withRepo = await (await call('GET', '/status')).json();
  assert.deepEqual(withRepo.repos, [{ dir: folder, check: 'npm test' }]);
  const created = await call('POST', '/sessions', { mode: 'debate', question: 'q', folder, judge: 'agy' });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).session.mode, 'debate');
  await room.getSession().loop;
  const view = (await (await call('GET', '/sessions/current')).json()).session;
  assert.equal(view.stage, 'done');
  assert.equal(view.answer, 'agy verdict');
  const bad = await call('POST', '/sessions', { mode: 'debate', question: 'q', folder: 'C:\Windows' });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'FOLDER_NOT_ALLOWED');
  await room.close();
});

test('GET /tray never probes; refresh=1 does not probe again while readiness is fresh', async () => {
  let probes = 0;
  const { room, call } = await boot({ probe: async () => { probes++; return { state: 'ready' }; } });
  // The room probes once at start; after that only stale readiness is refreshed.
  const fresh = await (await call('GET', '/tray?refresh=1')).json();
  assert.equal(probes, 3);
  assert.deepEqual(fresh.tvs.map(t => t.bug), ['IDLE', 'IDLE', 'IDLE']);
  await call('GET', '/tray');
  await call('GET', '/tray?refresh=1');
  assert.equal(probes, 3);
  await room.close();
});

test('a viewer header stamps lastViewerAt; the launcher\'s own calls do not', async () => {
  const { room, call } = await boot();
  assert.equal((await (await call('GET', '/tray')).json()).lastViewerAt, null);
  const res = await fetch(`http://127.0.0.1:${room.port}/viewer`, { method: 'POST', headers: { authorization: `Bearer ${room.token}`, 'x-ascend-viewer': '1' } });
  assert.equal(res.status, 200);
  assert.match((await (await call('GET', '/tray')).json()).lastViewerAt, /^\d{4}-\d\d-\d\dT/);
  await room.close();
});

test('POST /tray/task starts a feature build, or queues it while busy', async () => {
  const { room, call } = await boot();
  assert.equal((await call('POST', '/tray/task', { text: '  ' })).status, 400);
  const started = await call('POST', '/tray/task', { text: 'Build a todo app' });
  assert.equal(started.status, 201);
  assert.equal((await started.json()).session.project, 'build-a-todo');
  const queued = await call('POST', '/tray/task', { text: 'Then a timer' });
  assert.equal(queued.status, 201);
  const body = await queued.json();
  assert.equal(body.queued, true);
  assert.equal(body.item.body.task, 'Then a timer');
  await room.close();
});

test('POST /tray/task starts with who is there, and says so when nobody is', async t => {
  const none = await boot({ probe: async () => ({ state: 'offline' }) });
  t.after(() => none.room.close());
  const res = await none.call('POST', '/tray/task', { text: 'Build a todo app' });
  assert.equal(res.status, 409);
  assert.match((await res.json()).message, /No AI is ready/);
  const some = await boot({ probe: async id => ({ state: id === 'agy' ? 'offline' : 'ready' }) });
  t.after(() => some.room.close());
  assert.equal((await some.call('POST', '/tray/task', { text: 'work as a team' })).status, 400, 'that is no task yet');
  assert.equal((await some.call('POST', '/tray/task', { text: 'Build a todo app' })).status, 201);
});

test('POST /way decides how to work on a task', async () => {
  const seen = [];
  const { room, call } = await boot({ probe: async id => ({ state: id === 'codex' ? 'offline' : 'ready' }), respond: c => {
    seen.push(c);
    return { text: json({ way: 'team', why: 'Two parts.', parts: ['Page', 'API'] }) };
  } });
  try {
    await new Promise(resolve => setTimeout(resolve, 20));
    const ask = async text => { const res = await call('POST', '/way', { text }); return [res.status, await res.json()]; };
    assert.deepEqual(await ask('Build a shop'), [200, { way: 'team', text: 'Build a shop', why: 'Two parts.', parts: ['Page', 'API'] }]);
    assert.deepEqual([seen.length, seen[0].agent, seen[0].mode], [1, 'claude', 'read']);
    assert.equal((await ask('Debate this: REST or GraphQL?'))[1].way, 'debate');
    assert.equal(seen.length, 1);
    assert.equal((await ask('work as a team'))[0], 400);
    assert.equal((await ask(' '))[0], 400);
  } finally { await room.close(); }
});

test('POST /way asks the quick AIs in their own order, and a slow one leaves time for the next', async t => {
  const seen = [];
  const { room, call } = await boot({ wayMs: 200, quota: { codex: { weekly: { usedPercent: 60 } } }, respond: async c => {
    seen.push(c.agent);
    if (c.agent === 'codex') return new Promise(resolve => c.signal.addEventListener('abort', () => resolve({ aborted: true })));
    return { text: json({ way: 'one', why: 'Small.', parts: [] }) };
  } });
  t.after(() => room.close());
  await new Promise(resolve => setTimeout(resolve, 20));
  const res = await call('POST', '/way', { text: 'Fix the typo' });
  assert.equal((await res.json()).why, 'Small.');
  assert.deepEqual(seen, ['codex', 'claude'], 'not the one with the most room left');
});

test('ASCEND_ROOM_IDLE_MS 0 turns the idle exit off', () => {
  assert.equal(idleFromEnv({}), 30 * 60_000);
  assert.equal(idleFromEnv({ ASCEND_ROOM_IDLE_MS: '0' }), 0);
  assert.equal(idleFromEnv({ ASCEND_ROOM_IDLE_MS: 'soon' }), 30 * 60_000);
});

test('GET /tray?refresh=1 starts stale probes without waiting for them', async () => {
  const { dataDir, buildsRoot } = tempRoom();
  // Probes that never answer, and readiness that is always stale.
  const room = await startRoomServer({ dataDir, settings: testSettings(buildsRoot), probe: () => new Promise(() => {}), port: 0, probeTtlMs: 0 });
  try {
    const res = await fetch(`http://127.0.0.1:${room.port}/tray?refresh=1`, { headers: { authorization: `Bearer ${room.token}` }, signal: AbortSignal.timeout(3000) });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).tvs.map(t => t.state), ['checking', 'checking', 'checking']);
  } finally { await room.close(); }
});

test('scorecard answers for 7 days by default and refuses bad days', async () => {
  const { room, call, dataDir } = await boot();
  try {
    const dir = join(dataDir, 'sessions', `${Date.now()}-abcdef`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ id: 'x', mode: 'build', stage: 'done', createdAt: new Date().toISOString(),
      roles: ROLES, plan: { tasks: [{ id: '1', assignee: 'claude', status: 'done', attempts: 0, rounds: 1 }] } }));
    const week = await call('GET', '/scorecard');
    assert.equal(week.status, 200);
    const { scorecard } = await week.json();
    assert.equal(scorecard.window.days, 7);
    assert.equal(scorecard.agents.claude.coder.firstTry, 1);
    assert.equal((await (await call('GET', '/scorecard?days=all')).json()).scorecard.window.days, null);
    assert.equal((await (await call('GET', '/scorecard?days=30')).json()).scorecard.window.days, 30);
    for (const bad of ['abc', '-1', '100000']) {
      const res = await call('GET', `/scorecard?days=${bad}`);
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, 'DAYS_INVALID');
    }
  } finally {
    await room.close();
  }
});

test('notify pushes through ntfy only when it is set up', async () => {
  for (const ntfy of ['https://ntfy.sh/t', null]) {
    const { dataDir, buildsRoot } = tempRoom();
    const pushed = [];
    const fetchImpl = async (url, init) => { pushed.push({ url, body: init?.body }); return { ok: true }; };
    const settings = { ...testSettings(buildsRoot), ...(ntfy ? { notify: { ntfy } } : {}) };
    const room = await startRoomServer({ dataDir, settings, probe: async () => ({ state: 'ready' }), fetchImpl, port: 0 });
    const call = (body) => fetch(`http://127.0.0.1:${room.port}/notify`, {
      method: 'POST', headers: { authorization: `Bearer ${room.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    try {
      const sent = await call({ text: 'Ascend: hello' });
      assert.equal(sent.status, 200);
      assert.deepEqual(await sent.json(), { sent: Boolean(ntfy) });
      assert.equal(pushed.filter(push => push.url === ntfy).length, ntfy ? 1 : 0);
      assert.equal((await call({ text: '' })).status, 400);
      assert.equal((await call({ text: 'x'.repeat(201) })).status, 400);
      assert.equal((await call({})).status, 400);
    } finally {
      await room.close();
    }
  }
});

test('an answer reaches the team\'s question over the API, once', async () => {
  const { room, call } = await boot({ respond: ({ stage, args }) => {
    if (stage === 'plan') return { text: json({ tasks: [{ title: 'A', assignee: 'claude', description: 'd', owns: ['a/'] }] }) };
    if (stage === 'build') return args.includes('--resume') ? { text: 'ok', files: { 'a/x.txt': 'x' } } : { text: json({ ask: { to: 'owner', question: 'Dark?' } }) };
    return { text: stage === 'review' ? json({ verdict: 'ok' }) : 'x' };
  } });
  try {
    assert.equal((await call('POST', '/sessions/current/answer', { n: 1, text: 'Yes' })).status, 404);
    await call('POST', '/sessions', { project: 'ask-app', task: 't', roles: ROLES, team: true });
    const current = async () => (await (await call('GET', '/sessions/current')).json()).session;
    const reach = async check => { for (let i = 0; i < 400; i++) { const s = await current(); if (check(s)) return s; await new Promise(r => setTimeout(r, 25)); } assert.fail('waited too long'); };
    await reach(s => s.stage === 'gate-plan');
    await call('POST', '/sessions/current/gate', { gate: 'plan', decision: 'approve' });
    const asked = await reach(s => s.attention?.kind === 'question');
    assert.equal((await call('POST', '/sessions/current/answer', { n: asked.attention.n, text: '' })).status, 400);
    assert.equal((await call('POST', '/sessions/current/answer', { n: asked.attention.n, text: 'Yes' })).status, 200);
    assert.equal((await call('POST', '/sessions/current/answer', { n: asked.attention.n, text: 'No' })).status, 409);
    const answered = await reach(s => s.questions[0].answer);
    assert.equal(answered.questions[0].answer, 'Yes');
  } finally {
    await call('POST', '/sessions/current/stop');
    await room.close();
  }
});

test('projects: every known folder is listed, one is described when asked, and its lines can be edited', async t => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const asked = [];
  const { dataDir, buildsRoot } = tempRoom();
  const dir = join(buildsRoot, 'planets');
  mkdirSync(buildsRoot, { recursive: true });
  createProject(dir);
  writeFileSync(join(dir, 'app.js'), '1');
  commitAll(dir, 'app');
  const runTurn = fakeRunTurn(async c => { asked.push(c); await wait; return { text: json({ items: [{ text: 'You can see planets.', files: ['app.js'] }] }) }; });
  const room = await startRoomServer({ dataDir, settings: testSettings(buildsRoot), runTurn, probe: async () => ({ state: 'ready' }), port: 0 });
  t.after(() => room.close());
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${room.port}${path}`, { method, headers: { authorization: `Bearer ${room.token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, ...(await res.json()) };
  };
  const { projects: [planets] } = await call('GET', '/projects');
  assert.deepEqual([planets.name, planets.at, planets.empty], ['planets', null, true]);
  const at = `/projects/${planets.key}`;
  assert.deepEqual((await call('GET', at)).page.working, []);
  const allReady = async () => Object.values((await call('GET', '/status')).agents).every(a => a.state === 'ready');
  for (let i = 0; i < 100 && !(await allReady()); i++) await new Promise(r => setTimeout(r, 10));
  const { path } = await call('POST', '/desk/paths', { name: 'Projects', kind: 'path' });
  assert.equal((await call('POST', `/desk/paths/${path.id}`, { repo: dir, agents: ['agy'] })).status, 200);
  assert.equal((await call('POST', `${at}/describe`)).status, 202);
  assert.equal((await call('POST', `${at}/describe`)).status, 409, 'one at a time');
  assert.equal((await call('GET', at)).describing, true);
  release();
  let view = await call('GET', at);
  for (let i = 0; i < 200 && view.describing; i++) { await new Promise(r => setTimeout(r, 20)); view = await call('GET', at); }
  assert.deepEqual([view.page.working.map(i => i.text), view.error], [['You can see planets.'], null]);
  assert.deepEqual([asked.length, asked[0].agent, asked[0].cwd, asked[0].mode], [1, 'agy', dir, 'read'], 'an AI that a path refuses does not get its folder this way');
  assert.equal((await call('POST', `${at}/describe`)).error, 'PAGE_NOT_EMPTY');
  assert.deepEqual((await call('POST', at, { do: 'remove', id: view.page.working[0].id })).page.working, []);
  assert.equal((await call('POST', at, { do: 'remove', id: 'x' })).status, 404);
  for (const bad of ['/projects/nope-123456', '/projects/..%2f..%2fready', '/projects/planets']) assert.equal((await call('GET', bad)).status, 404, bad);
});

test('what went wrong: a past session keeps its card, takes the owner\'s reason and can become a test case', async t => {
  const { room, call, dataDir } = await boot({ respond: ({ stage, agent }) => {
    if (stage === 'plan') return { text: json({ tasks: [{ title: 'A', assignee: 'claude', description: 'd' }] }) };
    return stage === 'build' ? { text: 'ok', files: { 'a.txt': agent } } : { text: 'Done.' };
  } });
  t.after(() => room.close());
  const { session } = await (await call('POST', '/sessions', { project: 'p', task: 't', roles: ROLES })).json();
  const at = async stage => { for (let i = 0; i < 200; i++) { const { session: s } = await (await call('GET', `/sessions/${session.id}`)).json(); if (s.stage === stage) return s; await new Promise(r => setTimeout(r, 25)); } throw new Error(stage); };
  await at('gate-plan');
  await call('POST', '/sessions/current/gate', { gate: 'plan', decision: 'approve' });
  await at('gate-result');
  assert.equal((await call('POST', `/sessions/${session.id}/why`, { text: 'x' })).status, 409);
  await call('POST', '/sessions/current/gate', { gate: 'result', decision: 'reject' });
  await at('rejected');
  assert.equal((await call('POST', `/sessions/${session.id}/why`, { text: 'Wrong colours' })).status, 200);
  assert.equal((await at('rejected')).why, 'Wrong colours');
  // Another session takes its place, and it becomes a past one.
  const next = await (await call('POST', '/sessions', { project: 'q', task: 't', roles: ROLES })).json();
  assert.notEqual(next.session.id, session.id);
  assert.equal((await call('POST', `/sessions/${session.id}/why`, { text: 'Too slow' })).status, 200);
  const past = await at('rejected');
  assert.equal(past.why, 'Too slow');
  assert.equal(past.wentWrong.title, 'You rejected the result');
  assert.equal(past.troubles, undefined);
  const kept = await call('POST', `/sessions/${session.id}/case`);
  assert.equal(kept.status, 201);
  const { case: saved } = await kept.json();
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'cases', saved.id, 'case.json'), 'utf8')).why, 'Too slow');
  assert.equal((await at('rejected')).wentWrong.kept, saved.id);
  assert.equal((await call('POST', '/sessions/1-aaaaaa/case')).status, 404);
  assert.equal((await call('POST', '/sessions/..%2f..%2fx/case')).status, 400);
});

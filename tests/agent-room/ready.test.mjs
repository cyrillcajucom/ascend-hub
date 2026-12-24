import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { freeCheck, needsRealQuestion } from '../../scripts/agent-room/ready.mjs';
import { startRoomServer } from '../../scripts/agent-room/server.mjs';
import { fakeRunTurn, tempRoom, testSettings } from './helpers.mjs';

const settings = testSettings('D:\\b');
const USAGE = 'Gemini Models\tWeekly Limit Remaining\t54%\t2026-12-29T04:20:56Z\nGemini Models\tFive Hour Limit Remaining\t100%\t2026-12-24T21:24:29Z';

test('signed in is read from the tool itself, without a question to the AI', async () => {
  const asked = [];
  const run = answer => async (command, args) => { asked.push(args.join(' ')); return answer; };
  assert.deepEqual(await freeCheck('codex', settings, run({ code: 0, stdout: 'Logged in using ChatGPT' })), { state: 'ready' });
  assert.deepEqual(await freeCheck('claude', settings, run({ code: 0, stdout: '{"authMethod":"claude.ai"}' })), { state: 'ready' });
  const gemini = await freeCheck('agy', settings, run({ code: 0, stdout: USAGE }));
  assert.equal(gemini.state, 'ready');
  assert.equal(gemini.quota.weekly.usedPercent, 46, 'the same call names the limits');
  assert.deepEqual(asked, ['login status', 'auth status', 'usage']);
});

test('anything but a clear yes is no answer, and a real question decides', async () => {
  const run = answer => async () => answer;
  assert.equal(await freeCheck('claude', settings, run({ code: 1, stdout: '{}' })), null);
  assert.equal(await freeCheck('codex', settings, run({ code: null, stdout: '' })), null);
  assert.equal(await freeCheck('agy', settings, run({ code: 0, stdout: 'please sign in' })), null);
});

test('a real question is due when an AI has not answered anything for a day', () => {
  const now = Date.parse('2026-12-25T10:00:00Z');
  assert.ok(needsRealQuestion(undefined, now));
  assert.ok(needsRealQuestion('nonsense', now));
  assert.ok(needsRealQuestion('2026-12-24T09:59:00Z', now));
  assert.ok(!needsRealQuestion('2026-12-24T10:01:00Z', now));
});

// A room whose AIs are asked for real unless they answered lately. provedAt: what an earlier run wrote down.
async function room(t, { provedAt, respond = () => ({ text: 'READY' }), check = async () => ({ state: 'ready' }), dataDir } = {}) {
  const temp = tempRoom();
  const dir = dataDir ?? temp.dataDir;
  if (provedAt) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ready.json'), JSON.stringify(provedAt));
  }
  const calls = [];
  const started = await startRoomServer({ dataDir: dir, settings: testSettings(temp.buildsRoot), runTurn: fakeRunTurn(respond, calls), check, port: 0, probeTtlMs: 0 });
  t.after(() => started.close());
  const call = async (method, path, body) => (await fetch(`http://127.0.0.1:${started.port}${path}`, { method, headers: { authorization: `Bearer ${started.token}` }, body: body && JSON.stringify(body) })).json();
  // One look at the page, then time for the checks it started.
  const look = async () => { await call('GET', '/status'); await new Promise(resolve => setTimeout(resolve, 30)); return (await call('GET', '/status')).agents; };
  await new Promise(resolve => setTimeout(resolve, 30));
  return { dataDir: dir, calls, call, look, close: () => started.close(), asked: () => calls.filter(c => c.prompt.includes('READY')).map(c => c.agent).sort() };
}
const lately = () => { const at = new Date(Date.now() - 3600_000).toISOString(); return { codex: at, claude: at, agy: at }; };

test('an open Room page asks no AI anything while they all answered lately', async t => {
  const r = await room(t, { provedAt: lately() });
  for (let i = 0; i < 5; i++) await r.look();
  assert.deepEqual(r.asked(), []);
  const agents = await r.look();
  assert.ok(Object.values(agents).every(a => ['ready', 'checking'].includes(a.state)));
});

test('without a proof each AI is asked once, and the proof outlives the room', async t => {
  const first = await room(t);
  for (let i = 0; i < 3; i++) await first.look();
  assert.deepEqual(first.asked(), ['agy', 'claude', 'codex']);
  await first.close();
  assert.ok(existsSync(join(first.dataDir, 'ready.json')));
  const second = await room(t, { dataDir: first.dataDir });
  await second.look();
  assert.deepEqual(second.asked(), []);
});

test('an AI that is signed out, or fails at its work, is asked for real again and shown as offline', async t => {
  const signedOut = await room(t, { provedAt: lately(), check: async id => (id === 'claude' ? null : { state: 'ready' }), respond: ({ agent }) => (agent === 'claude' ? { ok: false, text: '' } : { text: 'READY' }) });
  assert.deepEqual(signedOut.asked().filter((a, i, all) => all.indexOf(a) === i), ['claude']);
  let state = (await signedOut.look()).claude.state;
  for (let i = 0; i < 20 && state === 'checking'; i++) state = (await signedOut.look()).claude.state;
  assert.equal(state, 'offline');
  assert.equal(JSON.parse(readFileSync(join(signedOut.dataDir, 'ready.json'), 'utf8')).claude ?? null, null, 'a failed turn is the end of the proof');
});

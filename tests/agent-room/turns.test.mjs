import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test from 'node:test';
import { buildInvocation } from '../../scripts/agent-room/agents.mjs';
import { RoomSession } from '../../scripts/agent-room/session.mjs';
import { fakeRunTurn, tempRoom, testSettings } from './helpers.mjs';

const ROLES = { orchestrator: 'agy', coders: ['claude', 'codex'], reviewer: null };

function start(respond, body = {}) {
  const { dataDir, buildsRoot } = tempRoom();
  const calls = [];
  const session = RoomSession.create({ dataDir, settings: testSettings(buildsRoot), runTurn: fakeRunTurn(respond, calls) }, { project: 'turns', task: 't', roles: ROLES, ...body });
  return { session, calls };
}

const side = (session, task, extra = {}) => session.turn('codex', 'edit', `Do ${task.id}`, 'editing', [], { side: true, task, ...extra });

test('two turns of the same AI at once keep their own answer, usage and errors', async () => {
  let release;
  const both = new Promise(resolve => { release = resolve; });
  const { session, calls } = start(async c => {
    const one = c.prompt === 'Do 1';
    if (calls.length === 2) release();
    await both;
    c.emit({ type: 'thread.started', thread_id: `thread-${one ? 1 : 2}` });
    if (!one) {
      c.emit({ type: 'turn.failed', error: { message: 'You have hit your usage limit.' } });
      return { ok: false };
    }
    c.emit({ type: 'turn.completed', usage: { input_tokens: 90, output_tokens: 10 } });
    return { text: 'done 1' };
  });
  const [first, second] = [{ id: 1 }, { id: 2 }];
  const answers = await Promise.all([side(session, first), side(session, second)]);
  assert.deepEqual(answers, ['done 1', null]);
  const out = c => c.args[c.args.indexOf('-o') + 1];
  assert.notEqual(out(calls[0]), out(calls[1]));
  assert.equal(calls.length, 2, 'a limit is not tried again at once');
  assert.deepEqual(first.conversation, { agent: 'codex', id: 'thread-1' });
  assert.equal(first.limitedUntil, undefined);
  assert.ok(Date.parse(second.limitedUntil) > Date.now());
  assert.equal(session.state.usage.codex.turns, 1, 'the limited turn is not counted');
  assert.equal(session.state.usage.codex.tokens, 100);
  assert.equal(session.state.pause, null, 'a part waits by itself');
  const said = session.transcript.find(m => m.from === 'codex');
  assert.deepEqual([said.task, said.usage.tokens], [1, 100]);
  assert.deepEqual(readdirSync(session.dir).filter(f => f.startsWith('last-')), []);
});

test('a session limit that two turns reach at once pauses once', async () => {
  const { session } = start(() => ({ text: 'x' }), { limits: { turns: 1 } });
  session.state.turns = session.state.limits.turns;
  await Promise.all([side(session, { id: 1 }), side(session, { id: 2 })]);
  assert.equal(session.transcript.filter(m => m.text.startsWith('Paused:')).length, 1);
});

test('a conversation that cannot be continued becomes a new one with the whole prompt', async () => {
  const { session, calls } = start(c => (c.args.includes('resume') ? { ok: false } : { text: 'done' }));
  assert.equal(await side(session, { id: 1 }, { resume: { id: 'old', prompt: 'The answer is 5.' } }), 'done');
  assert.deepEqual(calls.map(c => [c.prompt, c.args.includes('resume')]), [['The answer is 5.', true], ['Do 1', false]]);
});

test('each tool continues its own conversation', () => {
  const args = (agent, resume) => buildInvocation(agent, 'edit', 'go on', { cwd: 'D:\\x', settings: testSettings('D:\\b'), outFile: 'o', resume }).args;
  const codex = args('codex', 'abc');
  assert.ok(codex.indexOf('--sandbox') < codex.indexOf('resume'), 'Codex refuses --sandbox after resume');
  assert.ok(codex.indexOf('-C') < codex.indexOf('resume'));
  assert.deepEqual(codex.slice(-2), ['abc', '-']);
  assert.equal(args('claude', 'abc')[args('claude', 'abc').indexOf('--resume') + 1], 'abc');
  assert.equal(args('agy', 'abc')[args('agy', 'abc').indexOf('--conversation') + 1], 'abc');
  for (const agent of ['codex', 'claude', 'agy']) assert.ok(!args(agent).some(a => ['resume', '--resume', '--conversation'].includes(a)), agent);
});

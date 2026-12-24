import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ntfyMessage } from '../../scripts/agent-room/notify.mjs';
import { readAsk } from '../../scripts/agent-room/questions.mjs';
import { json, part, runTeam } from './helpers.mjs';

const ask = (to, question) => ({ text: `I need to know this.\n${json({ ask: { to, question } })}` });
const done = id => ({ text: 'ok', files: { [`${id === 1 ? 'ui' : 'scene'}/x.txt`]: 'x' } });
const PARTS = [part('UI', 'claude', ['ui/']), part('3D', 'codex', ['scene/'])];
const until = async check => { for (let i = 0; i < 400 && !check(); i++) await new Promise(r => setTimeout(r, 25)); assert.ok(check(), 'waited too long'); };
const ofPart = (run, id) => run.builds.filter(c => new RegExp(`task ${id}\\b`).test(c.prompt));

test('a question is read from the last json block, and only a real one', () => {
  const tasks = PARTS.map((t, i) => ({ ...t, id: i + 1 }));
  const read = value => readAsk(json(value), tasks, 1);
  assert.deepEqual(read({ ask: { to: 2, question: ' How big? ' } }), { to: 2, question: 'How big?' });
  assert.deepEqual(read({ ask: { to: 'owner', question: 'Dark?' } }), { to: 'owner', question: 'Dark?' });
  assert.match(read({ ask: { to: 1, question: 'Me?' } }).error, /part 2, 3D/);
  assert.match(read({ ask: { to: 9, question: 'Who?' } }).error, /part 2, 3D/);
  assert.match(read({ ask: { to: 2, question: '' } }).error, /question/);
  assert.match(read({ ask: 'x' }).error, /question/);
  assert.equal(read({ size: 3 }), null);
  assert.equal(readAsk('I changed ui/x.txt.', tasks, 1), null);
  for (const broken of ['```json\n{"ask": {"to": 2, "question": "How\nbig?"}}\n```', '```json\n{"ask": {"to": 2, "question": "How big?",}}\n```', '```\n{"ask": {"to": 2, "question": "How big?"}}\n```', 'I need this: { "ask": {"to": 2, "question": "How big?"} }']) {
    assert.match(readAsk(broken, tasks, 1).error, /could not be read/, broken);
  }
});

test('a part asks another, gets an answer and goes on with its unfinished work', { timeout: 60_000 }, async () => {
  const run = await runTeam(PARTS, async (c, id, { session }) => {
    if (id === 1 && !c.resumed) return { ...ask(2, 'How big is the canvas?'), files: { 'ui/half.txt': 'half' } };
    if (id === 2) await until(() => session.state.questions?.[0].answer);
    return done(id);
  }, { answer: () => ({ text: '800 by 600, in scene/size.js' }) });
  const [answer] = run.calls.filter(c => c.stage === 'answer');
  assert.deepEqual([answer.agent, answer.mode], ['codex', 'read']);
  assert.match(answer.cwd, /-t2$/, 'it reads the other part\'s unfinished copy');
  assert.match(answer.prompt, /How big is the canvas\?/);
  assert.match(answer.prompt, /about 3D/);
  assert.match(ofPart(run, 1)[1].prompt, /800 by 600/);
  assert.equal(run.session.state.stage, 'gate-result');
  assert.ok(existsSync(join(run.session.state.projectDir, 'ui/half.txt')));
  assert.deepEqual(run.session.state.questions.map(q => [q.n, q.task, q.to, q.by, q.answer]), [[1, 1, 2, 'codex', '800 by 600, in scene/size.js']]);
  assert.equal(run.session.state.plan.tasks[0].rounds, 1, 'asking is not a new round');
  assert.deepEqual(run.session.transcript.filter(m => m.ask === 1).map(m => [m.from, m.kind, m.by, m.to, m.text]),
    [['room', 'ask', 'claude', ['codex'], 'Claude (task 1) asks part 2, 3D: How big is the canvas?'], ['codex', undefined, undefined, ['claude'], '800 by 600, in scene/size.js']], 'the page can show the answer under the question');
  const look = run.calls.find(c => c.stage === 'review' && /Part 2/.test(c.prompt));
  assert.match(look.prompt, /800 by 600/, 'the second look knows what was promised');
});

test('a part that has not started answers now and must keep to it; a merged one is read in the project folder', { timeout: 60_000 }, async () => {
  const later = await runTeam([PARTS[0], part('3D', 'codex', ['scene/'], { after: [1] })], (c, id) => (id === 1 && !c.resumed ? ask(2, 'How big?') : done(id)), { answer: () => ({ text: '800 by 600' }) });
  assert.equal(later.calls.find(c => c.stage === 'answer').cwd, later.session.state.projectDir);
  assert.match(ofPart(later, 2)[0].prompt, /You promised[^]*800 by 600/);
  const merged = await runTeam([PARTS[0], part('3D', 'codex', ['scene/'], { after: [1] })], (c, id) => (id === 2 && !c.resumed ? ask(1, 'Which colour?') : done(id)));
  const [answer] = merged.calls.filter(c => c.stage === 'answer');
  assert.deepEqual([answer.agent, answer.cwd], ['claude', merged.session.state.projectDir]);
});

test('the third question of a round is refused, and a wrong one does not count', { timeout: 60_000 }, async () => {
  const asked = [ask(9, 'Who?'), ask(2, 'One?'), ask(2, 'Two?'), ask(2, 'Three?')];
  let n = 0;
  const run = await runTeam(PARTS, (c, id) => (id === 1 && n < asked.length ? asked[n++] : done(id)));
  const prompts = ofPart(run, 1).map(c => c.prompt);
  assert.equal(prompts.length, 5);
  assert.match(prompts[1], /part 2, 3D/);
  assert.match(prompts[4], /Decide yourself and write your assumption in the summary/);
  assert.equal(run.calls.filter(c => c.stage === 'answer').length, 2);
  assert.equal(run.session.state.stage, 'gate-result');
});

test('an AI that only asks does not keep the room busy for ever', { timeout: 60_000 }, async () => {
  const run = await runTeam([PARTS[0]], () => ask(9, 'Who?'), { change: s => { s.state.limits.rounds = 1; } });
  assert.ok(run.builds.length <= 6, String(run.builds.length));
  assert.ok(run.session.state.pause);
});

test('a conversation that cannot go on starts again with the question, the answer and the same copy', { timeout: 60_000 }, async () => {
  const run = await runTeam(PARTS, (c, id) => {
    if (id === 1 && c.resumed) return { ok: false, stderr: 'no conversation with that id' };
    if (id === 1 && !/800 by 600/.test(c.prompt)) return { ...ask(2, 'How big is the canvas?'), files: { 'ui/half.txt': 'half' } };
    return done(id);
  }, { answer: () => ({ text: '800 by 600' }) });
  const last = ofPart(run, 1).at(-1);
  assert.equal(last.resumed, false);
  assert.match(last.prompt, /Do ONLY task 1[^]*How big is the canvas\?[^]*800 by 600/);
  assert.equal(last.cwd, ofPart(run, 1)[0].cwd);
  assert.equal(run.session.state.stage, 'gate-result');
});

test('when the AI that should answer is at its limit the next one does', { timeout: 60_000 }, async () => {
  const run = await runTeam([PARTS[0], part('3D', 'codex', ['scene/'], { after: [1] })], (c, id) => (id === 1 && !c.resumed ? ask(2, 'How big?') : done(id)), { answer: c => {
    if (c.agent !== 'codex') return { text: 'small' };
    c.emit({ type: 'error', message: 'usage limit reached' });
    return { ok: false };
  } });
  assert.deepEqual(run.calls.filter(c => c.stage === 'answer').map(c => c.agent), ['codex', 'agy']);
  assert.equal(run.session.state.questions[0].by, 'agy');
});

test('a question for the owner stops only its own part', { timeout: 60_000 }, async () => {
  const seen = [];
  const run = await runTeam(PARTS, (c, id) => (id === 1 && !c.resumed ? ask('owner', 'Dark or light?') : done(id)), { change: s => { s.onAttention = a => seen.push(a); } });
  const { session } = run;
  assert.deepEqual(session.state.plan.tasks.map(t => t.status), ['waiting', 'done']);
  const { attention } = session.view();
  assert.deepEqual([attention.kind, attention.n, attention.decisions], ['question', 1, ['answer']]);
  assert.match(attention.summary, /UI[^]*Dark or light\?/);
  assert.deepEqual(seen.map(a => a.kind), ['question'], 'the phone hears of it once');
  assert.match(ntfyMessage(attention, session.state).title, /question/);
  assert.throws(() => session.answer(1, '  '), { code: 'ANSWER_INVALID' });
  assert.throws(() => session.answer(7, 'Dark'), { code: 'QUESTION_CLOSED' });
  session.answer(1, 'Dark blue');
  assert.throws(() => session.answer(1, 'Light'), { code: 'QUESTION_CLOSED' });
  await session.loop;
  assert.equal(session.state.stage, 'gate-result');
  assert.match(ofPart(run, 1)[1].prompt, /Dark or light\?[^]*Dark blue/);
  assert.equal(session.state.questions[0].by, 'owner');
  assert.deepEqual(session.transcript.filter(m => m.ask === 1).map(m => [m.kind, m.to, m.text]), [['ask', [], 'Claude (task 1) asks the owner: Dark or light?'], [undefined, undefined, 'Owner answered task 1: Dark blue']]);
  assert.equal(session.state.plan.tasks[0].rounds, 1);
});

test('an answer that comes while another part works lets the part go on at once', { timeout: 60_000 }, async () => {
  let open;
  const held = new Promise(resolve => { open = resolve; });
  const run = await runTeam(PARTS, async (c, id) => {
    if (id === 2) await held;
    return id === 1 && !c.resumed ? ask('owner', 'Dark or light?') : done(id);
  }, { wait: false });
  const { session } = run;
  await until(() => session.view().attention?.kind === 'question');
  assert.equal(session.state.pause, null);
  session.answer(1, 'Dark');
  await until(() => session.state.plan.tasks[0].status === 'done');
  open();
  await run.done;
  assert.equal(session.state.stage, 'gate-result');
});

test('the Executive answers from the notes first, and says so', { timeout: 60_000 }, async () => {
  const asked = [];
  const run = await runTeam(PARTS, (c, id) => (id === 1 && !c.resumed ? ask('owner', 'Dark or light?') : done(id)),
    { change: s => { s.askExecutive = async q => { asked.push(q); return 'Dark, always'; }; } });
  assert.equal(run.session.state.stage, 'gate-result');
  assert.deepEqual([asked[0].question, [...asked[0].agents].sort()], ['Dark or light?', ['agy', 'claude', 'codex']]);
  assert.equal(run.session.state.questions[0].by, 'executive');
  assert.match(run.session.transcript.map(m => m.text).join('\n'), /from your notes/i);
  const failing = await runTeam([PARTS[0]], () => ask('owner', 'Dark?'), { change: s => { s.askExecutive = async () => { throw new Error('offline'); }; } });
  assert.equal(failing.session.view().attention.kind, 'question', 'then the owner is asked');
});

test('Stop and going back close open questions', { timeout: 60_000 }, async () => {
  const start = () => runTeam([PARTS[0]], c => (/Do ONLY/.test(c.prompt) && !/again/.test(c.prompt) ? ask('owner', 'Dark?') : done(1)));
  const stopped = await start();
  await stopped.session.stop();
  assert.throws(() => stopped.session.answer(1, 'Dark'), { code: 'QUESTION_CLOSED' });
  assert.equal(stopped.session.view().attention, null);
  const back = await start();
  await back.session.rewind({ to: 'task', task: 1 });
  assert.throws(() => back.session.answer(1, 'Dark'), { code: 'QUESTION_CLOSED' });
  assert.equal(back.session.view().attention.n, 2, 'the part asks again');
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Brain } from '../../scripts/agent-room/brain.mjs';
import { actions, desk, makeDiary } from './desk-helpers.mjs';
import { json } from './helpers.mjs';

const LIMIT = { event: 'result', result: { status: 'ERROR', error: '429 Individual quota reached. Resets in 22m40s' } };
const CODEX_LIMIT = { type: 'turn.failed', error: { message: '429 Too Many Requests' } };

test('a path answers, keeps its own note and changes no other path', async () => {
  const { chat, brain, tasks, snapshot, ask } = desk(() => actions({ type: 'note', text: 'Report is due Friday' }));
  const before = snapshot(p => p.id !== tasks.id);
  const answer = await ask(tasks, 'The report is due Friday');
  assert.equal(answer.from, 'codex');
  assert.deepEqual([answer.level, answer.auto, answer.model], ['quick', true, 'gpt-5.6-luna']);
  assert.match(brain.notes(tasks.id).text, /- Report is due Friday/);
  assert.deepEqual(snapshot(p => p.id !== tasks.id), before);
  assert.equal(chat.act(tasks.id, { message: answer.id, n: 1, do: 'undo' }).actions[0].state, 'undone');
  assert.doesNotMatch(brain.notes(tasks.id).text, /Report is due/);
  assert.throws(() => chat.act(tasks.id, { message: answer.id, n: 1, do: 'undo' }), { code: 'ACTION_CLOSED' });
});

test('the next turn sees the notes and the chat so far, and the question only once', async () => {
  const { calls, tasks, ask } = desk(({ prompt }) => (prompt.includes('Second') ? { text: 'two' } : { text: `one\n${json({ actions: [{ type: 'note', text: 'Likes tea' }] })}` }));
  await ask(tasks, 'First?');
  await ask(tasks, 'Second?');
  const { prompt } = calls.at(-1);
  assert.match(prompt, /- Likes tea/);
  assert.match(prompt, /Owner: First\?/);
  assert.match(prompt, /Codex: one/);
  assert.equal(prompt.split('Second?').length, 2);
});

test('one "too many requests" rests an AI for a minute, the next for ten, and an answer starts over', async () => {
  let now = Date.parse('2026-12-25T10:00:00Z');
  let refuse = true;
  const { chat, ask, tasks } = desk(({ agent, emit }) => {
    if (agent !== 'codex' || !refuse) return { text: 'ok' };
    emit(CODEX_LIMIT);
    return { ok: false };
  }, { room: { now: () => now, quotaOf: () => ({ fiveHour: { usedPercent: 10, resetsAt: '2026-12-25T12:00:00Z' }, weekly: null }) } });
  const rest = async () => { await ask(tasks, 'hi'); return (chat.coolingUntil.codex - now) / 60_000; };
  assert.equal(await rest(), 1);
  now += 61_000;
  assert.equal(await rest(), 10);
  now += 601_000;
  refuse = false;
  await ask(tasks, 'hi');
  refuse = true;
  assert.equal(await rest(), 1);
});

test('when an AI is at its limit the next one answers, and the first is tried last for a while', async () => {
  const { brain, tasks, calls, ask } = desk(({ agent, emit }) => {
    if (agent !== 'codex') return { text: 'hi' };
    emit(CODEX_LIMIT);
    return { ok: false };
  });
  await ask(tasks, 'one');
  await ask(tasks, 'two');
  assert.deepEqual(calls.map(c => c.agent), ['codex', 'claude', 'claude']);
  assert.deepEqual(brain.chat(tasks.id)[1].tried, [{ agent: 'codex', model: 'gpt-5.6-luna', why: 'at its limit' }]);
});

test('no AI allowed by every path means no AI is run', async () => {
  const { brain, tasks, hub, calls, ask } = desk(() => ({ text: 'x' }));
  brain.update(tasks.id, { agents: ['claude'] });
  brain.update(hub.id, { agents: ['codex'], looks: [tasks.id] });
  const answer = await ask(hub, 'hello');
  assert.deepEqual(calls, []);
  assert.equal(answer.from, 'hub');
  assert.equal(answer.failed, true);
  assert.match(answer.text, /No AI is allowed by every path/);
});

test('an answer that drew on a private path is not shown to an AI that path refuses', async () => {
  const { brain, tasks, hub, calls, ask } = desk(({ prompt }) => ({ text: prompt.endsWith('first?') ? 'SECRET from Tasks' : prompt.endsWith('third?') ? 'As I said: SECRET' : 'ok' }));
  brain.update(tasks.id, { agents: ['claude'] });
  brain.update(hub.id, { looks: [tasks.id] });
  await ask(hub, 'first?');
  brain.update(hub.id, { looks: [], agents: ['codex'] });
  await ask(hub, 'second?');
  assert.equal(calls.at(-1).agent, 'codex');
  assert.doesNotMatch(calls.at(-1).prompt, /SECRET/);
  brain.update(hub.id, { agents: ['claude'] });
  await ask(hub, 'third?');
  assert.match(calls.at(-1).prompt, /SECRET/, 'an AI the private path allows still sees it');
  brain.update(hub.id, { agents: ['codex'] });
  await ask(hub, 'fourth?');
  assert.doesNotMatch(calls.at(-1).prompt, /SECRET/, 'an answer that repeats a private one is just as private');
  brain.update(tasks.id, { archived: true });
  brain.remove(tasks.id);
  await ask(hub, 'fifth?');
  assert.doesNotMatch(calls.at(-1).prompt, /SECRET/, 'deleting the private path does not open what came from it');
});

test('a note that came from a private path is not shown to an AI that path refuses', async () => {
  const { brain, tasks, projects, hub, calls, ask } = desk(({ prompt }) => (prompt.endsWith('learn it') ? actions({ type: 'note', text: 'The code is SECRET' })
    : prompt.endsWith('repeat it') ? { text: 'As noted: SECRET' } : prompt.endsWith('fail') ? { ok: false } : { text: 'ok' }));
  const seen = () => calls.splice(0).map(c => [c.agent, c.prompt.includes('SECRET')]);
  brain.update(tasks.id, { agents: ['claude'] });
  brain.update(hub.id, { looks: [tasks.id] });
  await ask(hub, 'learn it');
  assert.match(brain.notes(hub.id).text, /- The code is SECRET/);
  seen();

  // Projects reads its sub path Hub, and neither of the two refuses anyone.
  await ask(projects, 'fail', 'normal');
  assert.deepEqual(seen(), [['claude', true], ['codex', false], ['agy', false]]);
  await ask(projects, 'hi', 'quick');
  assert.match(calls[0].prompt, /1 line is kept from you/);
  assert.deepEqual(seen(), [['codex', false]]);
  await ask(projects, 'repeat it', 'normal');
  await ask(projects, 'and now?', 'quick');
  assert.deepEqual(seen(), [['claude', true], ['codex', false]], 'an answer drawn from such a note is just as private');

  brain.update(hub.id, { looks: [] });
  await ask(hub, 'fail', 'normal');
  assert.deepEqual(seen(), [['claude', true], ['codex', false], ['agy', false]], 'Hub no longer looks at Tasks');
  brain.update(tasks.id, { archived: true });
  brain.remove(tasks.id);
  await ask(hub, 'fail', 'normal');
  assert.deepEqual(seen(), [['claude', true], ['codex', false], ['agy', false]], 'Tasks is deleted');

  brain.writeNotes(hub.id, '- The code was SECRET', brain.notes(hub.id).version);
  await ask(hub, 'hi', 'quick');
  assert.deepEqual(seen(), [['codex', true]], 'a line the owner rewrote is the owner\'s own');
});

test('notes learned from a path open to every AI outlive that path', async () => {
  const { brain, tasks, hub, calls, ask } = desk(({ prompt }) => (prompt.endsWith('learn it') ? actions({ type: 'note', text: 'Likes tea' }) : { text: 'ok' }));
  brain.update(hub.id, { looks: [tasks.id] });
  await ask(hub, 'learn it');
  brain.update(tasks.id, { archived: true });
  brain.remove(tasks.id);
  await ask(hub, 'hi');
  assert.match(calls.at(-1).prompt, /- Likes tea/);
});

test('an AI unticked while another one is answering gets nothing', async () => {
  const { brain, hub, calls, ask } = desk(({ agent }) => {
    if (agent === 'claude') {
      brain.update(hub.id, { agents: ['claude', 'codex'] });
      brain.addNote(hub.id, 'Written just now');
    }
    return { ok: false };
  });
  const failed = await ask(hub, 'hi', 'normal');
  assert.deepEqual(calls.map(c => c.agent), ['claude', 'codex']);
  assert.deepEqual(failed.tried.map(t => t.agent), ['claude', 'codex']);
});

test('an answer keeps the sources it saw, also when permissions change while it is written', async () => {
  const { brain, tasks, hub, ask } = desk(({ prompt }) => {
    if (prompt.endsWith('second?')) brain.update(tasks.id, { agents: ['codex'] });
    return { text: 'SECRET' };
  });
  brain.update(tasks.id, { agents: ['claude'] });
  brain.update(hub.id, { looks: [tasks.id] });
  await ask(hub, 'first?');
  brain.update(hub.id, { looks: [] });
  assert.deepEqual((await ask(hub, 'second?', 'normal')).sources, [tasks.id]);
});

test('two turns run at once, a third waits, one path takes one at a time', async () => {
  const gate = Promise.withResolvers();
  const { chat, work, tasks, hub, calls } = desk(async () => { await gate.promise; return { text: 'ok' }; });
  for (const p of [work, tasks, hub]) chat.ask(p.id, { text: 'hi' });
  assert.throws(() => chat.ask(tasks.id, { text: 'again' }), { code: 'PATH_BUSY' });
  assert.throws(() => chat.retry(tasks.id), { code: 'PATH_BUSY' });
  await new Promise(r => setImmediate(r));
  assert.equal(calls.length, 2);
  assert.equal(chat.thinking(hub.id).agent, null);
  assert.equal(chat.thinking(tasks.id).agent, 'codex');
  assert.equal(chat.busy, true);
  gate.resolve();
  await Promise.all([work, tasks, hub].map(p => chat.settled(p.id)));
  assert.equal(calls.length, 3);
  assert.equal(chat.busy, false);
  assert.equal(chat.thinking(hub.id), null);
});

test('a question left unanswered by a restart can be tried again without asking twice', async () => {
  const { brain, tasks, chatOn } = desk(() => ({ text: 'late answer' }));
  brain.append(tasks.id, { from: 'you', text: 'still there?' }); // Hub died before the answer
  const chat = chatOn(new Brain(brain.settings));
  chat.retry(tasks.id);
  await chat.settled(tasks.id);
  assert.deepEqual(brain.chat(tasks.id).map(m => m.text), ['still there?', 'late answer']);
  assert.throws(() => chat.retry(tasks.id), { code: 'NOTHING_TO_RETRY' });
});

test('when every AI fails the chat says why for each, and Try again works', async () => {
  let broken = true;
  const { chat, brain, tasks, calls, ask } = desk(({ agent, emit }) => {
    if (!broken) return { text: 'back' };
    if (agent === 'agy') emit(LIMIT);
    if (agent === 'codex') emit({ type: 'turn.failed', error: { message: `model ${'x'.repeat(300)}` } });
    return { ok: false };
  });
  const failed = await ask(tasks, 'hello?', 'normal');
  assert.deepEqual([failed.from, failed.failed, failed.level, failed.auto], ['hub', true, 'normal', false]);
  assert.deepEqual(failed.tried.map(t => [t.agent, t.why.slice(0, 20)]), [['claude', 'stopped with code 1'], ['codex', `model ${'x'.repeat(14)}`], ['agy', 'at its limit']]);
  assert.equal(failed.tried[1].why.length, 200);
  broken = false;
  chat.retry(tasks.id);
  await chat.settled(tasks.id);
  assert.equal(brain.chat(tasks.id).at(-1).text, 'back');
  assert.equal(brain.chat(tasks.id).at(-1).level, 'normal', 'the level the owner picked still counts');
  assert.equal(calls.at(-1).prompt.split('hello?').length, 2);
});

test('a missing CLI, a timeout and an empty answer each move on to the next AI', async () => {
  const result = { ok: false, text: '', stderr: '', error: null, code: 1, timedOut: false, aborted: false, durationMs: 1 };
  const answers = { agy: { ...result, error: 'spawn agy.exe ENOENT', code: null }, claude: { ...result, timedOut: true }, codex: { ...result, ok: true, text: '```json\n{"actions": []}\n```' } };
  const { tasks, ask } = desk(null, { room: { runTurn: async invocation => answers[invocation.command.replace('fake-', '')] } });
  assert.deepEqual((await ask(tasks, 'hi')).tried.map(t => t.why), ['gave no answer', 'timed out', 'not installed']);
});

test('in Auto a quick model may hand over to a stronger one, once', async () => {
  const { calls, tasks, ask } = desk(({ args }) => (args.includes('gpt-5.6-luna') ? { text: json({ stronger: true }) } : { text: 'thought about it' }));
  const answer = await ask(tasks, 'Is this hard?');
  assert.deepEqual([answer.text, answer.from, answer.level], ['thought about it', 'claude', 'normal']);
  assert.deepEqual(answer.tried, [{ agent: 'codex', model: 'gpt-5.6-luna', why: 'asked for a stronger model' }]);
  assert.match(calls[0].prompt, /"stronger": true/);
  assert.doesNotMatch(calls[1].prompt, /"stronger": true/);
});

test('a level the owner picks is used as it is', async () => {
  const { calls, tasks, ask } = desk(() => ({ text: 'ok' }));
  const answer = await ask(tasks, 'hi', 'hard');
  assert.deepEqual([answer.level, answer.auto, answer.model, answer.from], ['hard', false, 'opus', 'claude']);
  assert.deepEqual(calls[0].args.slice(calls[0].args.indexOf('--model'), calls[0].args.indexOf('--model') + 2), ['--model', 'opus']);
  await ask(tasks, 'hi', 'quick');
  assert.doesNotMatch(calls[1].prompt, /stronger/);
});

test('only a real message to an active path is taken', () => {
  const { chat, brain, work, tasks } = desk(() => ({ text: 'ok' }));
  for (const text of ['', '  \n', 'x'.repeat(8001), 7, undefined]) assert.throws(() => chat.ask(tasks.id, { text }), { code: 'MESSAGE_INVALID' }, String(text).slice(0, 9));
  assert.throws(() => chat.ask(tasks.id, { text: 'hi', level: 'max' }), { code: 'MESSAGE_INVALID' });
  brain.update(work.id, { archived: true });
  assert.throws(() => chat.ask(tasks.id, { text: 'hi' }), { code: 'PATH_ARCHIVED' });
  assert.deepEqual(brain.chat(tasks.id), []);
});

test('a suggested path is made once, beside this one, and only when the owner says so', async () => {
  const { chat, brain, work, tasks, hub, ask } = desk(() => actions({ type: 'new-path', name: 'Reports' }, { type: 'new-path', name: 'Ideas' }));
  const answer = await ask(tasks, 'hi');
  assert.equal(brain.list().length, 4);
  const { made, state } = chat.act(tasks.id, { message: answer.id, n: 1, do: 'accept' }).actions[0];
  assert.equal(state, 'accepted');
  assert.deepEqual([brain.get(made).name, brain.get(made).parent], ['Reports', work.id]);
  assert.throws(() => chat.act(tasks.id, { message: answer.id, n: 1, do: 'accept' }), { code: 'ACTION_CLOSED' });
  assert.equal(chat.act(tasks.id, { message: answer.id, n: 2, do: 'undo' }).actions[1].state, 'undone');
  assert.throws(() => chat.act(tasks.id, { message: answer.id, n: 2, do: 'accept' }), { code: 'ACTION_CLOSED' });
  assert.throws(() => chat.act(tasks.id, { message: answer.id, n: 9, do: 'undo' }), { code: 'ACTION_UNKNOWN' });
  const mix = brain.create({ name: 'Both', kind: 'mix', looks: [tasks.id, hub.id] });
  const fromMix = await ask(mix, 'hi');
  assert.equal(brain.get(chat.act(mix.id, { message: fromMix.id, n: 1, do: 'accept' }).actions[0].made).parent, null);
});

test('a note is only undone while it is still there, and never kept twice', async () => {
  const { chat, brain, tasks, ask } = desk(() => actions({ type: 'note', text: 'Likes tea' }));
  const first = await ask(tasks, 'hi');
  const second = await ask(tasks, 'hi again');
  assert.deepEqual(second.actions[0], { n: 1, type: 'note', text: 'Likes tea', state: 'refused', why: 'It is already in the notes.' });
  brain.writeNotes(tasks.id, 'Likes coffee', brain.notes(tasks.id).version);
  assert.throws(() => chat.act(tasks.id, { message: first.id, n: 1, do: 'undo' }), { code: 'NOTE_GONE' });
  assert.equal(brain.notes(tasks.id).text, 'Likes coffee');
  brain.writeNotes(tasks.id, 'x'.repeat(19_999), brain.notes(tasks.id).version);
  assert.match((await ask(tasks, 'once more')).actions[0].why, /full/);
});

test('an AI works in the path\'s project, or in an empty folder, never in the brain', async () => {
  const { settings, brain, tasks, hub, calls, ask } = desk(() => ({ text: 'ok' }));
  const repo = join(settings.buildsRoot, 'site');
  mkdirSync(repo, { recursive: true });
  brain.update(hub.id, { repo });
  await ask(hub, 'hi');
  await ask(tasks, 'hi');
  assert.deepEqual(calls.map(c => c.cwd), [repo, join(settings.buildsRoot, '.desk')]);
  assert.ok(existsSync(calls[1].cwd));
  assert.deepEqual(calls.map(c => c.mode), ['read', 'read']);
  for (const p of [hub, tasks]) await ask(p, 'hi', 'normal');
  assert.deepEqual(calls.splice(2).map(c => c.args[c.args.indexOf('--tools') + 1]), ['Read,Grep,Glob', ''], 'only a path with a project folder can open files');
  settings.buildsRoot = join(settings.buildsRoot, 'moved');
  const gone = await ask(hub, 'still?');
  assert.equal(gone.failed, true);
  assert.match(gone.text, /project folder/);
  assert.equal(calls.length, 2);
});

test('an AI that runs a forbidden command is stopped and the next one answers', async () => {
  const { tasks, ask } = desk(({ agent, emit, signal }) => {
    if (agent !== 'codex') return { text: 'fine' };
    emit({ type: 'item.started', item: { type: 'command_execution', command: 'git push' } });
    return signal.aborted ? { aborted: true } : { text: 'pushed' };
  });
  const answer = await ask(tasks, 'hi');
  assert.equal(answer.text, 'fine');
  assert.equal(answer.tried[0].why, 'ran a command Hub does not allow');
});

test('closing stops running and waiting turns and writes nothing', async () => {
  const { chat, brain, work, tasks, hub, calls } = desk(({ signal }) => new Promise(resolve => signal.addEventListener('abort', () => resolve({ aborted: true }))));
  for (const p of [work, tasks, hub]) chat.ask(p.id, { text: 'hi' });
  await new Promise(r => setImmediate(r));
  const settled = [work, tasks, hub].map(p => chat.settled(p.id));
  chat.close();
  await Promise.all(settled);
  assert.equal(calls.length, 2);
  for (const p of [work, tasks, hub]) assert.deepEqual(brain.chat(p.id).map(m => m.from), ['you'], p.name);
});

test('a path deleted while an AI is thinking does not break the room', async t => {
  t.mock.method(console, 'warn', () => {});
  const { chat, brain, tasks } = desk(() => {
    brain.update(tasks.id, { archived: true });
    brain.remove(tasks.id);
    return { text: 'too late' };
  });
  chat.ask(tasks.id, { text: 'hi' });
  await chat.settled(tasks.id);
  assert.equal(chat.busy, false);
  assert.equal(brain.list().some(p => p.id === tasks.id), false);
});

test('Claude\'s limits are passed on, and history gets one commit per turn', async () => {
  const seen = [];
  const { brain, tasks, ask } = desk(({ agent, emit }) => {
    if (agent === 'claude') emit({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 1791984600 } } } });
    return { text: 'ok' };
  }, { room: { onQuota: (agent, quota) => seen.push([agent, quota.fiveHour.usedPercent]) } });
  await ask(tasks, 'hi', 'normal');
  assert.deepEqual(seen, [['claude', 50]]);
  assert.deepEqual(execFileSync('git', ['log', '--format=%s'], { cwd: brain.settings.brainRoot, encoding: 'utf8' }).trim().split('\n'), [`desk: ${tasks.id}`]);
});

const pad = n => String(n).padStart(2, '0');
const tomorrowAt = time => { const d = new Date(); d.setDate(d.getDate() + 1); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${time}`; };

test('a short entry is saved without any AI and can be undone', async () => {
  const { chat, tasksOf, tasks, calls, ask } = desk(() => ({ text: 'x' }));
  const answer = await ask(tasks, 'task write the weekly report');
  assert.deepEqual([calls.length, answer.from, answer.short, answer.text, answer.actions[0].state], [0, 'hub', true, 'Added.', 'done']);
  assert.deepEqual(tasksOf(tasks).map(t => t.text), ['write the weekly report']);
  chat.act(tasks.id, { message: answer.id, n: 1, do: 'undo' });
  assert.deepEqual(tasksOf(tasks), []);
  assert.throws(() => chat.act(tasks.id, { message: answer.id, n: 1, do: 'undo' }), { code: 'ACTION_CLOSED' });
  assert.throws(() => chat.retry(tasks.id), { code: 'NOTHING_TO_RETRY' });
});

test('the AI sees what was entered without it, so it does not enter it again', async () => {
  const { tasks, calls, ask } = desk(() => actions({ type: 'task', text: 'Write the weekly report' }));
  await ask(tasks, 'task write the weekly report');
  const answer = await ask(tasks, 'thanks');
  assert.match(calls[0].prompt, /Owner: task write the weekly report\n\nHub: Added\./);
  assert.match(calls[0].prompt, /- task 1: write the weekly report/);
  assert.deepEqual([answer.actions[0].state, answer.actions[0].why], ['refused', 'It is already in the list.']);
});

test('done crosses off the one task it can mean, asks when it can mean several, and goes to the AI when none', async () => {
  const { tasksOf, tasks, calls, ask, act } = desk(() => ({ text: 'x' }));
  for (const text of ['task write the report', 'task send the report', 'task call Alex']) await ask(tasks, text);
  const several = await ask(tasks, 'done report');
  assert.match(several.text, /^Which one\?[\s\S]*write the report[\s\S]*send the report/);
  assert.equal(several.actions, undefined);
  const one = await ask(tasks, 'done call Alex');
  assert.deepEqual([one.text, one.actions[0].text], ['Done.', 'call Alex']);
  assert.deepEqual(tasksOf(tasks).map(t => Boolean(t.doneAt)), [false, false, true]);
  assert.equal(act(tasks, one, 1, 'undo').state, 'undone');
  assert.equal(tasksOf(tasks)[2].doneAt, null);
  assert.equal(calls.length, 0);
  await ask(tasks, 'done the dishes');
  assert.equal(calls.length, 1);
});

test('a reminder and a tracker entry need no AI either', async () => {
  const { brain, tasks, reminders, trackers, calls, ask, act } = desk(() => ({ text: 'x' }));
  const set = await ask(tasks, 'remind me every weekday at 8:30 to write the log');
  assert.match(set.text, /^I will remind you \w+ \d+ \w+, 08:30, then every weekday\.$/);
  const [r] = reminders.list();
  assert.deepEqual([r.path, r.text, r.repeat, set.actions[0].ref, set.actions[0].at], [tasks.id, 'write the log', 'weekdays', r.id, r.at]);
  act(tasks, set, 1, 'undo');
  assert.deepEqual(reminders.list(), []);
  brain.update(tasks.id, { tracker: 'gym' });
  const logged = await ask(tasks, 'gym squat 80kg 3x5');
  assert.deepEqual([logged.text, logged.actions[0].text], ['Logged.', 'squat, 80 kg, 3x5']);
  brain.update(tasks.id, { tracker: 'weight' }); // the owner may change the tracker before the undo
  act(tasks, logged, 1, 'undo');
  assert.deepEqual(trackers.recent(tasks.id, 'gym'), []);
  assert.equal(calls.length, 0);
});

test('an AI\'s task, done, reminder and log are kept in the chat\'s own path, each with Undo', async () => {
  const at = tomorrowAt('16:00');
  const { brain, tasks, projects, tasksOf, reminders, trackers, ask, act } = desk(() => actions({ type: 'done', task: 1 }, { type: 'task', text: 'book a room' }, { type: 'remind', text: 'the dentist', at, repeat: 'weekly' },
    { type: 'log', values: { exercise: 'squat', kg: 80, sets: 3, reps: 5 } }, { type: 'task', text: 'x', path: projects.id }));
  brain.update(tasks.id, { tracker: 'gym' });
  await ask(tasks, 'task write the report');
  const answer = await ask(tasks, 'The report is finished, and I did squats');
  assert.deepEqual(answer.actions.map(a => [a.type, a.text, a.state]), [['done', 'write the report', 'done'], ['task', 'book a room', 'done'], ['remind', 'the dentist', 'done'], ['log', 'squat, 80 kg, 3x5', 'done'], ['task', 'x', 'refused']]);
  assert.deepEqual([tasksOf(tasks).map(t => [t.text, Boolean(t.doneAt)]), tasksOf(projects)], [[['write the report', true], ['book a room', false]], []]);
  assert.deepEqual(reminders.list().map(r => [r.at, r.repeat]), [[new Date(at).toISOString(), 'weekly']]);
  for (const n of [1, 2, 3, 4]) assert.equal(act(tasks, answer, n, 'undo').state, 'undone');
  assert.deepEqual([tasksOf(tasks).map(t => [t.text, t.doneAt]), reminders.list(), trackers.recent(tasks.id, 'gym')], [[['write the report', null]], [], []]);
});

test('an action that cannot be done says why', async () => {
  const { tasks, tasksOf, reminders, ask } = desk(() => actions({ type: 'remind', text: 'a', at: '2020-01-01T10:00' }, { type: 'remind', text: 'b', at: 'friday' }, { type: 'remind', text: 'c', at: '2099-02-31T10:00' },
    { type: 'done', task: 7 }, { type: 'done', task: 'x' }, { type: 'bug', text: 'd' }, { type: 'log', values: { kg: 70 } }, { type: 'start', text: 'e' }));
  const answer = await ask(tasks, 'hi');
  assert.deepEqual(answer.actions.map(a => a.state), Array(8).fill('refused'));
  const why = answer.actions.map(a => a.why);
  for (const [i, words] of [[0, /still ahead/], [1, /time/], [2, /time/], [3, /no longer in the list/], [4, /number/], [5, /project folder/], [6, /tracker/], [7, /Only the Executive/]]) assert.match(why[i], words);
  assert.deepEqual([tasksOf(tasks), reminders.list()], [[], []]);
});

test('undoing something that is already gone says so', async () => {
  const { chat, lists, reminders, tasks, ask } = desk(() => ({ text: 'x' }));
  const added = await ask(tasks, 'task write the report');
  lists.remove(tasks.id, 1);
  const set = await ask(tasks, 'remind me tomorrow at 9 to call');
  reminders.remove(set.actions[0].ref);
  for (const m of [added, set]) assert.throws(() => chat.act(tasks.id, { message: m.id, n: 1, do: 'undo' }), { code: 'ACTION_CLOSED' });
});

test('a path that looks at another sees its open tasks, reminders and tracker entries', async () => {
  const { brain, tasks, hub, calls, ask } = desk(() => ({ text: 'ok' }));
  brain.update(tasks.id, { tracker: 'weight' });
  for (const text of ['task write the report', 'task old one', 'done old one', 'remind me tomorrow at 9 to call the bank', 'weight 70.2']) await ask(tasks, text);
  brain.update(hub.id, { looks: [tasks.id] });
  await ask(hub, 'What is left?');
  const { prompt } = calls.at(-1);
  for (const part of [/LISTS OF ANOTHER PATH, "Tasks"/, /- task 1: write the report/, /09:00: call the bank/, /70\.2 kg/]) assert.match(prompt, part);
  assert.doesNotMatch(prompt, /old one/);
});

test('a task an AI made from a private path is hidden from an AI that path refuses', async () => {
  const { brain, tasks, projects, hub, calls, ask } = desk(({ prompt }) => (prompt.endsWith('plan it') ? actions({ type: 'task', text: 'Use the SECRET code' }, { type: 'task', text: 'plan it' }) : { text: 'ok' }));
  brain.update(tasks.id, { agents: ['claude'] });
  brain.update(hub.id, { looks: [tasks.id] });
  await ask(hub, 'plan it');
  await ask(projects, 'hi', 'quick');
  assert.equal(calls.at(-1).agent, 'codex');
  assert.doesNotMatch(calls.at(-1).prompt, /SECRET/);
  assert.match(calls.at(-1).prompt, /1 entry is kept from you/);
  assert.match(calls.at(-1).prompt, /- task 2: plan it/, 'the owner\'s own words are the owner\'s');
});

test('a number an AI adds to the owner\'s words is not the owner\'s own', async () => {
  const { brain, tasks, hub, tasksOf, ask } = desk(() => actions({ type: 'task', text: 'open the locker 17' }, { type: 'task', text: 'the locker, open' }));
  brain.update(hub.id, { looks: [tasks.id] });
  await ask(hub, 'I must open the locker');
  assert.deepEqual(tasksOf(hub).map(t => t.sources), [[tasks.id], []]);
});

test('a meal without numbers is estimated by an AI, and corrected by a plain rule', async () => {
  const { settings, brain, tasks, calls, ask } = desk(() => actions({ type: 'log', values: { what: 'rice and egg', kcal: 420 } }));
  const db = makeDiary(settings);
  brain.update(tasks.id, { tracker: 'calories' });
  const answer = await ask(tasks, 'ate rice and egg');
  assert.match(calls[0].prompt, /"type": "log", "values": \{"what":/);
  assert.deepEqual([answer.actions[0].state, answer.actions[0].estimate], ['done', true]);
  assert.deepEqual(db('select kcal, source from food'), [{ kcal: 420, source: 'ai' }]);
  const fixed = await ask(tasks, 'correct 500');
  assert.deepEqual([fixed.text, fixed.actions[0].text, calls.length], ['Corrected.', 'rice and egg, 500 kcal', 1]);
  assert.deepEqual(db('select kcal, source from food'), [{ kcal: 500, source: 'owner' }]);
});

test('a meal that may hold words from a private path stays out of the shared diary', async () => {
  const { settings, brain, tasks, hub, ask } = desk(() => actions({ type: 'log', values: { what: 'the SECRET soup', kcal: 300 } }, { type: 'log', values: { what: 'soup', kcal: 300 } }));
  const db = makeDiary(settings);
  brain.update(hub.id, { looks: [tasks.id], tracker: 'calories' });
  brain.update(tasks.id, { agents: ['claude'] });
  const answer = await ask(hub, 'had soup');
  assert.deepEqual(answer.actions.map(a => [a.state, a.why]), [['refused', 'Tell me in your own words what you ate.'], ['done', undefined]]);
  assert.deepEqual(db('select description from food'), [{ description: 'soup' }]);
});

test('a damaged list or a missing diary stops only itself', async () => {
  const { brain, tasks, calls, ask } = desk(() => ({ text: 'ok' }));
  brain.update(tasks.id, { tracker: 'calories' });
  writeFileSync(brain.file(tasks.id, 'tasks.json'), '{oops');
  const refused = await ask(tasks, 'task write the report');
  assert.equal(refused.actions[0].state, 'refused');
  assert.match(refused.text, /damaged/);
  assert.match((await ask(tasks, 'water 500 ml')).text, /Vision/);
  assert.equal((await ask(tasks, 'hi')).text, 'ok');
  assert.match(calls.at(-1).prompt, /task list of this path cannot be read/);
});

test('an AI\'s guess stays an estimate when an earlier message, or another amount, has the same number', async () => {
  let kcal = 450;
  const { settings, brain, tasks, ask } = desk(() => actions({ type: 'log', values: { what: 'pasta', kcal } }));
  const db = makeDiary(settings);
  brain.update(tasks.id, { tracker: 'calories' });
  await ask(tasks, 'ate rice 450 kcal');
  assert.equal((await ask(tasks, 'ate pasta')).actions[0].estimate, true);
  kcal = 200;
  assert.equal((await ask(tasks, 'ate 200 g pasta')).actions[0].estimate, true);
  kcal = 380;
  assert.equal((await ask(tasks, 'the pasta I ate had 380 in it')).actions[0].estimate, undefined);
  assert.deepEqual(db('select source from food').map(r => r.source), ['owner', 'ai', 'ai', 'owner']);
});

test('the shared diary is only read by an AI that every path with it allows', async () => {
  const { settings, brain, tasks, hub, calls, ask, executive } = desk(({ agent }) => (agent === 'codex' ? actions({ type: 'log', values: { what: 'a bowl of noodles', kcal: 300 } }) : { text: 'ok' }));
  const db = makeDiary(settings);
  for (const p of [tasks, hub]) brain.update(p.id, { tracker: 'calories' });
  brain.update(tasks.id, { agents: ['codex'] });
  await ask(tasks, 'ate SECRET 300 kcal');
  await ask(executive, 'What did I eat?');
  assert.doesNotMatch(calls.at(-1).prompt, /SECRET/);
  brain.update(hub.id, { agents: ['claude'] });
  await ask(hub, 'What did I eat?');
  assert.deepEqual([calls.at(-1).agent, /SECRET/.test(calls.at(-1).prompt)], ['claude', false]);
  brain.update(hub.id, { agents: ['codex', 'agy'] });
  const own = await ask(hub, 'ate noodles');
  assert.equal(own.actions[0].state, 'done', 'an AI may still put the meal in its own words');
  brain.update(tasks.id, { agents: ['codex', 'claude', 'agy'] });
  await ask(executive, 'And now?');
  assert.doesNotMatch(calls.at(-1).prompt, /SECRET/, 'hub refuses Claude');
  brain.update(hub.id, { agents: ['codex', 'claude', 'agy'] });
  await ask(executive, 'And now?');
  assert.match(calls.at(-1).prompt, /SECRET/);
  assert.equal(db('select count(*) as n from food')[0].n, 2);
});

test('a list that cannot be saved costs one action, not the answer', async t => {
  t.mock.method(console, 'warn', () => {});
  const { brain, tasks, lists, ask, act } = desk(() => ({ text: `Two things.${json({ actions: [{ type: 'note', text: 'The mentor is Alex' }, { type: 'task', text: 'write the report' }] })}` }));
  const saves = t.mock.method(lists, 'add', () => { throw Object.assign(new Error('EPERM: operation not permitted, rename \'x\''), { code: 'EPERM' }); });
  const answer = await ask(tasks, 'Keep these');
  assert.deepEqual(answer.actions.map(a => [a.type, a.state, a.why]), [['note', 'done', undefined], ['task', 'refused', 'Hub could not save it. Another program may have the file open.']]);
  assert.equal(act(tasks, answer, 1, 'undo').state, 'undone');
  assert.throws(() => brain.chat(tasks.id) && lists.add(tasks.id, { text: 'x' }), /EPERM/);
  assert.equal(saves.mock.callCount(), 2);
});

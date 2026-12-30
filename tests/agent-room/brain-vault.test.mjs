import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseReply } from '../../scripts/agent-room/brain-prompt.mjs';
import { deskRoute } from '../../scripts/agent-room/brain-routes.mjs';
import { startRoomServer } from '../../scripts/agent-room/server.mjs';
import { actions, desk } from './desk-helpers.mjs';
import { fakeRunTurn, json, tempRoom, testSettings } from './helpers.mjs';

const MOVED = 'Your brain is in the house now. Open Ascend House.';
const hour = 60 * 60_000;
const until = async want => {
  for (let i = 0; i < 300; i++) {
    if (await want()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('it never happened');
};

// Version 1 and the house on one brain folder, with one clock. The marker says which of the two has it.
function two(t, { respond = () => ({ text: 'ok' }), ...options } = {}) {
  const base = tempRoom();
  const clock = { ahead: 0 };
  const marker = join(testSettings(base.buildsRoot).brainRoot, 'in-the-house.json');
  const boot = async (house, more = {}, extra = {}) => {
    const temp = tempRoom();
    const settings = { ...testSettings(temp.buildsRoot), brainRoot: testSettings(base.buildsRoot).brainRoot, visionData: testSettings(base.buildsRoot).visionData, notify: { ntfy: 'https://ntfy.sh/x' }, house, vault: null, ...more };
    const pushes = [];
    const due = [];
    const room = await startRoomServer({ dataDir: temp.dataDir, settings, runTurn: fakeRunTurn(respond), probe: async () => ({ state: 'ready' }), port: 0, tickMs: 20, idleMs: 0,
      now: () => Date.now() + clock.ahead, onDue: list => due.push(...list.map(r => r.text)), fetchImpl: async (_url, init) => { pushes.push(String(init.body)); return { ok: true }; }, ...options, ...extra });
    t.after(() => room.close());
    const call = async (method, path, body) => {
      const res = await fetch(`http://127.0.0.1:${room.port}${path}`, { method, headers: { authorization: `Bearer ${room.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    return { room, call, pushes, due, settings };
  };
  return { boot, clock, marker, move: () => { mkdirSync(join(marker, '..'), { recursive: true }); writeFileSync(marker, JSON.stringify({ since: 'now' })); }, back: () => rmSync(marker) };
}

test('one of the two has the brain: before the step version 1, afterwards the house, and back', async t => {
  const { boot, clock, move, back } = two(t);
  const one = await boot(false), house = await boot(true);
  const refused = async who => {
    for (const [method, path, body] of [['GET', '/desk'], ['GET', '/desk/paths/executive'], ['POST', '/desk/paths', { name: 'Work' }], ['POST', '/desk/goals', { goals: ['x'] }], ['POST', '/desk/paths/executive/chat', { text: 'task x' }]]) {
      const res = await who.call(method, path, body);
      assert.equal(res.status, 409, `${method} ${path}`);
      assert.equal(res.body.error, 'BRAIN_ELSEWHERE');
    }
  };
  await refused(house);
  const { path } = (await one.call('POST', '/desk/paths', { name: 'Work' })).body;
  const remind = (who, text) => who.call('POST', `/desk/paths/${path.id}/chat`, { text: `remind me in 60 minutes to ${text}` });
  await remind(one, 'call');
  clock.ahead += 2 * hour;
  await until(() => one.pushes.length);
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual([one.pushes, house.pushes, one.due, house.due], [['Reminder: call'], [], ['call'], []]);

  move(); // between two ticks, while both run
  await refused(one);
  assert.equal((await one.call('GET', '/desk')).body.message, MOVED);
  assert.deepEqual((await house.call('GET', '/desk')).body.paths.map(p => p.name), ['Work']);
  assert.deepEqual((await house.call('GET', `/desk/paths/${path.id}`)).body.reminders.map(r => r.text), ['call']);
  await remind(house, 'write');
  clock.ahead += 2 * hour;
  await until(() => house.pushes.length);
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual([one.pushes.length, house.pushes, house.due], [1, ['Reminder: write'], ['write']]);
  // Vision still asks version 1 what is due.
  assert.deepEqual((await one.call('GET', '/desk/due')).body.due.map(r => r.text).sort(), ['call', 'write']);

  back();
  await refused(house);
  await remind(one, 'read');
  clock.ahead += 2 * hour;
  await until(() => one.pushes.length > 1);
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual([one.pushes[1], house.pushes.length], ['Reminder: read', 1]);
});

test('everything of the brain is the same before and after the step', async t => {
  const { boot, move } = two(t, { respond: ({ prompt }) => ({ text: /THE LIST/.test(prompt) ? 'Begin with the lamp.' : `Paper is made of wood.\n${json({ general: true })}` }) });
  const one = await boot(false), house = await boot(true);
  mkdirSync(one.settings.visionData, { recursive: true });
  writeFileSync(join(one.settings.visionData, 'promises.json'), JSON.stringify([{ id: 'a', what: 'stand up', next: new Date(Date.now() + hour).toISOString(), status: 'open' }]));
  const { path } = (await one.call('POST', '/desk/paths', { name: 'Work' })).body;
  const say = async (who, id, text) => {
    await who.call('POST', `/desk/paths/${id}/chat`, { text });
    await until(async () => !(await who.call('GET', `/desk/paths/${id}`)).body.thinking);
    return (await who.call('GET', `/desk/paths/${id}`)).body.messages.at(-1);
  };
  await one.call('POST', `/desk/paths/${path.id}`, { tracker: 'weight' });
  for (const text of ['task Look at the lamp', 'remind me tomorrow at 9 to call', 'weight 70']) await say(one, path.id, text);
  await say(one, 'executive', 'What is paper made of?');
  await one.call('POST', '/desk/goals', { goals: ['Finish the page'] });
  await one.call('POST', '/desk/briefs', { morning: '08:00', evening: null });
  const all = async who => {
    const [{ body: desk }, { body: executive }, { body: work }] = await Promise.all(['/desk', '/desk/paths/executive', `/desk/paths/${path.id}`].map(p => who.call('GET', p)));
    return { today: { ...desk.today, room: null, quota: null }, paths: desk.paths, executive, work };
  };
  const before = await all(one);
  assert.deepEqual([before.today.tasks.length, before.today.next.length, before.today.goals.length, before.today.vision.length, before.executive.messages.length, before.work.tracker.today.length], [1, 1, 1, 1, 2, 1]);
  move();
  assert.deepEqual(await all(house), before);
  const saved = await say(house, path.id, 'What is paper made of?');
  assert.equal(saved.saved?.question, 'What is paper made of?', 'an answer from before is still offered');
});

test('version 1 plans nothing any more, and stays up for Vision while something is open', async t => {
  const { boot, move } = two(t);
  const one = await boot(false, {}, { idleMs: 60 });
  await one.call('POST', '/desk/paths/executive/chat', { text: 'remind me tomorrow at 9 to call' });
  assert.ok(one.room.nextDue() > Date.now());
  move();
  assert.equal(one.room.nextDue(), null);
  await new Promise(r => setTimeout(r, 400));
  assert.equal((await one.call('GET', '/desk/due')).status, 200);
});

test('the next time something is due: a reminder, one still open, and a brief', async t => {
  const { boot, clock, move } = two(t);
  move();
  const house = await boot(true);
  const now = () => Date.now() + clock.ahead;
  assert.equal(house.room.nextDue(), null);
  const { path } = (await house.call('POST', '/desk/paths', { name: 'Work' })).body;
  const at = new Date(now() + 2 * hour).toISOString();
  await house.call('POST', `/desk/paths/${path.id}/do`, { type: 'remind', text: 'call', at: local(at) });
  const [set] = (await house.call('GET', `/desk/paths/${path.id}`)).body.reminders;
  assert.equal(house.room.nextDue(), Date.parse(set.at));
  clock.ahead += 3 * hour;
  await until(() => house.due.length);
  assert.equal(house.room.nextDue(), null, 'told, and it does not repeat');
  const [due] = (await house.call('GET', `/desk/paths/${path.id}`)).body.reminders;
  await house.call('POST', `/desk/paths/${path.id}/items`, { list: 'reminders', ref: due.id, do: 'change', repeat: 'daily' });
  assert.equal(house.room.nextDue(), Date.parse(due.at) + 24 * hour, 'it comes again tomorrow, also when nobody answers');
  await house.call('POST', `/desk/paths/${path.id}`, { archived: true });
  assert.equal(house.room.nextDue(), null, 'a path that rests plans nothing');
  const soon = new Date(now() + hour);
  const time = `${String(soon.getHours()).padStart(2, '0')}:${String(soon.getMinutes()).padStart(2, '0')}`;
  await house.call('POST', '/desk/briefs', { morning: time, evening: null });
  const next = house.room.nextDue();
  assert.equal(new Date(next).toTimeString().slice(0, 5), time);
  assert.ok(next > now() - 60_000 && next <= now() + hour);
});

// "2026-12-25T16:00", as an AI gives it.
const local = iso => { const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16); };

test('a chat of the house can do and undo what a path’s chat can, by the same rules', async t => {
  const { boot, move } = two(t);
  move();
  const house = await boot(true);
  const { path } = (await house.call('POST', '/desk/paths', { name: 'Work' })).body;
  const read = async () => (await house.call('GET', `/desk/paths/${path.id}`)).body;
  const order = body => house.call('POST', `/desk/paths/${path.id}/do`, body);
  const task = (await order({ type: 'task', text: 'Order the lamp' })).body.action;
  assert.deepEqual([task.state, (await read()).tasks.map(x => x.text)], ['done', ['Order the lamp']]);
  assert.equal((await order({ type: 'task', text: 'order the lamp' })).body.action.why, 'It is already in the list.');
  assert.equal((await order({ type: 'done', ref: task.ref })).body.action.text, 'Order the lamp');
  assert.ok((await read()).tasks[0].doneAt);
  assert.deepEqual((await house.call('POST', `/desk/paths/${path.id}/undo`, { action: task })).body.action.state, 'undone');
  assert.deepEqual((await read()).tasks, []);
  assert.equal((await house.call('POST', `/desk/paths/${path.id}/undo`, { action: task })).status, 409);
  for (const [wrong, why] of [[{ type: 'remind', text: 'call', at: '2020-01-01T10:00' }, /still ahead/], [{ type: 'remind', text: 'call', at: 'soon' }, /no time/], [{ type: 'log', values: { kg: 70 } }, /no tracker/],
    [{ type: 'bug', text: 'x' }, /project folder/], [{ type: 'task', text: '' }, /empty/], [{ type: 'handoff', text: 'x', path: path.id }, /Executive/]]) {
    const { status, body } = await order(wrong);
    assert.equal(status, 200);
    assert.equal(body.action.state, 'refused', JSON.stringify(wrong));
    assert.match(body.action.why, why);
  }
  assert.equal((await order({ type: 'note', text: 'x' })).body.action.state, 'refused', 'notes go through the house');
  assert.equal((await house.call('POST', '/desk/paths/work-000000/do', { type: 'task', text: 'x' })).status, 404);
});

test('words that came from another path stay as private there', async t => {
  const { boot, move } = two(t);
  move();
  const house = await boot(true);
  const make = async body => (await house.call('POST', '/desk/paths', body)).body.path;
  const work = await make({ name: 'Work' }), shop = await make({ name: 'Shop' });
  await house.call('POST', `/desk/paths/${work.id}/do`, { type: 'task', text: 'Ask for the red lamp', from: [shop.id], said: 'What is new?' });
  await house.call('POST', `/desk/paths/${work.id}/do`, { type: 'task', text: 'Buy paper', from: [shop.id], said: 'I have to buy paper' });
  const { tasks } = (await house.call('GET', `/desk/paths/${work.id}`)).body;
  assert.deepEqual(tasks.map(x => x.sources ?? []), [[shop.id], []]);
});

const inVault = (respond, more = {}) => {
  const vault = join(mkdtempSync(join(tmpdir(), 'ascend-vault-')), 'Brain');
  mkdirSync(vault);
  const it = desk(respond, { settings: { house: true, vault, ...more } });
  writeFileSync(join(it.settings.brainRoot, 'in-the-house.json'), '{}');
  return { vault, ...it };
};

test('with a vault the notes of a path are a file in its folder, and old notes come along once', () => {
  const { vault, brain, work } = inVault();
  brain.addNote(work.id, 'The lamp is red');
  const old = brain.file(work.id, 'notes.md');
  brain.update(work.id, { folder: 'Work' });
  const file = join(vault, 'Work', 'wiki', 'Notes.md');
  assert.equal(readFileSync(file, 'utf8'), '- The lamp is red\n');
  assert.equal(readFileSync(old, 'utf8'), '- The lamp is red\n', 'the old file stays');
  brain.addNote(work.id, 'It costs 48 euros');
  assert.equal(brain.notes(work.id).text, '- The lamp is red\n- It costs 48 euros\n');
  assert.equal(readFileSync(old, 'utf8'), '- The lamp is red\n');
  brain.update(work.id, { folder: 'Work' });
  assert.equal(brain.notes(work.id).text.match(/red/g).length, 1, 'not a second time');
  assert.equal(brain.get(work.id).folder, 'Work');
});

test('a folder that already has notes keeps them, and the old ones go below', () => {
  const { vault, brain, work, tasks } = inVault();
  mkdirSync(join(vault, 'Work', 'wiki'), { recursive: true });
  writeFileSync(join(vault, 'Work', 'wiki', 'Notes.md'), '# Mine\r\n\r\n- One');
  brain.addNote(work.id, 'Two');
  brain.update(work.id, { folder: 'Work' });
  assert.equal(readFileSync(join(vault, 'Work', 'wiki', 'Notes.md'), 'utf8'), '# Mine\r\n\r\n- One\n- Two\n');
  assert.equal(brain.addNote(work.id, 'One'), false, 'it is there, whatever its line ends with');
  assert.equal(brain.dropNote(work.id, 'One'), true);
  assert.equal(readFileSync(join(vault, 'Work', 'wiki', 'Notes.md'), 'utf8'), '# Mine\r\n\r\n- Two\n');
  brain.update(tasks.id, { folder: 'Work/Tasks' });
  brain.addNote(tasks.id, 'x');
  assert.ok(existsSync(join(vault, 'Work', 'Tasks', 'wiki', 'Notes.md')));
});

test('a folder never leads out of the vault, and without a vault there is none', () => {
  const { brain, work } = inVault();
  for (const folder of ['..', '../x', 'Work/../../x', 'C:/x', '/x', '\\x', 'Work\\Tasks', '', ' ', '.', '.obsidian', '.trash/x', 'Work/', 7]) assert.throws(() => brain.update(work.id, { folder }), { code: 'PATH_FOLDER_INVALID' }, String(folder));
  assert.equal(brain.get(work.id).folder, null);
  const plain = desk();
  assert.throws(() => plain.brain.update(plain.work.id, { folder: 'Work' }), { code: 'PATH_FOLDER_INVALID' });
});

test('when the vault is not there nothing is written at its old place, and the rest goes on', async () => {
  const { vault, brain, chat, work, lists } = inVault();
  brain.update(work.id, { folder: 'Work' });
  brain.addNote(work.id, 'One');
  renameSync(vault, `${vault} 2`);
  assert.deepEqual([brain.notes(work.id).text, brain.notes(work.id).gone], ['', true]);
  assert.throws(() => brain.addNote(work.id, 'Two'), { code: 'VAULT_GONE' });
  assert.equal(existsSync(vault), false);
  chat.ask(work.id, { text: 'task Order the lamp' });
  assert.deepEqual(lists.list(work.id).map(x => x.text), ['Order the lamp']);
  renameSync(`${vault} 2`, vault);
  assert.equal(brain.notes(work.id).text, '- One\n');
});

test('the house’s writer can take over, and gets the text it replaces', () => {
  const written = [];
  const { vault, brain, work } = inVault(undefined, { writeNote: (file, text, before) => { written.push([file, text, before]); } });
  brain.update(work.id, { folder: 'Work' });
  brain.addNote(work.id, 'One');
  assert.deepEqual(written, [[join(vault, 'Work', 'wiki', 'Notes.md'), '- One\n', null]]);
});

test('the Executive writes in no path by itself, but your own sentence is kept at once', async () => {
  const { brain, executive, work, ask, act } = inVault(({ prompt }) => (/THE OWNER'S MESSAGE:\nNote for Work/.test(prompt) ? actions({ type: 'note', text: 'The lamp is red', path: 'Work' }) : actions({ type: 'note', text: 'The lamp needs a bulb', path: 'Work' })));
  brain.update(work.id, { folder: 'Work' });
  const own = await ask(executive, 'Note for Work: the lamp is red');
  assert.deepEqual([own.actions[0].state, brain.notes(work.id).text], ['done', '- The lamp is red\n']);
  const its = await ask(executive, 'What else?');
  assert.deepEqual([its.actions[0].state, brain.notes(work.id).text], ['waiting', '- The lamp is red\n']);
  assert.equal(act(executive, its, 1, 'accept').state, 'done');
  assert.equal(brain.notes(work.id).text, '- The lamp is red\n- The lamp needs a bulb\n');
});

test('an AI’s own note in a path’s chat waits too, and a handoff always waits for the house', async () => {
  const { brain, chat, executive, work, tasks, ask, act } = inVault(({ prompt }) => (/the Executive/.test(prompt) ? actions({ type: 'handoff', text: 'hello there', path: 'Tasks' }) : actions({ type: 'note', text: 'The lamp needs a bulb' })));
  const said = await ask(work, 'What is new?');
  assert.deepEqual([said.actions[0].state, brain.notes(work.id).text], ['waiting', '']);
  const passed = await ask(executive, 'Say hello there to Tasks');
  assert.equal(passed.actions[0].state, 'waiting');
  assert.equal(act(executive, passed, 1, 'accept').state, 'accepted');
  assert.deepEqual([chat.thinking(tasks.id), brain.chat(tasks.id)], [null, []], 'the house opens that chat itself');
});

test('without the house a note and a handoff work as before', async () => {
  const { brain, executive, work, tasks, ask } = desk(({ prompt }) => (/the Executive/.test(prompt) ? actions({ type: 'note', text: 'x y z', path: 'Work' }, { type: 'handoff', text: 'hello', path: 'Tasks' }) : actions({ type: 'note', text: 'The lamp needs a bulb' })));
  const said = await ask(executive, 'hello');
  assert.deepEqual(said.actions.map(a => a.state), ['refused', 'done']);
  assert.equal(brain.chat(tasks.id)[0].text, 'hello');
  await ask(work, 'What is new?');
  assert.equal(brain.notes(work.id).text, '- The lamp needs a bulb\n');
});

test('an AI gets the path’s list of notes, and private lines stay private in the vault', async () => {
  const { vault, brain, calls, executive, work, projects, ask } = inVault(({ agent, prompt }) => (/THE OWNER'S MESSAGE:\nRead both/.test(prompt) ? actions({ type: 'note', text: 'The lamp needs a bulb' }) : { text: `${agent} ok` }));
  for (const [path, folder] of [[work, 'Work'], [projects, 'Projects']]) brain.update(path.id, { folder });
  mkdirSync(join(vault, 'Work', 'wiki'), { recursive: true });
  writeFileSync(join(vault, 'Work', 'wiki', 'Index.md'), '# Notes\n\n- [[Lamps]]: which one fits\n');
  assert.equal(brain.index(work.id), '# Notes\n\n- [[Lamps]]: which one fits\n');
  await ask(executive, 'hello');
  assert.match(calls.at(-1).prompt, /\[\[Lamps\]\]: which one fits/);
  brain.update(work.id, { looks: [projects.id] });
  const said = await ask(work, 'Read both');
  brain.mark(work.id, said.id, 1, { state: 'done' });
  brain.addNote(work.id, 'The lamp needs a bulb');
  brain.update(work.id, { looks: [] });
  brain.update(projects.id, { agents: ['claude'] });
  brain.update(work.id, { agents: ['codex'] });
  await ask(work, 'What now?', 'normal');
  assert.equal(calls.at(-1).agent, 'codex');
  assert.doesNotMatch(calls.at(-1).prompt, /NOTES OF THIS PATH[^]*needs a bulb[^]*EARLIER/);
  assert.match(calls.at(-1).prompt, /kept from you/);
});

test('a question of a team is answered from the notes in the vault, by Claude without a tool', async () => {
  const { vault, brain, chat, calls, work } = inVault(() => ({ text: json({ known: true, answer: 'Red.' }) }));
  const repo = mkdtempSync(join(tmpdir(), 'ascend-repo-'));
  brain.settings.debateFolders = [repo];
  brain.update(work.id, { folder: 'Work', repo });
  mkdirSync(join(vault, 'Work', 'wiki'), { recursive: true });
  writeFileSync(join(vault, 'Work', 'wiki', 'Notes.md'), 'The lamp is red.\n');
  assert.equal(await chat.answerForTeam({ question: 'Which colour?', repo, agents: ['codex'] }), 'Red.');
  assert.match(calls[0].prompt, /The lamp is red\./);
  rmSync(join(brain.settings.brainRoot, 'in-the-house.json'));
  assert.equal(await chat.answerForTeam({ question: 'Which colour?', repo, agents: ['codex'] }), null, 'only the one that has the brain answers');
  assert.ok(calls[0].args.includes('--tools') ? calls[0].args[calls[0].args.indexOf('--tools') + 1] === '' : true);
});

test('going back to version 1 takes the notes along as they are now, and coming again brings only what is new', () => {
  const { vault, brain, work } = inVault();
  brain.addNote(work.id, 'One');
  brain.update(work.id, { folder: 'Work' });
  const file = join(vault, 'Work', 'wiki', 'Notes.md');
  writeFileSync(file, '# Mine\n- Two\n'); // the owner took "One" away
  brain.enter();
  assert.equal(readFileSync(file, 'utf8'), '# Mine\n- Two\n', 'what you removed does not come back');
  brain.leave();
  const old = brain.file(work.id, 'notes.md');
  assert.equal(readFileSync(old, 'utf8'), '# Mine\n- Two\n');
  brain.enter();
  assert.equal(readFileSync(file, 'utf8'), '# Mine\n- Two\n');
  writeFileSync(old, '# Mine\n- Two\n- Three\n'); // added in version 1
  brain.enter();
  assert.equal(readFileSync(file, 'utf8'), '# Mine\n- Two\n- Three\n');
  renameSync(vault, `${vault} 2`);
  assert.throws(() => brain.leave(), { code: 'VAULT_GONE' });
});

test('only the house can take the brain or give it back', async t => {
  const { boot, move, marker } = two(t);
  const one = await boot(false);
  await one.call('POST', '/desk/paths', { name: 'Work' });
  for (const step of ['enter', 'leave']) assert.equal((await one.call('POST', `/desk/${step}`, {})).status, 404);
  move();
  const house = await boot(true);
  for (const step of ['enter', 'leave']) assert.equal((await house.call('POST', `/desk/${step}`, {})).status, 200);
  assert.ok(existsSync(marker), 'the marker is the house’s to set and to take away');
});

test('in the house the Executive can offer an assistant, which waits for a click; the Desk alone does not know it', () => {
  const reply = `Gladly.\n\`\`\`json\n${JSON.stringify({ actions: [{ type: 'assistant', text: 'you will be the one who looks after my lamps' }, { type: 'assistant', text: ' ' }] })}\n\`\`\``;
  const [offer, empty] = parseReply(reply, { targets: [], house: true }).actions;
  assert.deepEqual(offer, { n: 1, type: 'assistant', text: 'you will be the one who looks after my lamps', state: 'waiting' });
  assert.equal(empty.state, 'refused');
  assert.equal(parseReply(reply, { targets: [] }).actions[0].state, 'refused');
});

test('a yes to an assistant is noted once, and nothing else is made by the engine', async () => {
  const { brain, executive, ask, act } = inVault(() => actions({ type: 'assistant', text: 'look after my lamps' }));
  const before = brain.list().length, m = await ask(executive, 'you will look after my lamps');
  assert.equal(act(executive, m, 1, 'accept').state, 'accepted');
  assert.throws(() => act(executive, m, 1, 'accept'));
  assert.equal(brain.list().length, before);
});

test('in the house the Executive writes with an assistant: the house does it, says how it went, and it can be taken back', async () => {
  const offer = { type: 'entry', path: 'Work', list: 'care', values: { plant: 'Fern', water: 200 }, guessed: ['water'], text: 'I watered the fern' };
  const { chat, calls, executive, ask, act } = inVault(() => actions(offer, { ...offer, path: undefined }, { ...offer, values: 'x' }));
  chat.ask('executive', { text: 'I watered the fern', along: 'THE OWNER\'S ASSISTANTS:\n- work: Care' });
  await chat.settled('executive');
  assert.match(calls.at(-1).prompt, /THE OWNER'S ASSISTANTS:\n- work: Care[\s\S]*THE OWNER'S MESSAGE/);
  const m = chat.brain.chat('executive').at(-1), [one, two, three] = m.actions;
  assert.deepEqual([one.state, one.type, one.values, one.guessed], ['waiting', 'entry', offer.values, ['water']]);
  assert.deepEqual([two.state, three.state], ['refused', 'refused']);
  const kept = chat.act('executive', { message: m.id, n: 1, do: 'kept', state: 'done', text: 'Fern, ~200 ml', ref: ['k3fa9c'] }).actions[0];
  assert.deepEqual([kept.state, kept.text, kept.ref], ['done', 'Fern, ~200 ml', ['k3fa9c']]);
  assert.throws(() => chat.act('executive', { message: m.id, n: 1, do: 'kept', state: 'done', text: 'x', ref: [] }));
  assert.equal(act(executive, m, 1, 'undo').state, 'undone');
  await ask(executive, 'And now?');
  assert.doesNotMatch(calls.at(-1).prompt, /ASSISTANTS/, 'only what came with this message');
});

test('the owner chooses who the Executive is; that one gets nothing from a path closed to it, also not from an older answer', async () => {
  const { chat, brain, calls } = inVault(({ prompt }) => ({ text: prompt.includes('for the rent') ? 'The rent is 40 blue marbles.' : 'Fine.' }));
  const shut = brain.create({ name: 'Home' }), open = brain.create({ name: 'Garden' });
  brain.update(shut.id, { agents: ['claude'] });
  brain.writeNotes(shut.id, '- 40 blue marbles for the rent\n', brain.notes(shut.id).version);
  brain.writeNotes(open.id, '- The gate squeaks\n', brain.notes(open.id).version);
  const say = async (text, more = {}) => { chat.ask('executive', { text, ...more }); await chat.settled('executive'); return calls.at(-1); };
  assert.equal(brain.get('executive').agents[0], 'claude');
  assert.match((await say('Rent?')).prompt, /blue marbles/);
  for (const ai of ['codex', 'agy']) {
    brain.update('executive', { ai });
    const { agent, prompt } = await say('And the gate?', { along: 'FROM THE HOUSE', alongFor: ai });
    assert.equal(agent, ai);
    assert.match(prompt, new RegExp(`You are ${ai === 'codex' ? 'Codex' : 'Gemini'}, the Executive`));
    assert.match(prompt, /gate squeaks[\s\S]*FROM THE HOUSE|FROM THE HOUSE[\s\S]*gate squeaks/);
    assert.doesNotMatch(prompt, /blue marbles/);
    assert.deepEqual((({ from, lead }) => [from, lead])(brain.chat('executive').at(-1)), [ai, true]);
  }
  assert.doesNotMatch((await say('Again', { along: 'FROM THE HOUSE', alongFor: 'claude' })).prompt, /FROM THE HOUSE/, 'put together for another AI');
  assert.throws(() => brain.update('executive', { ai: 'nobody' }));
  assert.throws(() => brain.update('executive', { name: 'Boss' }), { code: 'PATH_FIXED' });
  assert.equal(new brain.constructor(brain.settings).get('executive').agents[0], 'agy', 'it stays after a restart');
});

test('trying again gives the chosen Executive what the house knows, too', async () => {
  let refuse = true;
  const { chat, brain, calls } = inVault(() => (refuse ? { ok: false } : { text: 'Fine.' }));
  brain.update('executive', { ai: 'codex' });
  chat.ask('executive', { text: 'Hello' });
  await chat.settled('executive');
  refuse = false;
  deskRoute({ brain, desk: chat, settings: brain.settings }, 'POST', '/desk/paths/executive/retry', { along: 'FROM THE HOUSE', alongFor: 'codex' });
  await chat.settled('executive');
  assert.match(calls.at(-1).prompt, /FROM THE HOUSE/);
});

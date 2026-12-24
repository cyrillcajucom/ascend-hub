import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Brain } from '../../scripts/agent-room/brain.mjs';

function tempBrain() {
  const base = mkdtempSync(join(tmpdir(), 'ascend-brain-'));
  const root = join(base, 'brain');
  return { base, root, brain: new Brain({ brainRoot: root, buildsRoot: join(base, 'builds'), debateFolders: [] }) };
}

function fourPaths() {
  const temp = tempBrain();
  const work = temp.brain.create({ name: 'Work' });
  const tasks = temp.brain.create({ name: 'Tasks', parent: work.id });
  const projects = temp.brain.create({ name: 'Projects' });
  const hub = temp.brain.create({ name: 'Hub', parent: projects.id });
  return { ...temp, work, tasks, projects, hub, names: id => temp.brain.sources(id).map(p => p.name) };
}

const commits = root => execFileSync('git', ['log', '--format=%s'], { cwd: root, encoding: 'utf8' }).trim().split('\n');

test('nothing is created until the first path is', () => {
  const { brain, root } = tempBrain();
  assert.deepEqual(brain.list(), []);
  assert.equal(existsSync(root), false);
  const work = brain.create({ name: '  Work ' });
  assert.match(work.id, /^work-[0-9a-f]{6}$/);
  assert.deepEqual({ ...work, id: '', createdAt: '' }, { id: '', name: 'Work', kind: 'path', parent: null, looks: [], agents: ['codex', 'claude', 'agy'], repo: null, tracker: null, archived: false, createdAt: '' });
  assert.deepEqual(new Brain(brain.settings).list(), [work], 'another process reads the same thing');
});

test('a name must be one short line, in any language', () => {
  const { brain } = tempBrain();
  for (const name of ['', '   ', 'x'.repeat(41), 'two\nlines', 7, undefined]) assert.throws(() => brain.create({ name }), { code: 'PATH_NAME_INVALID' }, String(name));
  assert.match(brain.create({ name: '学习' }).id, /^path-[0-9a-f]{6}$/);
  assert.match(brain.create({ name: 'My "Big" / Plan!' }).id, /^my-big-plan-[0-9a-f]{6}$/);
});

test('paths are listed in the order they were made', () => {
  const { brain } = tempBrain();
  const made = Array.from({ length: 12 }, (_, i) => brain.create({ name: `Path ${i}` }).name);
  assert.deepEqual(brain.list().map(p => p.name), made);
});

test('main paths read their sub paths, sub paths read only what they look at, one step deep', () => {
  const { brain, work, tasks, projects, hub, names } = fourPaths();
  assert.deepEqual(names(work.id), ['Tasks']);
  assert.deepEqual(names(tasks.id), []);
  brain.update(hub.id, { looks: [tasks.id] });
  assert.deepEqual(names(hub.id), ['Tasks']);
  assert.deepEqual(names(projects.id), ['Hub'], "Hub's own looks do not come along");
  brain.update(work.id, { looks: [tasks.id, hub.id] });
  assert.deepEqual(names(work.id), ['Tasks', 'Hub'], 'no path is read twice');
});

test('only AIs allowed by every path involved may answer', () => {
  const { brain, tasks, hub } = fourPaths();
  brain.update(tasks.id, { agents: ['claude'] });
  assert.deepEqual(brain.readers(hub.id), ['codex', 'claude', 'agy']);
  brain.update(hub.id, { looks: [tasks.id] });
  assert.deepEqual(brain.readers(hub.id), ['claude']);
  brain.update(hub.id, { agents: ['codex'] });
  assert.deepEqual(brain.readers(hub.id), []);
  assert.throws(() => brain.update(hub.id, { agents: ['gpt'] }), { code: 'PATH_AGENTS_INVALID' });
});

test('there are two levels, and a mix joins two or more paths', () => {
  const { brain, work, tasks, hub, names } = fourPaths();
  assert.throws(() => brain.create({ name: 'Deep', parent: tasks.id }), { code: 'PATH_PARENT_INVALID' });
  assert.throws(() => brain.create({ name: 'Lost', parent: 'nope-aaaaaa' }), { code: 'PATH_PARENT_INVALID' });
  assert.throws(() => brain.create({ name: 'One', kind: 'mix', looks: [tasks.id] }), { code: 'PATH_LOOKS_INVALID' });
  assert.throws(() => brain.create({ name: 'Mix', kind: 'mix', looks: [tasks.id, hub.id], parent: work.id }), { code: 'PATH_PARENT_INVALID' });
  const mix = brain.create({ name: 'Mix', kind: 'mix', looks: [tasks.id, hub.id] });
  assert.deepEqual(names(mix.id), ['Tasks', 'Hub']);
  assert.throws(() => brain.create({ name: 'Under a mix', parent: mix.id }), { code: 'PATH_PARENT_INVALID' });
});

test('a path cannot look at itself, a mix, a missing path or more than eight', () => {
  const { brain, tasks, hub, work } = fourPaths();
  const mix = brain.create({ name: 'Mix', kind: 'mix', looks: [tasks.id, hub.id] });
  const many = Array.from({ length: 9 }, (_, i) => brain.create({ name: `P${i}` }).id);
  for (const looks of [[work.id], [mix.id], ['gone-aaaaaa'], many, 'x', [7]]) assert.throws(() => brain.update(work.id, { looks }), { code: 'PATH_LOOKS_INVALID' }, String(looks));
  assert.equal(brain.update(work.id, { looks: many.slice(0, 8) }).looks.length, 8);
});

test('an id never becomes a file path before it is checked', () => {
  const { brain, root } = fourPaths();
  writeFileSync(join(root, 'path.json'), '{}');
  for (const id of ['../x', '..\\x', '..', '', 'work', 'gone-aaaaaa', null, undefined]) {
    for (const call of ['get', 'notes', 'chat', 'remove', 'sources']) assert.throws(() => brain[call](id), { code: 'PATH_UNKNOWN' }, `${call} ${id}`);
  }
});

test('one damaged path file does not take the others with it', t => {
  const { brain, root, tasks } = fourPaths();
  const warn = t.mock.method(console, 'warn', () => {});
  writeFileSync(join(root, 'paths', tasks.id, 'path.json'), '{"name":');
  assert.deepEqual(brain.list().map(p => p.name), ['Work', 'Projects', 'Hub']);
  assert.match(warn.mock.calls[0].arguments[0], /tasks-/);
});

test('archiving a main path hides its sub paths too, and restoring brings them back', () => {
  const { brain, work, tasks, hub, names } = fourPaths();
  brain.update(hub.id, { looks: [tasks.id] });
  brain.update(work.id, { archived: true });
  assert.equal(brain.get(tasks.id).archived, true);
  assert.deepEqual(names(hub.id), []);
  assert.throws(() => brain.create({ name: 'New', parent: work.id }), { code: 'PATH_PARENT_INVALID' });
  brain.update(hub.id, { looks: brain.get(hub.id).looks });
  brain.update(work.id, { archived: false });
  assert.deepEqual(names(hub.id), ['Tasks'], 'saving the same looks meanwhile did not lose it');
});

test('only an archived path without sub paths can be deleted, and nobody looks at it afterwards', () => {
  const { brain, root, work, tasks, hub } = fourPaths();
  brain.update(hub.id, { looks: [tasks.id] });
  brain.addNote(tasks.id, 'Never saved to history yet');
  assert.throws(() => brain.remove(tasks.id), { code: 'PATH_NOT_ARCHIVED' });
  brain.update(work.id, { archived: true });
  assert.throws(() => brain.remove(work.id), { code: 'PATH_HAS_CHILDREN' });
  brain.remove(tasks.id);
  assert.equal(existsSync(join(root, 'paths', tasks.id)), false);
  assert.deepEqual(brain.get(hub.id).looks, []);
  assert.match(execFileSync('git', ['log', '-p'], { cwd: root, encoding: 'utf8' }), /Never saved to history yet/, 'its last version stays in the history');
  brain.remove(work.id);
  assert.deepEqual(brain.list().map(p => p.name), ['Projects', 'Hub']);
});

test('a new sub path starts with the AIs its main path allows', () => {
  const { brain, work } = fourPaths();
  brain.update(work.id, { agents: ['claude'] });
  assert.deepEqual(brain.create({ name: 'Ideas', parent: work.id }).agents, ['claude']);
});

test('a path is not deleted when its last version cannot be kept in the history', () => {
  const { brain, root, tasks, hub } = fourPaths();
  brain.save('start');
  brain.update(hub.id, { looks: [tasks.id] });
  brain.addNote(tasks.id, 'Not in the history yet');
  brain.update(tasks.id, { archived: true });
  const lock = join(root, '.git', 'index.lock'); // what a commit cut off by a crash leaves behind
  writeFileSync(lock, '');
  assert.throws(() => brain.remove(tasks.id), { code: 'HISTORY_NOT_SAVED', message: /nothing was deleted.*index\.lock/i });
  assert.match(brain.notes(tasks.id).text, /Not in the history yet/);
  assert.deepEqual(brain.get(hub.id).looks, [tasks.id]);
  rmSync(lock);
  brain.remove(tasks.id);
  assert.deepEqual(brain.list().map(p => p.name), ['Work', 'Projects', 'Hub']);
});

test('a path works on an allowed folder only', () => {
  const { base, brain, hub } = fourPaths();
  const repo = join(base, 'repo');
  mkdirSync(repo);
  brain.settings.debateFolders.push(repo);
  assert.equal(brain.update(hub.id, { repo }).repo, repo);
  assert.throws(() => brain.update(hub.id, { repo: base }), { code: 'FOLDER_NOT_ALLOWED' });
  assert.equal(brain.update(hub.id, { repo: null }).repo, null);
});

test('a refused change changes nothing', () => {
  const { brain, hub } = fourPaths();
  assert.throws(() => brain.update(hub.id, { name: 'New name', agents: ['gpt'] }), { code: 'PATH_AGENTS_INVALID' });
  assert.equal(brain.get(hub.id).name, 'Hub');
  assert.throws(() => brain.update(hub.id, { archived: 'yes' }), { code: 'PATH_ARCHIVED_INVALID' });
  assert.equal(brain.update(hub.id, { name: 'Hub app', kind: 'mix', parent: null, id: 'x' }).name, 'Hub app');
  assert.deepEqual([brain.get(hub.id).kind, brain.get(hub.id).parent], [hub.kind, hub.parent], 'other fields are not up for change');
});

test('a half-written chat line costs only itself', () => {
  const { brain, tasks, root } = fourPaths();
  brain.append(tasks.id, { from: 'you', text: 'one' });
  appendFileSync(join(root, 'paths', tasks.id, 'chat.jsonl'), '\n{"id":"m-broken","te');
  const two = brain.append(tasks.id, { from: 'you', text: 'two' });
  assert.deepEqual(brain.chat(tasks.id).map(m => m.text), ['one', 'two']);
  assert.deepEqual(brain.chat(tasks.id)[1], two);
  assert.ok(two.id && Date.parse(two.at));
});

test('an action keeps its new state after a restart', () => {
  const { brain, tasks } = fourPaths();
  const actions = [{ n: 1, type: 'note', text: 'a', state: 'done' }, { n: 2, type: 'new-path', text: 'B', state: 'waiting' }];
  const message = brain.append(tasks.id, { from: 'codex', text: 'hi', actions });
  assert.equal(brain.mark(tasks.id, message.id, 2, { state: 'accepted', made: 'b-aaaaaa' }).actions[1].state, 'accepted');
  assert.deepEqual(new Brain(brain.settings).chat(tasks.id)[0].actions, [actions[0], { n: 2, type: 'new-path', text: 'B', state: 'accepted', made: 'b-aaaaaa' }]);
  assert.throws(() => brain.mark(tasks.id, message.id, 3, { state: 'undone' }), { code: 'ACTION_UNKNOWN' });
  assert.throws(() => brain.mark(tasks.id, 'm-none', 1, { state: 'undone' }), { code: 'ACTION_UNKNOWN' });
});

test('notes edited by two hands are never overwritten silently', () => {
  const { brain, tasks } = fourPaths();
  const { version } = brain.notes(tasks.id);
  assert.equal(brain.addNote(tasks.id, 'Report is due Friday'), true);
  assert.equal(brain.addNote(tasks.id, 'Report is due Friday'), false, 'the same note is kept once');
  assert.throws(() => brain.writeNotes(tasks.id, 'mine', version), { code: 'NOTES_CHANGED' });
  assert.equal(brain.notes(tasks.id).text, '- Report is due Friday\n');
  assert.equal(brain.dropNote(tasks.id, 'Report is due Friday'), true);
  assert.equal(brain.dropNote(tasks.id, 'Report is due Friday'), false, 'already gone');
});

test('notes hold up to 20,000 characters and keep what the owner typed', () => {
  const { brain, tasks } = fourPaths();
  const saved = brain.writeNotes(tasks.id, '# Plan\r\nno newline at the end', brain.notes(tasks.id).version);
  assert.equal(saved.text, '# Plan\nno newline at the end');
  brain.addNote(tasks.id, 'More');
  assert.equal(brain.notes(tasks.id).text, '# Plan\nno newline at the end\n- More\n');
  assert.throws(() => brain.writeNotes(tasks.id, 'x'.repeat(20_001), brain.notes(tasks.id).version), { code: 'NOTES_TOO_LONG' });
  assert.throws(() => brain.writeNotes(tasks.id, 7, brain.notes(tasks.id).version), { code: 'NOTES_INVALID' });
  brain.writeNotes(tasks.id, 'x'.repeat(20_000), brain.notes(tasks.id).version);
  assert.throws(() => brain.addNote(tasks.id, 'one more'), { code: 'NOTES_TOO_LONG' });
});

test('history gets one commit per change and none when nothing changed', () => {
  const { brain, root, tasks } = fourPaths();
  brain.save('desk: new paths');
  assert.deepEqual(commits(root), ['desk: new paths']);
  brain.save('desk: nothing');
  brain.addNote(tasks.id, 'x');
  brain.save('desk: a note');
  assert.deepEqual(commits(root), ['desk: a note', 'desk: new paths']);
});

test('a broken history only warns', t => {
  const { brain, root, tasks } = fourPaths();
  brain.save('one');
  rmSync(join(root, '.git'), { recursive: true, force: true });
  writeFileSync(join(root, '.git'), 'not a git folder');
  const warn = t.mock.method(console, 'warn', () => {});
  brain.addNote(tasks.id, 'x');
  brain.save('two');
  assert.equal(warn.mock.callCount(), 1);
  assert.match(readFileSync(join(root, 'paths', tasks.id, 'notes.md'), 'utf8'), /- x/);
});

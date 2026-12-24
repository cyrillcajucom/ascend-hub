import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { desk } from './desk-helpers.mjs';
import { json } from './helpers.mjs';

const ALL = ['claude', 'codex', 'agy'];
// Hub works on a project folder and its notes hold one line. known: what Claude answers.
function withNotes(reply = { known: true, answer: 'Dark, always.' }, room = {}) {
  const d = desk(() => ({ text: json(reply) }), { room });
  const repo = join(d.settings.buildsRoot, 'app');
  mkdirSync(repo, { recursive: true });
  d.brain.update(d.hub.id, { repo });
  d.brain.addNote(d.hub.id, 'The theme is dark');
  return { ...d, repo, team: (extra = {}) => d.chat.answerForTeam({ question: 'Dark or light?', repo, agents: ALL, ...extra }) };
}

test('a team\'s question is answered from the notes of the path with that project folder', async () => {
  const { calls, team, brain, hub, repo } = withNotes();
  assert.equal(await team(), 'Dark, always.');
  const [call] = calls;
  assert.deepEqual([call.agent, call.mode], ['claude', 'read']);
  assert.match(call.prompt, /The theme is dark/);
  assert.match(call.prompt, /Dark or light\?/);
  assert.notEqual(call.cwd, repo, 'only the notes, not the project');
  assert.deepEqual(brain.chat(hub.id), [], 'nothing is added to the chat');
});

test('the owner is asked when the notes do not say, or when nobody may look', async () => {
  assert.equal(await withNotes({ known: false }).team(), null);
  assert.equal(await withNotes({ known: true, answer: ' ' }).team(), null);
  const other = withNotes();
  assert.equal(await other.team({ repo: join(other.settings.buildsRoot, 'other') }), null);
  other.brain.update(other.hub.id, { archived: true });
  assert.equal(await other.team(), null);
  assert.deepEqual(other.calls, []);
  const offline = withNotes(undefined, { stateOf: () => 'offline' });
  assert.equal(await offline.team(), null);
  assert.deepEqual(offline.calls, []);
});

test('notes that one of the team\'s AIs may not read stay away from it', async () => {
  const own = withNotes();
  own.brain.update(own.hub.id, { agents: ['claude', 'codex'] });
  assert.equal(await own.team(), null);
  assert.equal(await own.team({ agents: ['claude', 'codex'] }), 'Dark, always.');
  const read = withNotes();
  read.brain.update(read.tasks.id, { agents: ['claude'] });
  read.brain.update(read.hub.id, { looks: [read.tasks.id] });
  assert.equal(await read.team(), null, 'a path it reads counts too');
  assert.deepEqual(read.calls, []);
});

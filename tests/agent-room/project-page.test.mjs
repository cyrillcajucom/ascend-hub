import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { addSession, cleanPage, describeProject, editItem, listProjects, pageView, projectKey } from '../../scripts/agent-room/project-page.mjs';
import { RoomSession } from '../../scripts/agent-room/session.mjs';
import { fakeRunTurn, json, tempRoom, testSettings } from './helpers.mjs';

const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const write = (dir, files) => { for (const [f, text] of Object.entries(files)) { if (text === null) rmSync(join(dir, f)); else { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); } } };
const commit = (dir, message = 'x') => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', message, '--allow-empty'); return git(dir, 'rev-parse', 'HEAD'); };
const change = (dir, files) => { write(dir, files); return commit(dir); };
const texts = list => list.map(i => i.text);
const NONE = { added: [], changed: [], removed: [], problems: [], fixed: [], dropped: [] };
const claims = (map, more = {}) => ({ ...NONE, added: Object.entries(map).map(([file, text]) => ({ text, files: [file] })), ...more });

function makeRepo(files = { 'a.txt': 'a\n' }, name = 'ascend-page-') {
  const dir = mkdtempSync(join(tmpdir(), name));
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'user.name', 't'); git(dir, 'config', 'user.email', 't@t');
  change(dir, files);
  return dir;
}

// A project with one accepted session that made these files, each with its claim.
function projectWith(files) {
  const dir = makeRepo(Object.fromEntries(Object.keys(files).map(f => [f, `export const it = '${f}';\n`.repeat(4)])));
  const { dataDir } = tempRoom();
  const state = { id: '1-aaaaaa', projectDir: dir, task: 'Planets\nmore words' };
  addSession(dataDir, state, { decision: 'accept', page: claims(files) });
  return { dir, dataDir, key: projectKey(state), state };
}

// A session of a repo whose branch room/x holds one commit with these files.
function branchSession(dir, id, files) {
  git(dir, 'checkout', '-q', '-b', `room/${id}`);
  const tip = change(dir, files);
  git(dir, 'checkout', '-q', 'main');
  return { state: { id, task: `task ${id}`, projectDir: join(dir, 'gone'), repo: { dir, branch: `room/${id}`, baseBranch: 'main', base: git(dir, 'rev-parse', 'main') } }, tip };
}

test('a claim must name files that this build changed', () => {
  const page = cleanPage({ added: [{ text: 'You can export the planets as JSON.', files: ['src/export-json.js'] }, { text: 'It works offline.', files: ['src/worker.js'] }],
    removed: [{ was: 1, text: 'The text export is gone.', files: ['src/export-text.js'] }], fixed: [2, 9] },
  { changed: ['src/export-json.js', 'src/export-text.js'], exists: f => f !== 'src/export-text.js', items: [{ id: 'a1', text: 'You can export as text.' }], problems: [{ id: 'p1' }, { id: 'p2' }] });
  assert.deepEqual(page.added.map(i => i.text), ['You can export the planets as JSON.']);
  assert.deepEqual(page.dropped, ['It works offline.']);
  assert.deepEqual([page.removed[0].was, page.fixed], ['a1', ['p2']]);
});

test('claims: a file that is gone proves nothing new, odd shapes do no harm, no page is no page', () => {
  const given = { changed: ['a.js', 'b.js'], exists: f => f === 'a.js', items: [{ id: 'a1' }], problems: [] };
  const page = cleanPage({ added: [{ text: 'New', files: ['b.js'] }, 'x', { text: 7 }, { text: ' Two\n lines ', files: ['.\\a.js', 'zz.js', 3] }], changed: [{ text: 'Now faster', files: ['a.js'], was: '1' }, { text: 'Odd', files: ['a.js'], was: 5 }],
    problems: [{ text: 'Slow on phones', files: ['a.js', 'nope.js'] }, { text: 'No files' }], fixed: 'all' }, given);
  assert.deepEqual(page.added, [{ text: 'Two lines', files: ['a.js'] }]);
  assert.deepEqual(page.changed, [{ text: 'Now faster', files: ['a.js'], was: 'a1' }, { text: 'Odd', files: ['a.js'] }]);
  assert.deepEqual(page.problems, [{ text: 'Slow on phones', files: ['a.js'] }, { text: 'No files', files: [] }]);
  assert.deepEqual([page.dropped, page.fixed, page.removed], [['New'], [], []]);
  for (const odd of [undefined, null, 'text', []]) assert.equal(cleanPage(odd, given), null);
});

test('the page follows the code, not its own memory', async () => {
  const p = projectWith({ 'src/a.js': 'You can add a planet.', 'src/b.js': 'You can print the list.' });
  assert.equal(pageView(p.dataDir, p.key).behind, 0);
  change(p.dir, { 'src/b.js': null });
  const view = pageView(p.dataDir, p.key);
  assert.deepEqual(view.working.map(i => i.text), ['You can add a planet.']);
  assert.deepEqual(view.gone.map(i => i.text), ['You can print the list.']);
  assert.equal(view.behind, 1);
  assert.equal(view.name, basename(p.dir));
});

test('a renamed file moves with its claim', () => {
  const p = projectWith({ 'src/a.js': 'You can add a planet.' });
  mkdirSync(join(p.dir, 'lib'));
  renameSync(join(p.dir, 'src/a.js'), join(p.dir, 'lib/planets.js'));
  commit(p.dir);
  const view = pageView(p.dataDir, p.key);
  assert.deepEqual(view.working.map(i => i.files), [['lib/planets.js']]);
  assert.deepEqual(view.gone, []);
});

test('a project whose folder is gone is not called working or missing', () => {
  const p = projectWith({ 'src/a.js': 'You can add a planet.' });
  renameSync(p.dir, `${p.dir}-moved`);
  const view = pageView(p.dataDir, p.key);
  assert.deepEqual([view.working, view.gone, texts(view.unchecked)], [[], [], ['You can add a planet.']]);
});

test('later sessions change and remove what is on the page, and fix its problems', () => {
  const p = projectWith({ 'src/a.js': 'You can add a planet.', 'src/b.js': 'You can print the list.' });
  addSession(p.dataDir, { ...p.state, id: '2-bbbbbb' }, { decision: 'accept', page: { ...NONE, problems: [{ text: 'Slow with 1000 planets', files: ['src/a.js'] }] } });
  const before = pageView(p.dataDir, p.key);
  const [add, print] = before.working;
  assert.deepEqual(texts(before.problems), ['Slow with 1000 planets']);
  change(p.dir, { 'src/a.js': 'new\n', 'src/b.js': null });
  addSession(p.dataDir, { ...p.state, id: '3-cccccc' }, { decision: 'accept', page: { ...NONE, changed: [{ text: 'You can add a planet by voice.', files: ['src/a.js'], was: add.id }], removed: [{ text: 'Printing is gone.', files: ['src/b.js'], was: print.id }], fixed: [before.problems[0].id] } });
  const view = pageView(p.dataDir, p.key);
  assert.deepEqual([texts(view.working), texts(view.removed), view.gone, view.problems], [['You can add a planet by voice.'], ['Printing is gone.'], [], []]);
  assert.deepEqual(view.recent.map(s => s.id), ['3-cccccc', '2-bbbbbb', '1-aaaaaa']);
});

test('a rejected or stopped session adds only its line', () => {
  const p = projectWith({ 'src/a.js': 'You can add a planet.' });
  addSession(p.dataDir, { ...p.state, id: '2-bbbbbb', task: 'Bad idea' }, { decision: 'reject', page: claims({ 'src/a.js': 'You can fly.' }) });
  addSession(p.dataDir, { ...p.state, id: '3-cccccc' }, { decision: 'stop', page: null });
  const view = pageView(p.dataDir, p.key);
  assert.deepEqual(texts(view.working), ['You can add a planet.']);
  assert.deepEqual(view.recent.map(s => s.decision), ['stop', 'reject', 'accept']);
  assert.deepEqual([view.recent[1].title, view.recent[2].title], ['Bad idea', 'Planets']);
});

test('a kept branch is in progress until it is in the code; what it replaces stays until then', () => {
  const dir = makeRepo();
  const { dataDir } = tempRoom();
  const first = branchSession(dir, '1-aaaaaa', { 'src/a.js': 'a\n' });
  git(dir, 'merge', '-q', '--ff-only', 'room/1-aaaaaa');
  addSession(dataDir, first.state, { decision: 'merge', page: claims({ 'src/a.js': 'You can add a planet.' }) });
  const key = projectKey(first.state);
  const [old] = pageView(dataDir, key).working;
  const kept = branchSession(dir, '2-bbbbbb', { 'src/a.js': 'b\n' });
  addSession(dataDir, kept.state, { decision: 'accept', page: { ...NONE, changed: [{ text: 'You can add two planets.', files: ['src/a.js'], was: old.id }] } });
  const asked = branchSession(dir, '3-cccccc', { 'src/c.js': 'c\n' });
  asked.state.repo.prUrl = 'https://example.test/pr/3';
  addSession(dataDir, asked.state, { decision: 'pr', page: claims({ 'src/c.js': 'You can share a map.' }) });
  const waiting = pageView(dataDir, key);
  assert.deepEqual(texts(waiting.working), ['You can add a planet.']);
  assert.deepEqual(waiting.progress.map(i => [i.text, i.branch, i.url ?? null]), [['You can share a map.', 'room/3-cccccc', 'https://example.test/pr/3'], ['You can add two planets.', 'room/2-bbbbbb', null]]);
  assert.equal(waiting.behind, 0);

  // Merged by hand, the way Git remembers.
  git(dir, 'merge', '-q', '--no-ff', '--no-edit', 'room/2-bbbbbb');
  const merged = pageView(dataDir, key);
  assert.deepEqual(texts(merged.working), ['You can add two planets.']);
  assert.deepEqual(texts(merged.progress), ['You can share a map.']);

  // Squashed and deleted: Git cannot tell, so the owner says it.
  git(dir, 'merge', '-q', '--squash', 'room/3-cccccc');
  commit(dir);
  git(dir, 'branch', '-D', 'room/3-cccccc');
  const unknown = pageView(dataDir, key);
  assert.deepEqual(unknown.progress.map(i => [i.text, i.lost]), [['You can share a map.', true]]);
  assert.ok(unknown.behind > 0);
  editItem(dataDir, key, { do: 'merged', id: unknown.progress[0].id });
  const told = pageView(dataDir, key);
  assert.deepEqual([texts(told.working).sort(), told.progress, told.behind], [['You can add two planets.', 'You can share a map.'], [], 0]);
});

test('the owner removes a line and ticks a problem; anything else is refused', () => {
  const p = projectWith({ 'src/a.js': 'You can add a planet.', 'src/b.js': 'Wrong claim.' });
  addSession(p.dataDir, { ...p.state, id: '2-bbbbbb' }, { decision: 'accept', page: { ...NONE, problems: [{ text: 'Slow', files: [] }] } });
  const { working, problems } = pageView(p.dataDir, p.key);
  editItem(p.dataDir, p.key, { do: 'remove', id: working.find(i => i.text === 'Wrong claim.').id });
  editItem(p.dataDir, p.key, { do: 'fixed', id: problems[0].id });
  const view = pageView(p.dataDir, p.key);
  assert.deepEqual([texts(view.working), view.problems, view.gone], [['You can add a planet.'], [], []]);
  assert.throws(() => editItem(p.dataDir, p.key, { do: 'remove', id: 'nope' }), { code: 'ITEM_UNKNOWN' });
  assert.throws(() => editItem(p.dataDir, p.key, { do: 'fixed', id: working[0].id }), { code: 'EDIT_INVALID' });
  assert.throws(() => editItem(p.dataDir, p.key, { do: 'burn', id: working[0].id }), { code: 'EDIT_INVALID' });
  for (const key of ['nope-123456', '../../secret', '', undefined]) assert.throws(() => pageView(p.dataDir, key), { code: 'PROJECT_UNKNOWN' });
});

test('two folders with one name have two pages, and two results in one second both stay', () => {
  const { dataDir } = tempRoom();
  const dirs = [0, 1].map(() => { const dir = join(mkdtempSync(join(tmpdir(), 'ascend-page-')), 'planets'); mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main'); change(dir, { 'a.js': '1' }); return dir; });
  const now = Date.now();
  dirs.forEach((projectDir, i) => addSession(dataDir, { id: `${i}-aaaaaa`, projectDir, task: 't' }, { decision: 'accept', page: claims({ 'a.js': `claim ${i}` }), now }));
  addSession(dataDir, { id: '5-aaaaaa', projectDir: dirs[0], task: 't' }, { decision: 'accept', page: claims({ 'a.js': 'claim 5' }), now });
  addSession(dataDir, { id: '5-aaaaaa', projectDir: dirs[0], task: 't' }, { decision: 'accept', page: claims({ 'a.js': 'claim 5' }), now });
  const [one, two] = dirs.map(projectDir => projectKey({ projectDir }));
  assert.notEqual(one, two);
  assert.match(one, /^planets-[0-9a-f]{6}$/);
  assert.deepEqual([texts(pageView(dataDir, one).working).sort(), pageView(dataDir, one).recent.length, texts(pageView(dataDir, two).working)], [['claim 0', 'claim 5'], 2, ['claim 1']]);
  assert.deepEqual(listProjects(dataDir).map(p => [p.key, p.name]).sort(), [[one, 'planets'], [two, 'planets']].sort());
});

test('known folders are listed before their first session, and describing one takes only files that exist', async () => {
  const dir = makeRepo({ 'src/a.js': 'a\n', 'README.md': 'x' });
  const { dataDir } = tempRoom();
  const key = projectKey({ projectDir: dir });
  assert.deepEqual(listProjects(dataDir, [dir, join(dir, 'src')]), [{ key, name: basename(dir), at: null, empty: true }]);
  assert.deepEqual(pageView(dataDir, key, [dir]).working, []);
  const asked = [];
  const reply = json({ items: [{ text: 'You can add a planet.', files: ['src/a.js', 'src/no.js'] }, { text: 'You can fly.', files: ['src/no.js'] }], problems: [{ text: 'No tests', files: [] }] });
  await describeProject(dataDir, key, { folders: [dir], ask: async (prompt, cwd) => { asked.push([prompt, cwd]); return reply; } });
  assert.equal(asked[0][1], dir);
  const view = pageView(dataDir, key);
  assert.deepEqual([view.working.map(i => [i.text, i.files]), texts(view.problems), view.behind], [[['You can add a planet.', ['src/a.js']]], ['No tests'], 0]);
  await assert.rejects(describeProject(dataDir, key, { ask: async () => reply }), { code: 'PAGE_NOT_EMPTY' });
  const other = makeRepo();
  await assert.rejects(describeProject(dataDir, projectKey({ projectDir: other }), { folders: [other], ask: async () => 'no idea' }), { code: 'DESCRIBE_FAILED' });
  assert.equal(listProjects(dataDir).length, 1, 'a failed try leaves no page behind');
});

// A real session of one task, from the plan on; finish(call) writes the summary.
async function build({ finish, tasks = [{ title: 'Export', assignee: 'claude', description: 'd' }], dataDir, buildsRoot, ...body }) {
  const calls = [];
  const runTurn = fakeRunTurn(c => {
    if (c.stage === 'plan') return { text: json({ tasks }) };
    if (c.stage === 'finish') return finish(c);
    if (c.stage === 'docs') return { text: 'ok', files: { 'README.md': 'Planets.\n' } };
    const id = Number(/task (\d+)/.exec(c.prompt)?.[1] ?? 1);
    return { text: 'ok', files: { [`src/part-${id}.js`]: `${id} ${Math.random()}\n` } };
  }, calls);
  const session = RoomSession.create({ dataDir, settings: { ...testSettings(buildsRoot), debateFolders: [body.repo, ...(body.extraRepos ?? [])].filter(Boolean) }, runTurn }, { project: 'planets', task: 'Export', roles: { orchestrator: 'codex', coders: ['claude'], reviewer: null }, ...body });
  await session.kick();
  await session.gate({ gate: 'plan', decision: 'approve' });
  return { session, calls };
}

test('a build is asked for claims about its own files, and they go on the page with the owner\'s yes', async () => {
  const room = tempRoom();
  const repo = makeRepo();
  const { session, calls } = await build({ ...room, repo, finish: () => ({ text: `Done.\n${json({ memory: [], page: { added: [{ text: 'You can export.', files: ['src/part-1.js'] }, { text: 'You can fly.', files: ['src/wings.js'] }] } })}` }) });
  const { prompt } = calls.find(c => c.stage === 'finish');
  assert.match(prompt, /- added src\/part-1\.js/);
  assert.match(prompt, /"page"/);
  assert.deepEqual([texts(session.state.page.added), session.state.page.dropped], [['You can export.'], ['You can fly.']]);
  const key = projectKey(session.state);
  assert.throws(() => pageView(room.dataDir, key), { code: 'PROJECT_UNKNOWN' });
  await session.gate({ gate: 'result', decision: 'merge' });
  assert.deepEqual(texts(pageView(room.dataDir, key).working), ['You can export.']);

  const next = await build({ ...room, repo, finish: () => ({ text: 'Done.' }) });
  assert.match(next.calls.find(c => c.stage === 'finish').prompt, /1\. You can export\./);
  assert.deepEqual(next.session.state.page.added, [{ text: 'Export', files: ['src/part-1.js'], from: 'plan' }], 'without a readable page the plan stands in');
  await next.session.stop();
  assert.deepEqual(pageView(room.dataDir, key).recent.map(s => s.decision), ['stop', 'merge']);
  assert.deepEqual(texts(pageView(room.dataDir, key).working), ['You can export.']);
});

test('a skipped task is a known problem without being asked for', async () => {
  let ready = false;
  const { session } = await build({ ...tempRoom(), finish: () => (ready ? { text: `Done.\n${json({ page: {} })}` } : { ok: false }) });
  assert.ok(session.state.pause, 'the summary failed');
  session.state.plan.tasks.push({ id: 2, title: 'Voice control', description: 'd', status: 'skipped', assignee: 'claude' });
  ready = true;
  await session.resume({ action: 'retry' });
  assert.equal(session.state.stage, 'gate-result', session.state.pause?.reason);
  assert.deepEqual([texts(session.state.page.added), texts(session.state.page.problems)], [[], ['Not built: Voice control.']]);
});

test('each repo of a session gets its own lines', async () => {
  const room = tempRoom();
  const main = makeRepo();
  const other = makeRepo({ 'b.txt': 'b\n' }, 'ascend-other-');
  const tasks = [main, other].map((dir, i) => ({ title: `Part ${i}`, assignee: 'claude', description: 'd', repo: basename(dir) }));
  const { session, calls } = await build({ ...room, repo: main, extraRepos: [other], tasks,
    finish: () => ({ text: `Done.\n${json({ page: { added: [{ text: 'Main thing.', files: ['src/part-1.js'] }, { text: 'Other thing.', files: [`${basename(other)}/src/part-2.js`] }] } })}` }) });
  assert.equal(session.state.stage, 'gate-result', session.state.pause?.reason);
  assert.match(calls.find(c => c.stage === 'finish').prompt, new RegExp(`- added ${basename(other)}/src/part-2\\.js`));
  await session.gate({ gate: 'result', decision: 'merge' });
  assert.deepEqual([main, other].map(dir => texts(pageView(room.dataDir, projectKey({ projectDir: dir })).working)), [['Main thing.'], ['Other thing.']]);
  assert.equal(JSON.parse(readFileSync(join(session.dir, 'state.json'), 'utf8')).stage, 'done');
});

test('removing a line never brings back the one it replaced, and an emptied page can be described again', async () => {
  const p = projectWith({ 'src/a.js': 'You can export as text.' });
  const [old] = pageView(p.dataDir, p.key).working;
  addSession(p.dataDir, { ...p.state, id: '2-bbbbbb' }, { decision: 'accept', page: { ...NONE, changed: [{ text: 'You can export as JSON.', files: ['src/a.js'], was: old.id }] } });
  const [now] = pageView(p.dataDir, p.key).working;
  editItem(p.dataDir, p.key, { do: 'remove', id: now.id });
  const view = pageView(p.dataDir, p.key);
  assert.deepEqual([view.working, view.empty, listProjects(p.dataDir)[0].empty], [[], true, true]);
  await describeProject(p.dataDir, p.key, { ask: async () => json({ items: [{ text: 'You can export planets.', files: ['src/a.js'] }] }) });
  const again = pageView(p.dataDir, p.key);
  assert.deepEqual([texts(again.working), again.recent.length], [['You can export planets.'], 2]);
});

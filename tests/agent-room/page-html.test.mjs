import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { projectHtml } from '../../scripts/agent-room/page-html.mjs';
import { addSession, projectKey } from '../../scripts/agent-room/project-page.mjs';
import { commitAll, createProject } from '../../scripts/agent-room/project.mjs';
import { startRoomServer } from '../../scripts/agent-room/server.mjs';
import { fakeRunTurn, tempRoom, testSettings } from './helpers.mjs';

const now = Date.parse('2026-12-25T10:00:00Z');
const at = '2026-12-24T10:00:00.000Z';
const EMPTY = { key: 'planets-123456', name: 'planets', at: null, working: [], added: [], removed: [], progress: [], problems: [], recent: [], gone: [], unchecked: [], behind: 0, empty: true };
const view = { ...EMPTY, at, empty: false,
  working: [{ id: '1', text: 'You can see every planet.', files: ['src/scene.js'], at }, { id: '2', text: 'You can print.', files: ['src/print.js'], missing: ['src/paper.js'], at, from: 'plan' }],
  added: [{ id: '1', text: 'You can see every planet.', files: ['src/scene.js'], at }], gone: [{ id: '3', text: 'You can export text.', files: ['src/export.js'], at }],
  progress: [{ id: '4', kind: 'added', text: 'You can share.', files: ['src/share.js'], at, branch: 'room/1-aaaaaa' }, { id: '5', kind: 'removed', text: 'Sound.', files: ['a.js'], at, branch: 'room/2-bbbbbb', lost: true }],
  recent: [{ id: 's', title: 'Add sharing', decision: 'accept', at, branch: 'room/1-aaaaaa' }, { id: 'r', title: 'Bad idea', decision: 'reject', at }] };

test('the page is one file that shows text as text and names no folder of this PC', () => {
  const html = projectHtml({ ...view, name: '<b>Planets</b>', problems: [{ text: '<script>alert(1)</script> fails in D:\\work\\planets\\src\\a.js', files: ['src/a.js'] }] }, { now });
  assert.ok(html.startsWith('<!DOCTYPE html>'));
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">/);
  assert.ok(!/<script|<b>Planets|https?:|D:\\work/.test(html));
  for (const heading of ['Working now', 'Added', 'Removed', 'In progress', 'Known problems', 'Recent sessions']) assert.ok(html.includes(`>${heading}</h2>`), heading);
});

test('folders of this PC go, the rest of the line stays', () => {
  const shown = text => /<li>(.*?)<\/li>/.exec(projectHtml({ ...EMPTY, problems: [{ text, files: [] }] }, { now }))[1];
  assert.equal(shown('Slow in C:\\Users\\Ann Lee\\work\\a.js on phones'), 'Slow in a.js on phones');
  assert.equal(shown('Slow in C:/Users/ann/a.js and /home/ann/b.js, or \\\\pc\\share\\c.js'), 'Slow in a.js and b.js, or c.js');
  assert.equal(shown('Slow in C:/Users/Ann Lee/planets/a.js and D:/My Work/planets/src/b.js'), 'Slow in a.js and b.js');
  assert.equal(shown("ENOENT: 'D:\\\\work\\\\planets\\\\a.js'"), 'ENOENT: &#39;a.js&#39;');
  assert.equal(shown('Slow in /d/work/planets/a.js'), 'Slow in a.js');
  for (const at of [homedir(), homedir().replaceAll('\\', '/'), homedir().replaceAll('\\', '\\\\')]) assert.equal(shown(`Writes into ${at} by itself`), 'Writes into the home folder by itself');
  assert.equal(shown('Reads src/a.js; a ratio of 1/2 and 10:30/11 stay'), 'Reads src/a.js; a ratio of 1/2 and 10:30/11 stay');
});

test('each part says what it holds, and an empty one says so in one line', () => {
  const html = projectHtml(view, { now });
  assert.match(html, /checked against its code on 25 December 2026/);
  assert.match(html, /You can see every planet\.<small>src\/scene\.js<\/small>/);
  assert.match(html, /src\/print\.js; gone since: src\/paper\.js; from the plan/);
  assert.match(html, /You can export text\.<small>its files are gone from the code: src\/export\.js/);
  assert.match(html, /You can share\.<small>on the branch room\/1-aaaaaa/);
  assert.match(html, /Goes away: Sound\.<small>its branch room\/2-bbbbbb is gone, so it may be merged already/);
  assert.match(html, /Add sharing<small>24 December 2026, kept on its branch/);
  assert.match(html, /Bad idea<small>24 December 2026, rejected/);
  const empty = projectHtml(EMPTY, { now });
  for (const line of ['Nothing is described yet.', 'Nothing was added lately.', 'Nothing was removed.', 'Nothing is waiting.', 'No problems are known.', 'No sessions yet.']) assert.ok(empty.includes(line), line);
  assert.ok(!html.includes('not described here'));
});

test('a page that is behind says by how much, and one that could not be checked says that', () => {
  assert.match(projectHtml({ ...view, behind: 3 }, { now }), /3 commits since then are not described here\./);
  assert.match(projectHtml({ ...view, behind: 1 }, { now }), /1 commit since then is not described here\./);
  const lost = projectHtml({ ...EMPTY, unchecked: [{ id: '1', text: 'You can see planets.', files: ['a.js'], at }] }, { now });
  assert.match(lost, /The project&#39;s folder could not be read, so nothing below was checked\./);
  assert.match(lost, />Not checked<\/h2>/);
  assert.ok(!lost.includes('checked against its code'));
});

test('the room serves it with its policy, to look at or to save, and only for a known project', async t => {
  const { dataDir, buildsRoot } = tempRoom();
  const projectDir = join(buildsRoot, 'planets');
  mkdirSync(buildsRoot, { recursive: true });
  createProject(projectDir);
  writeFileSync(join(projectDir, 'app.js'), '1');
  commitAll(projectDir, 'app');
  addSession(dataDir, { id: '1-aaaaaa', projectDir, task: 't' }, { decision: 'accept', page: { added: [{ text: 'You can see planets.', files: ['app.js'] }] } });
  const room = await startRoomServer({ dataDir, settings: testSettings(buildsRoot), runTurn: fakeRunTurn(() => ({ text: 'x' })), probe: async () => ({ state: 'ready' }), port: 0 });
  t.after(() => room.close());
  const get = path => fetch(`http://127.0.0.1:${room.port}${path}`, { headers: { authorization: `Bearer ${room.token}` } });
  const page = await get(`/projects/${projectKey({ projectDir })}/page`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html; charset=utf-8/);
  assert.equal(page.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'");
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.match(page.headers.get('content-disposition'), /^inline/);
  assert.match(await page.text(), /You can see planets\./);
  assert.match((await get(`/projects/${projectKey({ projectDir })}/page?save=1`)).headers.get('content-disposition'), /^attachment; filename="planets\.html"/);
  assert.equal((await get('/projects/nope-123456/page')).status, 404);
});

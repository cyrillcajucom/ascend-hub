import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cleanUpload } from '../../scripts/agent-room/desk-files.mjs';
import { DESK_LIMITS, kindOf, skipped } from '../../scripts/agent-room/file-kinds.mjs';
import { desk } from './desk-helpers.mjs';
import { tinyPdf } from './helpers.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const b64 = value => Buffer.from(value).toString('base64');
const photo = path => ({ path, data: PNG.toString('base64') });
const note = (path, text = 'hello') => ({ path, data: b64(text) });
const refused = (list, code, says) => assert.throws(() => cleanUpload(list), error => error.code === code && (!says || says.test(error.message)));

test('a file is what its bytes say, and text is anything without a zero byte', () => {
  assert.equal(kindOf('a.PNG', PNG), 'image');
  assert.equal(kindOf('a.jpg', PNG), null, 'a PNG with another name');
  assert.equal(kindOf('a.pdf', Buffer.from('%PDF-1.7')), 'pdf');
  assert.equal(kindOf('main.py', Buffer.from('print(1)')), 'text');
  assert.equal(kindOf('Makefile', new Uint8Array([97, 58])), 'text');
  assert.equal(kindOf('a.docx', Buffer.from('PK\x03\x04\x00\x00')), null);
});

test('a folder leaves out what is not the owner\'s own work, and what holds secrets', () => {
  for (const path of ['site/node_modules/a/index.js', 'site/.git/config', 'site/.venv/x.py', 'site/.env', 'site/.env.local', 'site/keys/id_rsa', 'site/server.pem', 'site/__pycache__/a.pyc', 'site/Thumbs.db'])
    assert.equal(skipped(path), true, path);
  for (const path of ['site/src/index.js', 'site/.env.example', 'site/.gitignore', 'site/environment.md', 'site/distance.txt']) assert.equal(skipped(path), false, path);
});

test('an upload keeps its folders, with names every system can hold', () => {
  const list = cleanUpload([photo('My photo, 1.png'), note('site/src/a:b.js'), note('site\\src\\C.md'), note('site/con.txt'), note('site/été/naïve.md')]);
  assert.deepEqual(list.map(f => [f.path, f.kind]), [['My photo- 1.png', 'image'], ['site/src/a-b.js', 'text'], ['site/src/C.md', 'text'], ['site/_con.txt', 'text'], ['site/été/naïve.md', 'text']]);
  assert.deepEqual(cleanUpload([note('a.md'), note('A.md'), note('a.md')]).map(f => f.path), ['a.md', 'A-2.md', 'a-3.md']);
  assert.deepEqual(cleanUpload(undefined), []);
});

test('an upload never leaves its own folder', () => {
  for (const path of ['../a.md', 'site/../../a.md', '/etc/a.md', 'C:/a.md', 'C:\\a.md', '\\\\pc\\share\\a.md', './a.md', 'a//b.md', '', '..', 'site/', 5]) {
    const [file] = (() => { try { return cleanUpload([{ path, data: b64('x') }]); } catch (error) { assert.match(error.code, /^ATTACHMENT/); return []; } })();
    if (file) assert.doesNotMatch(file.path, /(^|\/)\.{0,2}(\/|$)|^[a-z]:|\\/i, String(path));
  }
});

test('too many, too large, empty or unreadable files are refused with a reason', () => {
  refused('x', 'ATTACHMENTS_INVALID');
  refused(Array.from({ length: DESK_LIMITS.files + 1 }, (_, i) => note(`${i}.md`)), 'ATTACHMENTS_INVALID', /200/);
  refused([note('big.md', 'x'.repeat(DESK_LIMITS.file + 1))], 'ATTACHMENT_SIZE', /: big\.md/);
  refused([note('a.md', 'x'.repeat(DESK_LIMITS.file)), note('b.md', 'x'.repeat(DESK_LIMITS.file))], 'ATTACHMENT_SIZE');
  refused([note('a.md', '')], 'ATTACHMENT_SIZE');
  refused([note('a.docx', 'PK\x03\x04\x00')], 'ATTACHMENT_TYPE', /: a\.docx: .*PDF/);
  refused([{ path: 'a.md' }], 'ATTACHMENT_TYPE');
  refused([note(`${'x'.repeat(300)}.md`)], 'ATTACHMENTS_INVALID', /name/);
});

test('attachments are kept beside the chat, stay out of its history and go with the path', async () => {
  const { chat, brain, tasks, settings } = desk(() => ({ text: 'ok' }));
  const message = chat.ask(tasks.id, { text: 'What is this?', files: [photo('ssd.png'), note('site/a.md')] });
  assert.deepEqual(message.files, [{ path: 'ssd.png', kind: 'image', size: PNG.length }, { path: 'site/a.md', kind: 'text', size: 5 }]);
  await chat.settled(tasks.id);
  assert.deepEqual(brain.chat(tasks.id)[0].files, message.files);
  const { bytes, type, name } = chat.files.read(tasks.id, message.id, 0);
  assert.deepEqual([bytes.equals(PNG), type, name], [true, 'image/png', 'ssd.png']);
  assert.deepEqual([chat.files.read(tasks.id, message.id, 1).type, chat.files.read(tasks.id, message.id, 1).name], ['text/plain; charset=utf-8', 'a.md']);
  assert.throws(() => chat.files.read(tasks.id, message.id, 2), { code: 'FILE_UNKNOWN' });
  assert.throws(() => chat.files.read(tasks.id, 'm-000000000000', 0), { code: 'FILE_UNKNOWN' });
  const tracked = execFileSync('git', ['log', '--all', '--name-only', '--format='], { cwd: settings.brainRoot, encoding: 'utf8' });
  assert.match(tracked, /chat\.jsonl/);
  assert.doesNotMatch(tracked, /ssd|a\.md|files/);
  brain.update(tasks.id, { archived: true });
  brain.remove(tasks.id);
  assert.equal(existsSync(join(settings.brainRoot, 'paths', tasks.id)), false);
});

test('a message may be only files, and one that is refused leaves nothing behind', async () => {
  const { chat, brain, tasks } = desk(() => ({ text: 'ok' }));
  assert.throws(() => chat.ask(tasks.id, { text: ' ' }), { code: 'MESSAGE_INVALID' });
  assert.throws(() => chat.ask(tasks.id, { text: 'x', files: [note('a.docx', '\x00')] }), { code: 'ATTACHMENT_TYPE' });
  assert.deepEqual([brain.chat(tasks.id), existsSync(brain.file(tasks.id, 'files'))], [[], false]);
  assert.equal(chat.ask(tasks.id, { text: '', files: [photo('a.png')] }).text, '');
  assert.throws(() => chat.ask(tasks.id, { text: 'again', files: [photo('b.png')] }), { code: 'PATH_BUSY' });
  assert.equal(readdirSync(brain.file(tasks.id, 'files')).filter(f => f.startsWith('m-')).length, 1);
  await chat.settled(tasks.id);
});

// Everything an AI finds in the folder of its turn, as { path: text }.
const inside = dir => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
  .map(f => join(f.parentPath, f.name)).map(f => [f.slice(dir.length + 1).replaceAll('\\', '/'), readFileSync(f, 'utf8').slice(0, 20)]));

test('an AI gets the files in a folder of its own, the ones from earlier messages too, and the folder is gone after', async () => {
  const seen = [];
  const { chat, brain, tasks, calls, settings, ask } = desk(({ cwd }) => { seen.push(inside(cwd)); return { text: 'ok' }; });
  const send = async (text, files) => { chat.ask(tasks.id, { text, files }); await chat.settled(tasks.id); };
  await send('What is this?', [photo('ssd.png'), note('site/a.md', 'first')]);
  await ask(tasks, 'And the price?');
  await send('', [note('a.md', 'second')]);
  const [first, second, third] = calls;
  assert.deepEqual(Object.keys(seen[0]).sort(), ['1/site/a.md', '1/ssd.png']);
  assert.deepEqual(Object.keys(seen[1]).sort(), ['1/site/a.md', '1/ssd.png']);
  assert.deepEqual([seen[2]['1/site/a.md'], seen[2]['2/a.md']], ['first', 'second']);
  for (const { cwd } of calls) assert.ok(cwd.startsWith(join(settings.buildsRoot, '.desk-files')) && !existsSync(cwd), 'its own folder, removed');
  assert.match(first.prompt, /ATTACHED TO THIS MESSAGE[^\n]*:\n- 1\/ssd\.png \(picture\)\n- 1\/site\/a\.md \(text\)\n\nTHE OWNER'S MESSAGE:\nWhat is this\?$/);
  assert.match(first.prompt, /Your working folder holds only what the owner attached/);
  assert.doesNotMatch(first.prompt, /do not look for files/);
  assert.match(second.prompt, /Owner: What is this\?\n\(attached: 1\/ssd\.png, 1\/site\/a\.md\)/);
  assert.doesNotMatch(second.prompt, /ATTACHED TO THIS MESSAGE/);
  assert.match(third.prompt, /THE OWNER'S MESSAGE:\n\(No words, only what is attached\.\)$/);
  assert.equal(brain.chat(tasks.id).length, 6);
});

test('Codex gets the new pictures with the question; Claude may open files, and only then', async () => {
  const { chat, tasks, calls } = desk(() => ({ text: 'ok' }));
  const send = async (level, files) => { chat.ask(tasks.id, { text: 'Look', level, files }); await chat.settled(tasks.id); return calls.at(-1); };
  const codex = await send('quick', [photo('a.png'), note('b.md'), photo('c.png')]);
  assert.deepEqual(codex.args.flatMap((a, i) => (a === '-i' ? [codex.args[i + 1]] : [])), [join(codex.cwd, '1', 'a.png'), join(codex.cwd, '1', 'c.png')]);
  assert.equal(codex.args.at(-1), '-');
  const album = await send('quick', Array.from({ length: 30 }, (_, i) => photo(`album/${i}.png`)));
  assert.equal(album.args.filter(a => a === '-i').length, 5, 'a whole album would fill its memory; it opens the others itself');
  const claude = await send('normal', [photo('d.png')]);
  assert.equal(claude.agent, 'claude');
  assert.equal(claude.args[claude.args.indexOf('--tools') + 1], 'Read,Grep,Glob');
});

test('with a project folder the AI works there and may look at the attachments beside it', async () => {
  const { chat, brain, hub, calls, settings } = desk(() => ({ text: 'ok' }));
  const repo = join(settings.buildsRoot, 'site');
  mkdirSync(repo, { recursive: true });
  brain.update(hub.id, { repo });
  chat.ask(hub.id, { text: 'Compare', files: [note('a.md')] });
  await chat.settled(hub.id);
  const [{ cwd, args, prompt }] = calls;
  assert.equal(cwd, repo);
  const dir = args[args.indexOf('--add-dir') + 1];
  assert.ok(dir.startsWith(join(settings.buildsRoot, '.desk-files')));
  assert.ok(prompt.includes(`in the folder ${dir}`), 'the prompt says where');
});

test('a file goes to an AI, never to a list, a saved answer or an AI that may not read its message', async () => {
  const { chat, brain, tasks, executive, calls, lists } = desk(() => ({ text: 'It is a drive.\n```json\n{"general": true}\n```' }));
  const send = async (path, text, files) => { chat.ask(path.id, { text, files }); await chat.settled(path.id); return brain.chat(path.id).at(-1); };
  await send(tasks, 'task buy this', [photo('ssd.png')]);
  assert.deepEqual([calls.length, lists.list(tasks.id).length], [1, 0]);
  const answer = await send(tasks, 'What is a solid state drive?', [photo('ssd.png')]);
  assert.equal(answer.general, undefined);
  assert.equal((await send(tasks, 'What is a hard disk drive?')).general, undefined, 'it could see the files of the messages before');
  await send(executive, 'What is a solid state drive?', [photo('x.png')]);
  assert.equal(calls.length, 4, 'nothing came from a saved answer');
  assert.match(calls.at(-1).prompt, /carries only its text/);
});

test('files of a message that came from a private path stay away from an AI that path refuses', async () => {
  const { chat, brain, work, tasks, calls } = desk(({ cwd }) => ({ text: Object.keys(cwd.includes('.desk-files') ? inside(cwd) : {}).join() || 'none' }));
  brain.update(tasks.id, { agents: ['claude'] });
  const id = brain.newId();
  brain.append(work.id, { id, from: 'you', text: 'secret', sources: [tasks.id], files: chat.files.save(work.id, id, cleanUpload([note('secret.md')])) });
  brain.append(work.id, { from: 'claude', text: 'ok', sources: [tasks.id] });
  brain.update(tasks.id, { archived: true });
  chat.ask(work.id, { text: 'hi', level: 'quick' });
  await chat.settled(work.id);
  assert.deepEqual([calls[0].agent, brain.chat(work.id).at(-1).text], ['codex', 'none']);
  assert.doesNotMatch(calls[0].prompt, /secret/);
});

test('old and lost files are named but not opened, and a long list is cut', async () => {
  const { chat, brain, tasks, calls } = desk(({ cwd }) => ({ text: Object.keys(cwd.includes('.desk-files') ? inside(cwd) : {}).length.toString() }));
  const send = async (text, files) => { chat.ask(tasks.id, { text, files }); await chat.settled(tasks.id); return brain.chat(tasks.id).at(-1).text; };
  const many = Array.from({ length: 150 }, (_, i) => note(`notes/${i}.md`));
  assert.equal(await send('one', many), '150');
  assert.match(calls[0].prompt, /- 1\/notes\/59\.md \(text\)\n\(90 more in the same folders\.\)/);
  assert.equal(await send('two', many), '300');
  assert.equal(await send('three', [note('last.md')]), '151', 'the oldest ones no longer fit');
  assert.match(calls[2].prompt, /Owner: one\n\(attached then, and no longer open to you: notes\/0\.md, notes\/1\.md, notes\/2\.md and 147 more\)/);
});

test('a PDF comes with its text, which is taken out once; a PDF without any says so', async t => {
  const hasTool = spawnSync('pdftotext', ['-v'], { windowsHide: true }).status === 0
    || spawnSync('python', ['-c', 'import pypdf'], { windowsHide: true, cwd: tmpdir() }).status === 0;
  if (!hasTool) return t.skip('neither pdftotext nor pypdf is installed');
  const { chat, brain, tasks, calls } = desk(({ cwd }) => ({ text: JSON.stringify(inside(cwd)['1/spec.pdf.txt']?.trim()) }));
  const send = async (text, files) => { chat.ask(tasks.id, { text, files }); await chat.settled(tasks.id); return brain.chat(tasks.id).at(-1).text; };
  const message = [{ path: 'spec.pdf', data: tinyPdf().toString('base64') }, { path: 'scan.pdf', data: b64('%PDF-1.4 nothing a tool can read') }];
  assert.equal(await send('Read it', message), '"Hello spec"');
  assert.match(calls[0].prompt, /- 1\/spec\.pdf \(PDF; its text is in 1\/spec\.pdf\.txt\)\n- 1\/scan\.pdf \(PDF; no text could be taken out of it\)/);
  assert.equal(await send('And again'), '"Hello spec"');
  assert.deepEqual(brain.chat(tasks.id)[0].files.map(f => f.path), ['spec.pdf', 'scan.pdf']);
  // A page without words: the tool works, and there is nothing to take out.
  await send('A scan', [{ path: 'blank.pdf', data: Buffer.from(tinyPdf().toString('latin1').replace('(Hello spec) Tj', '              '), 'latin1').toString('base64') }]);
  assert.match(calls.at(-1).prompt, /blank\.pdf \(PDF; no text could be taken out of it\)/);
  await send('And again', [note('x.md')]);
  assert.equal(readFileSync(join(brain.file(tasks.id, 'files'), brain.chat(tasks.id).findLast(m => m.text === 'A scan').id, 'blank.pdf.txt'), 'utf8'), '', 'so it is not tried for every question');
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { commitAll, createProject, finishWorktree, lastCommitDiff, renderPlan, rollback } from '../../scripts/agent-room/project.mjs';

const log = dir => spawnSync('git', ['log', '--format=%s|%an'], { cwd: dir, encoding: 'utf8' }).stdout.trim().split('\n');

test('creates a git project with a first commit by the room', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'ascend-room-project-')), 'todo');
  createProject(dir);
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), 'node_modules/\n');
  assert.deepEqual(log(dir), ['chore: start project|Ascend Agent Room']);
  assert.throws(() => createProject(dir), /EEXIST/);
});

test('commits changes, returns null when nothing changed, and shows the last diff', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'ascend-room-project-')), 'p');
  createProject(dir);
  assert.equal(commitAll(dir, 'nothing'), null);
  writeFileSync(join(dir, 'a.txt'), 'hello\n');
  const hash = commitAll(dir, 'task-1: add a');
  assert.match(hash, /^[0-9a-f]{7,}$/);
  assert.equal(log(dir)[0], 'task-1: add a|Ascend Agent Room');
  assert.match(lastCommitDiff(dir), /\+hello/);
});

test('rollback discards uncommitted edits and new files only', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'ascend-room-project-')), 'p');
  createProject(dir);
  writeFileSync(join(dir, 'kept.txt'), 'v1\n');
  commitAll(dir, 'keep');
  writeFileSync(join(dir, 'kept.txt'), 'v2\n');
  writeFileSync(join(dir, 'new.txt'), 'x');
  rollback(dir);
  assert.equal(readFileSync(join(dir, 'kept.txt'), 'utf8'), 'v1\n');
  assert.equal(existsSync(join(dir, 'new.txt')), false);
});

test('renders the plan as Markdown', () => {
  assert.equal(renderPlan([{ id: 1, title: 'Scaffold', assignee: 'claude', description: 'Line one\nLine two' }]),
    '# Plan\n\n1. **Scaffold** (claude)\n   Line one\n   Line two\n');
});

test('room commits ignore project hooks and signing config the agents could set', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'ascend-room-project-')), 'p');
  createProject(dir);
  mkdirSync(join(dir, 'hooks'));
  for (const hook of ['pre-commit', 'post-commit']) {
    writeFileSync(join(dir, 'hooks', hook), `#!/bin/sh\necho ran > "${hook}.marker"\nexit 1\n`, { mode: 0o755 });
  }
  spawnSync('git', ['config', 'core.hooksPath', 'hooks'], { cwd: dir });
  spawnSync('git', ['config', 'commit.gpgsign', 'true'], { cwd: dir });
  writeFileSync(join(dir, 'a.txt'), 'x');
  assert.match(commitAll(dir, 'task-1: a'), /^[0-9a-f]{7,}$/);
  assert.equal(existsSync(join(dir, 'pre-commit.marker')), false);
  assert.equal(existsSync(join(dir, 'post-commit.marker')), false);
});

test('a file with Windows line endings that was only touched is no change of the owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'room-crlf-'));
  const git = (...args) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', windowsHide: true }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  const file = join(dir, 'a.txt');
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'true'); // as Git for Windows sets it
  writeFileSync(file, 'old\r\n');
  git('add', '-A');
  git('commit', '-qm', 'a');
  git('checkout', '-q', '-b', 'room/x');
  writeFileSync(file, 'new\r\n');
  git('commit', '-qam', 'b');
  git('checkout', '-q', 'main');
  const merge = () => finishWorktree(dir, join(dir, '..', 'no-such-copy'), 'room/x', 'main', 'merge');
  writeFileSync(file, 'mine\r\n');
  assert.throws(merge, /your own changes to a\.txt would be overwritten/);
  writeFileSync(file, 'old\r\n');
  utimesSync(file, new Date(), new Date(Date.now() - 60_000)); // an editor that saved it as it was
  merge();
  assert.match(readFileSync(file, 'utf8'), /^new\r?\n$/);
});

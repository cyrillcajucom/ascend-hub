import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('the Desk opens from the shelf and from the Agent Room, and leads back to both', () => {
  for (const file of ['app/page.tsx', 'app/room/room-frame.tsx']) assert.match(readFileSync(file, 'utf8'), /<a href="\/desk"/, file);
  const tree = readFileSync('app/desk/path-tree.tsx', 'utf8');
  for (const link of [/<a href="\/"/, /<a href="\/room"/]) assert.match(tree, link);
});

test('the Desk starts empty: no path name is built in', () => {
  const page = ['page.tsx', 'path-tree.tsx', 'path-chat.tsx', 'path-lists.tsx', 'today.tsx', 'desk-view.ts'].map(f => readFileSync(`app/desk/${f}`, 'utf8')).join('\n');
  assert.match(page, /Add your first path on the left\./);
  assert.doesNotMatch(page, /placeholder="(?!Name|Message)/);
});

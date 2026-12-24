import assert from 'node:assert/strict';
import test from 'node:test';
import { projectName } from '../../scripts/agent-room/project-name.mjs';

test('a project is named after the first words of its task', () => {
  assert.equal(projectName('Build a planets site, with a 3D scene'), 'build-a-planets');
  assert.equal(projectName('  Café!  '), 'caf');
  assert.equal(projectName('--x y'), 'x-y', 'a name starts with a letter or a number');
  assert.equal(projectName('?!'), 'task');
  assert.ok(projectName('a'.repeat(90)).length <= 40);
});

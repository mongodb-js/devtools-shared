import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildMatrix,
  scopesForGroup,
  testablePackages,
} from './compute-test-group.mjs';

const scopes = (output) =>
  [...output.matchAll(/--scope (\S+)/g)].map((match) => match[1]);

test('cover each testable workspace in exactly one group', () => {
  const groups = buildMatrix(null).group;
  assert.ok(groups.length > 1);
  const actual = groups.flatMap((group) => scopes(scopesForGroup(group)));
  assert.deepEqual(actual.sort(), testablePackages().sort());
});

test('omit special groups when their paths are unchanged', () => {
  assert.deepEqual(
    buildMatrix(['packages/foo/index.ts', 'package-lock.json']).group,
    [1, 2, 3, 4],
  );
});

test('include special groups when their paths changed', () => {
  assert.deepEqual(buildMatrix(['packages/mongodb-runner/src/x.ts']).group, [
    1,
    2,
    3,
    4,
    'mongodb-runner',
  ]);
});

test('reject unknown groups', () => {
  assert.throws(() => scopesForGroup('nope'), /Invalid group: nope/);
});

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildMatrix, scopesForGroup } from './compute-test-group.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../../..');
const scopes = (output) =>
  [...output.matchAll(/--scope (\S+)/g)].map((match) => match[1]);

test('covers each testable workspace in exactly one group', () => {
  const dirs = ['packages', 'configs'].flatMap((base) =>
    readdirSync(path.join(root, base), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${base}/${entry.name}`),
  );
  dirs.push('scripts');
  const expected = dirs
    .filter((dir) => existsSync(path.join(root, dir, 'package.json')))
    .map((dir) =>
      JSON.parse(readFileSync(path.join(root, dir, 'package.json'))),
    )
    .filter((manifest) => manifest.scripts?.['test-ci'])
    .map((manifest) => manifest.name)
    .sort();
  const groups = buildMatrix(null).group;
  assert.ok(groups.length > 1);
  const actual = groups.flatMap((group) => scopes(scopesForGroup(group)));
  assert.deepEqual(actual.sort(), expected);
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

test('include special groups when the change set is unknown', () => {
  assert.ok(buildMatrix(null).group.includes('mongodb-runner'));
});

test('reject unknown groups', () => {
  assert.throws(() => scopesForGroup('nope'), /Invalid group: nope/);
});

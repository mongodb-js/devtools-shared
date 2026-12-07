import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = path.resolve(fileURLToPath(import.meta.url), '../../..');
const script = path.join(root, '.github/scripts/compute-test-group.mjs');

test('groups each testable workspace once, excluding the dedicated runner', () => {
  const dirs = ['packages', 'configs'].flatMap((base) =>
    readdirSync(path.join(root, base), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${base}/${entry.name}`),
  );
  dirs.push('scripts');
  const expected = dirs
    .map((dir) => JSON.parse(readFileSync(path.join(root, dir, 'package.json'))))
    .filter((manifest) => manifest.scripts?.['test-ci'])
    .map((manifest) => manifest.name)
    .filter((name) => name !== '@mongodb-js/mongodb-runner')
    .sort();
  const actual = [1, 2, 3, 4].flatMap((group) => {
    const output = execFileSync(process.execPath, [script, group, '4'], {
      encoding: 'utf8',
    });
    return [...output.matchAll(/--scope (\S+)/g)].map((match) => match[1]);
  });
  assert.deepEqual(actual.sort(), expected);
});

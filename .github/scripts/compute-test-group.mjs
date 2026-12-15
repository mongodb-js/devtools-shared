#! /usr/bin/env node
// Decides how CI tests are split across jobs. Two modes:
//
//   node compute-test-group.mjs matrix
//     Prints the `group` matrix as JSON, e.g. {"group":[1,2,3,4,"mongodb-runner"]}.
//     Special groups are only included when files under their `dir` changed
//     (or on manual runs / unknown base). Reads GITHUB_EVENT_NAME and BASE_SHA.
//
//   node compute-test-group.mjs <group>
//     Prints the `lerna run` filter flags (`--scope <name> ...`) for a group.
//
// Regular packages are distributed round-robin over the numbered groups after
// sorting by name, so the assignment is stable across runs and every package
// with a `test-ci` script lands in exactly one group. Packages listed in
// `specialGroups` get their own named group instead.

import { execFileSync } from 'child_process';
import { readFileSync, readdirSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const TOTAL_GROUPS = 4;

// To give a slow or special package its own CI group, add an entry here.
const specialGroups = {
  'mongodb-runner': {
    pkg: '@mongodb-js/mongodb-runner',
    dir: 'packages/mongodb-runner/',
  },
};

// Resolve the repo root relative to this script (.github/scripts/).
const repoRoot = path.resolve(fileURLToPath(import.meta.url), '../../..');

// Keep this in sync with the `packages` globs in lerna.json.
const workspaceGlobs = ['packages', 'configs'];
const explicitDirs = ['scripts'];

export function testablePackages() {
  const packageDirs = [
    ...workspaceGlobs.flatMap((glob) => {
      const base = path.join(repoRoot, glob);
      if (!existsSync(base)) return [];
      return readdirSync(base, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(base, entry.name));
    }),
    ...explicitDirs.map((dir) => path.join(repoRoot, dir)),
  ];
  return packageDirs
    .map((dir) => path.join(dir, 'package.json'))
    .filter((manifestPath) => existsSync(manifestPath))
    .map((manifestPath) => JSON.parse(readFileSync(manifestPath, 'utf8')))
    .filter((manifest) => manifest.scripts && manifest.scripts['test-ci'])
    .map((manifest) => manifest.name);
}

export function scopesForGroup(group) {
  const special = specialGroups[group];
  let names;
  if (special) {
    names = [special.pkg];
  } else {
    const groupIndex = Number.parseInt(group, 10);
    if (
      !Number.isInteger(groupIndex) ||
      groupIndex < 1 ||
      groupIndex > TOTAL_GROUPS
    ) {
      throw new Error(
        `Invalid group: ${group} (expected 1..${TOTAL_GROUPS} or one of ${Object.keys(specialGroups).join(', ')})`,
      );
    }
    const claimed = new Set(Object.values(specialGroups).map((s) => s.pkg));
    names = testablePackages()
      .filter((name) => !claimed.has(name))
      .sort()
      .filter((_name, index) => index % TOTAL_GROUPS === groupIndex - 1);
  }
  if (names.length === 0) {
    // Emit a filter that matches nothing so `lerna run` becomes a no-op rather
    // than falling back to running every package.
    return '--scope __no_packages_in_this_group__';
  }
  return names.map((name) => `--scope ${name}`).join(' ');
}

// changedFiles === null means "unknown, run everything".
export function buildMatrix(changedFiles) {
  const group = Array.from({ length: TOTAL_GROUPS }, (_, i) => i + 1);
  for (const [name, { dir }] of Object.entries(specialGroups)) {
    if (
      changedFiles === null ||
      changedFiles.some((file) => file.startsWith(dir))
    ) {
      group.push(name);
    }
  }
  return { group };
}

function changedFilesFromEnv() {
  const { GITHUB_EVENT_NAME: event, BASE_SHA: base } = process.env;
  if (event === 'workflow_dispatch' || !base || /^0+$/.test(base)) return null;
  const git = (...args) =>
    execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  try {
    const from =
      event === 'pull_request' ? git('merge-base', base, 'HEAD') : base;
    return git('diff', '--name-only', from, 'HEAD').split('\n').filter(Boolean);
  } catch (err) {
    // e.g. a force-push whose `before` commit is no longer in history.
    console.error(`Cannot diff against ${base}, running all groups:`, err);
    return null;
  }
}

if (import.meta.main) {
  const arg = process.argv[2];
  process.stdout.write(
    arg === 'matrix'
      ? JSON.stringify(buildMatrix(changedFilesFromEnv()))
      : scopesForGroup(arg),
  );
}

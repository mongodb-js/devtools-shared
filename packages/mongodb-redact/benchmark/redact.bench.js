'use strict';
/* eslint-disable no-console */
// Requires a compiled package: `npm run benchmark`
const assert = require('assert');
const { Bench } = require('tinybench');
const { redact } = require('../');

const PLAIN = 'Finished executing command on the server without any issues';
const SENSITIVE =
  'User john.doe@example.com at 192.168.1.100 opened /Users/john/data ' +
  'using mongodb://admin:hunter2@localhost:27017/test and https://example.com/a?b=c';

const SECRET_KINDS = ['password', 'user', 'base64', 'private key'];

function makeSecrets(count) {
  return Array.from({ length: count }, (_, i) => ({
    value: `s3cr3t-value-${i}`,
    kind: SECRET_KINDS[i % SECRET_KINDS.length],
  }));
}

// A string containing the first and last entries of a secret list.
function withSecrets(secrets) {
  return `login with ${secrets[0].value} and ${secrets.at(-1).value} done`;
}

// A chain of `depth` levels, alternating between objects and arrays.
function makeNested(depth, leaf) {
  let node = { message: leaf };
  for (let level = 0; level < depth; level++) {
    node = {
      level,
      ok: true,
      message: leaf,
      child: level % 2 ? [node] : node,
    };
  }
  return node;
}

// A balanced tree with `breadth ** depth` leaf objects.
function makeTree(depth, breadth, leaf) {
  if (depth === 0) return { id: 1, message: leaf };
  return Object.fromEntries(
    Array.from({ length: breadth }, (_, i) => [
      `field${i}`,
      makeTree(depth - 1, breadth, leaf),
    ]),
  );
}

const shortList = makeSecrets(5);
const longList = makeSecrets(1000);

// `operations` is the number of redact() calls per sample, chosen so that
// timer overhead is negligible and the whole suite still finishes quickly.
const scenarios = [
  {
    name: 'single string, built-in patterns only',
    target: SENSITIVE,
  },
  {
    name: 'single string, 1000 secrets',
    target: withSecrets(longList),
    secrets: longList,
  },
  {
    name: 'object nested 100 levels, no secrets',
    target: makeNested(100, SENSITIVE),
  },
  {
    name: 'object nested 100 levels, 5 secrets',
    target: makeNested(100, withSecrets(shortList)),
    secrets: shortList,
  },
  {
    name: 'object nested 100 levels, 1000 secrets',
    target: makeNested(100, withSecrets(longList)),
    secrets: longList,
  },
  {
    name: 'tree with 1024 leaves, no secrets',
    target: makeTree(5, 4, PLAIN),
  },
  {
    name: 'tree with 1024 leaves, 200 secrets',
    target: makeTree(5, 4, withSecrets(makeSecrets(200))),
    secrets: makeSecrets(200),
  },
];

async function main() {
  const bench = new Bench({ name: 'mongodb-redact', throws: true });

  for (const { name, target, secrets } of scenarios) {
    // Make sure that the secrets actually get redacted in this scenario.
    assert.doesNotMatch(
      JSON.stringify(redact(target, secrets)),
      /s3cr3t|hunter2|john\.doe|192\.168/,
    );
    // Returning the result keeps the measured work from being optimized away.
    bench.add(name, () => redact(target, secrets));
  }

  await bench.run();

  console.log(bench.name);
  console.table(bench.table());
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

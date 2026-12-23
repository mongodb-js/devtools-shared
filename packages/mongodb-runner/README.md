# @mongodb-js/mongodb-runner

Helper for spinning up MongoDB servers and clusters for testing.

## Requirements

Node.js >= 20.19.5, npm >= 11.6.0. Running as `npx @mongodb-js/mongodb-runner ...`
is typically the easiest way to install/run this tool.

## Example usage

> Note: Version 5 of @mongodb-js/mongodb-runner is a full re-write. Many things work
> differently in version 5 and above.

```bash
$ npx @mongodb-js/mongodb-runner start -t sharded
$ npx @mongodb-js/mongodb-runner start -t replset -- --port 27017
$ npx @mongodb-js/mongodb-runner start -t replset -- --setParameter allowDiskUseByDefault=true
$ npx @mongodb-js/mongodb-runner start -t replset --version 8.2.x-enterprise --oidc='--payload={"groups":["x"],"sub":"y","aud":"aud"} --expiry=60 --skip-refresh-token'
$ npx @mongodb-js/mongodb-runner stop --all
$ npx @mongodb-js/mongodb-runner exec -t standalone -- sh -c 'mongosh $MONGODB_URI'
$ npx @mongodb-js/mongodb-runner exec -t standalone -- --setParameter allowDiskUseByDefault=true -- sh -c 'mongosh $MONGODB_URI'
```

## Options

```
mongodb-runner <command>

Commands:
  mongodb-runner start  Start a MongoDB instance
  mongodb-runner stop   Stop a MongoDB instance
  mongodb-runner ls     List currently running MongoDB instances
  mongodb-runner exec   Run a process with a MongoDB instance (as MONGODB_URI
                        env var)

Options:
  -t, --topology     Select a topology type
           [choices: "standalone", "replset", "sharded"] [default: "standalone"]
      --arbiters     number of arbiter nodes for each replica set       [number]
      --secondaries  number of secondaries for each replica set         [number]
      --shards       number of shards for sharded clusters              [number]
      --configShard  for `start` with the sharded topology: turn the
                     config server into a config shard (requires MongoDB
                     8.0+)                                            [boolean]
      --createKeyFile, --create-keyfile  run the cluster with keyfile
                                         authentication: generate a keyfile and
                                         pass it to every member (cannot be
                                         combined with the mongod --keyFile
                                         argument)                     [boolean]
      --version      MongoDB server version to use                      [string]
      --logDir       Directory to store server log files in             [string]
      --binDir       Directory containing mongod/mongos binaries        [string]
      --downloadDir  Directory to store downloaded MongoDB versions in  [string]
      --tmpDir       Directory for temporary files    [string] [default: "/tmp"]
      --runnerDir    Directory for storing cluster metadata
                           [string] [default: "/home/addaleax/.mongodb/runner2"]
      --startTimeoutMS, --start-timeout-ms  Maximum time in milliseconds to
                                            wait for a server to report its
                                            listener (default: 120000). A
                                            server that exits first fails the
                                            start immediately          [number]
      --firstLogEntryTimeoutMS,             Maximum time in milliseconds to
      --first-log-entry-timeout-ms          wait for a server's first log
                                            entry (default: 600000 in docker
                                            mode, startTimeoutMS otherwise).
                                            The listener window restarts from
                                            the first entry            [number]
      --docker       Docker image name to run server instances under    [string]
      --id           ID to save the cluster metadata under              [string]
      --all          for `stop`: stop all clusters                     [boolean]
      --json         for `start` and `ls`: print machine-readable JSON
                     on stdout instead of plain text                   [boolean]
      --debug        Enable debug output                               [boolean]
      --help         Show help                                         [boolean]
```

## Programmatic use

```
import { MongoCluster } from '@mongodb-js/mongodb-runner';

const cluster = await MongoCluster.start({
  topology: 'standalone'
});

try {
  console.log(cluster.connectionString);
} finally {
  await cluster.close();
}
```

`startTimeoutMS`: maximum time in milliseconds to wait for a server to report
its listener during startup (default 120000). A server that exits first fails
the start immediately.

`firstLogEntryTimeoutMS`: maximum time in milliseconds to wait for the
server's first log entry (default 600000 in docker mode, `startTimeoutMS`
otherwise). The listener window restarts from the first entry, so the
startup budget skips the image pull and container start.

## Environment variables

Any CLI option can also be set through a `MONGODB_RUNNER_`-prefixed environment
variable, e.g. `MONGODB_RUNNER_DOWNLOAD_DIR` for `--downloadDir`. Explicitly
passed options take precedence.

`MONGODB_RUNNER_DOWNLOAD_DIR` is additionally honored when using `MongoCluster`
programmatically, which is useful for caching server binaries in CI without
having to change each call site.

## Config file

You can specify a config file for the CLI using `--config`:

```js
{
  "topology": "sharded",
  "shards": [
    {
      "rsMembers": [
        { "tags": { "region": "us-east" } },
        { "tags": { "region": "us-west" } }
      ]
    },
    {
      "rsMembers": [
        { "tags": { "region": "us-east" } },
        { "tags": { "region": "us-west" } },
        { "tags": { "region": "us-west" } }
      ]
    }
  ]
}
```

```sh
$ npx @mongodb-js/mongodb-runner start --config <path/to/config.json>
```

## Config shards

By default the runner starts a sharded cluster with a dedicated config server.
Pass `--configShard` (or `configShard: true` in a config file / programmatic
options) to turn the config server replica set into a config shard, a config
server that also holds data, once the cluster is up. This requires MongoDB 8.0
or newer (the underlying `transitionFromDedicatedConfigServer` command is new
in 8.0) and is only supported for the `sharded` topology. On clusters that
enforce authentication (keyfile or `--auth`), at least one user must be
configured, since the transition closes the localhost exception and dropping
the temporary user it uses would otherwise leave the cluster unusable. `start`
waits until the transition has completed, and `ls --json` (and `start --json`)
report `configShard: true` for such clusters:

```sh
$ npx mongodb-runner start -t sharded --shards 1 --configShard
```

## Authentication

Pass `--createKeyFile` (also accepted in the `--create-keyfile` spelling, or
`createKeyFile: true` in config files and programmatic options) to run the
cluster with keyfile authentication: the runner generates a keyfile (a
random secret, written with owner-only permissions into the tmpDir, where
it also stays after the cluster is stopped) and passes `--keyFile` to every
cluster member. A keyfile itself
enforces authentication on all topologies. Users configured through the
`users` option are created through the localhost exception, and the first
user's credentials are embedded in the cluster's connection string:

```sh
$ npx mongodb-runner start -t sharded --createKeyFile
```

For replica sets, mongod refuses to start a member with `--auth` unless
internal authentication is configured as well — a keyfile is the simplest
option, but `--clusterAuthMode` (e.g. x509) or a keyfile supplied through
a server config file also work. The runner rejects `--auth` in the main or
per-member args of a replica set only when no `--keyFile`,
`--clusterAuthMode`, or server `--config` appears anywhere in the
cluster's node args; with any of those present, the args pass through
untouched and the servers decide.

For sharded clusters, mongos has no `--auth` option at all, so a bare
`--auth` in the main or per-mongos args can never start — even with a
keyfile configured — and is always rejected up front; remove the stray
`--auth` or pass `--createKeyFile`. An `--auth` confined to mongod nodes
(per-shard member args) is never rejected, though: it is valid alongside a
keyfile. On standalone clusters, `--auth` keeps working as before. With
`--createKeyFile`, a bare `--auth` is dropped on sharded clusters, where
mongos would reject it and the keyfile already implies it.

Bring your own keyfile with `--keyFile <path>` (after `--`) to control its
contents; the cluster then uses that keyfile as-is. Do not also pass
`--createKeyFile` — the two are mutually exclusive — and on sharded
clusters omit any bare `--auth`, since mongos does not accept it.
`--createKeyFile` also cannot be combined with `--clusterAuthMode` (which
configures cluster authentication differently), and it is unavailable in
docker mode, where the server processes cannot see host-side file paths.

## Machine-readable output

By default `start` prints diagnostics to stderr and the bare connection string
to stdout, and `ls` prints one `id: uri` line per running instance. Pass
`--json` to get structured output on stdout instead (diagnostics still go to
stderr, and are not part of the JSON). The JSON is printed on a single line so
it can be captured and parsed without whitespace splitting:

```sh
$ npx mongodb-runner start -t replset --json
{"id":"2b56a4d3-...","connectionString":"mongodb://localhost:27017,localhost:27018/?replicaSet=repl0","topology":"replset","replSetName":"repl0","servers":[...],"shards":[]}
```

The result includes the serialized cluster data, the same fields that
`ls --json` reports for this id (`topology`, `servers`, `shards`, and related
fields), so no separate `ls` invocation is needed to learn each server's host,
port, and role. Unlike `ls --json`, it does not include `filepath`, since the
metadata file location is only meaningful later. As with `ls --json`,
credentials in the serialized cluster fields are redacted. When a keyfile is
used, the result also contains `keyFilePath` — the generated path with
`--createKeyFile` or the path supplied via `--keyFile` — though the keyfile's
contents are still redacted. The connection-string fields may still contain
authentication credentials, so treat the output as sensitive.

For OIDC clusters the result also contains `oidcIssuer` and
`connectionStringWithOidc` (the connection string with
`authMechanism=MONGODB-OIDC` appended). For DSC clusters it contains an `sls`
object with the allocated `ports` and `services`. Capture it to a file rather
than scraping stdout:

```sh
$ npx mongodb-runner start -t replset --json > cluster.json
```

`ls --json` prints a JSON array of the running instances, with the serialized
cluster data for each one. Credentials (keyfile contents, user passwords, and
TLS certificate passwords) are redacted:

```sh
$ npx mongodb-runner ls --json
[{"id":"2b56a4d3-...","connectionString":"mongodb://localhost:27017/","filepath":"/home/user/.mongodb/runner2/m-2b56a4d3-....json","topology":"standalone","servers":[{"_id":"...","port":27017}],...}]
```

## DSC clusters

mongodb-runner can launch clusters that use DSC, backed by an SLS storage
layer, managing the storage backend's docker compose project alongside the
mongod processes. See
[docs/disaggregated-storage.md](./docs/disaggregated-storage.md).

Point it at an SLS dir — the `buildscripts/modules/atlas` directory of a
disaggregated-storage-capable MongoDB build (an installed build or a Server
source checkout), or any parent containing it — and everything else is located
automatically:

```bash
# installed build
npx @mongodb-js/mongodb-runner start -t replset --slsDir=/path/to/dsc-install --binDir=...
# Server source checkout
npx @mongodb-js/mongodb-runner start -t replset --slsDir=$MONGO_REPO --binDir=...
```

## License

Apache 2.0

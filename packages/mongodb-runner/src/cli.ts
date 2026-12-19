/* eslint-disable no-console */
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import os from 'os';
import path from 'path';
import createDebug from 'debug';
import * as utilities from './index';
import { redactSerializedCluster } from './mongocluster';
import { ConnectionString } from 'mongodb-connection-string-url';
import type { MongoClientOptions } from 'mongodb';

(async function () {
  const defaultRunnerDir = path.join(os.homedir(), '.mongodb', 'runner2');
  const argv = await yargs(hideBin(process.argv))
    .version(false)
    .scriptName('mongodb-runner')
    .env('MONGODB_RUNNER')
    .config()
    .option('topology', {
      alias: 't',
      choices: ['standalone', 'replset', 'sharded'] as const,
      default: 'standalone' as const,
      describe: 'Select a topology type',
    })
    .option('arbiters', {
      type: 'number',
      describe: 'number of arbiter nodes for each replica set',
    })
    .option('secondaries', {
      type: 'number',
      describe: 'number of secondaries for each replica set',
    })
    .option('shards', {
      coerce(arg) {
        return arg;
      }, // Can also be an array when coming from the config file
      describe: 'number of shards for sharded clusters',
    })
    .option('configShard', {
      type: 'boolean',
      describe:
        'for `start` with the sharded topology: turn the config server into a config shard (requires MongoDB 8.0+)',
    })
    .option('createKeyFile', {
      type: 'boolean',
      // The all-lowercase kebab spelling is accepted as an alias so that it
      // cannot silently no-op (yargs would otherwise map it to a different,
      // unused key and start the cluster without the requested auth).
      alias: 'create-keyfile',
      describe:
        'run the cluster with keyfile authentication: generate a keyfile and pass it to every member (cannot be combined with the mongod --keyFile argument)',
    })
    .option('version', {
      type: 'string',
      describe: 'MongoDB server version to use',
    })
    .option('downloadUrl', {
      type: 'string',
      describe:
        'Direct URL to a MongoDB tarball to download (takes precedence over --version)',
    })
    .option('logDir', {
      type: 'string',
      describe: 'Directory to store server log files in',
    })
    .option('binDir', {
      type: 'string',
      describe: 'Directory containing mongod/mongos binaries',
    })
    .option('tmpDir', {
      type: 'string',
      default: os.tmpdir(),
      describe: 'Directory for temporary files',
    })
    .option('downloadDir', {
      type: 'string',
      describe:
        'Directory for downloading and caching MongoDB binaries (uses tmpDir if not specified)',
    })
    .option('runnerDir', {
      type: 'string',
      default: defaultRunnerDir,
      describe: 'Directory for storing cluster metadata',
    })
    .option('startTimeoutMS', {
      type: 'number',
      // The kebab spelling is accepted as an alias: yargs would otherwise
      // camel-case it to startTimeoutMs (lowercase s) and silently no-op,
      // same as createKeyFile above.
      alias: 'start-timeout-ms',
      describe:
        'Maximum time in milliseconds to wait for a server to report its listener (default: 120000). A server that exits first fails the start immediately',
    })
    .option('firstLogEntryTimeoutMS', {
      type: 'number',
      alias: 'first-log-entry-timeout-ms',
      describe:
        "Maximum time in milliseconds to wait for a server's first log entry (default: 600000 in docker mode, startTimeoutMS otherwise). The listener window restarts from the first entry",
    })
    .option('docker', {
      type: 'string',
      describe: 'Docker image name to run server instances under',
    })
    .option('id', {
      type: 'string',
      describe: 'ID to save the cluster metadata under',
    })
    .option('all', {
      type: 'boolean',
      describe: 'for `stop`: stop all clusters',
    })
    .option('oidc', {
      type: 'string',
      describe: 'Configure OIDC authentication on the server',
    })
    .option('slsDir', {
      type: 'string',
      describe:
        'Path to an SLS dir: its buildscripts/modules/atlas directory, or any parent containing it (an installed build or a Server source checkout). Locates the compose file and reads the image tag from the manifest',
    })
    .option('slsImageTag', {
      type: 'string',
      describe:
        'SLS docker image tag to use (defaults to the pinned_sls_commit from the manifest.json next to the compose file)',
    })
    .option('debug', { type: 'boolean', describe: 'Enable debug output' })
    .option('verbose', { type: 'boolean', describe: 'Enable verbose output' })
    .option('json', {
      type: 'boolean',
      default: false,
      describe:
        'For `start` and `ls`: print machine-readable JSON on stdout instead of plain text',
    })
    .command('start', 'Start a MongoDB instance')
    .command('stop', 'Stop a MongoDB instance')
    .command('prune', 'Clean up metadata for any dead MongoDB instances')
    .command('ls', 'List currently running MongoDB instances')
    .command(
      'exec',
      'Run a process with a MongoDB instance (as MONGODB_URI env var)',
    )
    .demandCommand(1, 'A command needs to be provided')
    .help().argv;
  const [command, ...args] = argv._.map(String);
  // Allow args to be provided by the config file.
  if (Array.isArray(argv.args)) {
    args.push(...argv.args.map(String));
  }
  if (argv.debug || argv.verbose) {
    createDebug.enable('mongodb-runner,mongodb-downloader');
  }
  if (argv.verbose) {
    createDebug.enable('mongodb-runner*,mongodb-downloader*');
  }

  if (argv.oidc && process.platform !== 'linux') {
    console.warn(
      'OIDC authentication is currently only supported on Linux platforms.',
    );
  }
  if (argv.oidc && !argv.version?.includes('enterprise')) {
    console.warn(
      'OIDC authentication is currently only supported on Enterprise server versions.',
    );
  }

  async function resolveSlsComposeFile(): Promise<string | undefined> {
    if (argv.slsDir === undefined) {
      return undefined;
    }
    if (!argv.slsDir) {
      throw new Error(
        '--slsDir requires a path to a directory containing the SLS services docker compose file and other helper files - see the disaggregated storage docs for more details',
      );
    }
    const resolved = await utilities.resolveSLSDir(argv.slsDir, {
      requireManifest: !argv.slsImageTag,
    });
    return resolved.composeFile;
  }

  async function start() {
    const composeFile = await resolveSlsComposeFile();
    const disaggregatedStorage = composeFile
      ? await utilities.createSLSDisaggregatedStorageOptions({
          composeFile,
          imageTag: argv.slsImageTag,
        })
      : undefined;
    if (disaggregatedStorage && 'sls' in disaggregatedStorage) {
      console.error('Allocated SLS service ports:');
      for (const [serviceName, { addr }] of Object.entries(
        disaggregatedStorage.sls.services,
      )) {
        console.error(`  ${serviceName}: ${addr}`);
      }
    }
    const { cluster, id, serialized, connectionString } = await utilities.start(
      { ...argv, disaggregatedStorage },
      args,
    );
    const cs = new ConnectionString(cluster.connectionString);
    // Only the connection string should print to stdout so it can be captured
    // by a calling process.
    console.error(`Server started and running at ${cs.toString()}`);
    if (cluster.oidcIssuer) {
      cs.typedSearchParams<MongoClientOptions>().set(
        'authMechanism',
        'MONGODB-OIDC',
      );
      console.error(
        `OIDC provider started and running at ${cluster.oidcIssuer}`,
      );
      console.error(
        `Server connection string with OIDC auth: ${cs.toString()}`,
      );
    }
    console.error('Run the following command to stop the instance:');
    console.error(
      `${argv.$0} stop --id=${id}` +
        (argv.runnerDir !== defaultRunnerDir
          ? `--runnerDir=${argv.runnerDir}`
          : ''),
    );
    if (argv.json) {
      const result = {
        // Same serialized cluster fields that `ls --json` reports for this
        // id, read back from the exact data written to the metadata file, so
        // callers do not need a separate `ls` invocation to learn the cluster
        // topology. Explicit keys below win in case of future name clashes.
        ...redactSerializedCluster(serialized),
        id,
        connectionString,
        ...(cluster.oidcIssuer
          ? {
              oidcIssuer: cluster.oidcIssuer,
              connectionStringWithOidc: cs.toString(),
            }
          : {}),
        ...(disaggregatedStorage && 'sls' in disaggregatedStorage
          ? {
              sls: {
                ports: disaggregatedStorage.sls.ports,
                services: disaggregatedStorage.sls.services,
              },
            }
          : {}),
      };
      console.log(JSON.stringify(result));
    } else {
      console.log(cs.toString());
    }
    cluster.unref();
  }

  async function stop() {
    if (!argv.id && !argv.all) {
      throw new Error('Need --id or --all to know which server to stop');
    }
    await utilities.stop(argv);
  }

  async function ls() {
    if (argv.json) {
      const entries: unknown[] = [];
      for await (const { serialized, ...rest } of utilities.instances(argv)) {
        entries.push({ ...rest, ...redactSerializedCluster(serialized) });
      }
      console.log(JSON.stringify(entries));
    } else {
      for await (const { id, connectionString } of utilities.instances(argv)) {
        console.log(`${id}: ${connectionString}`);
      }
    }
  }

  async function prune() {
    await utilities.prune(argv);
  }

  async function exec() {
    await utilities.exec(argv, args);
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async function unknown() {
    throw new Error(
      `Unknown command: ${command}. See '${argv.$0} --help' for more information.`,
    );
  }

  await ({ start, stop, exec, ls, prune }[command] ?? unknown)();
})().catch((err) => {
  // This is fixed by https://github.com/nodejs/node/pull/66308. Once this is released in the latest
  // v24 and v26 versions, this can use process.nextTick.
  //
  // setImmediate rather than process.nextTick: a nextTick callback scheduled from a promise
  // continuation that runs after the last macrotask (e.g. an fs operation) is skipped entirely when
  // the event loop turns out to be empty, and the process exits 0 without reporting the error. A
  // scheduled immediate keeps the loop alive, so the throw always happens.
  setImmediate(() => {
    throw err;
  });
});

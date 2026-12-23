import type {
  MongoServerEvents,
  MongoServerOptions,
  SerializedServerProperties,
} from './mongoserver';
import { getKeyFileOption, MongoServer } from './mongoserver';
import { promises as fs } from 'fs';
import { randomBytes } from 'crypto';
import path from 'path';
import { ConnectionString } from 'mongodb-connection-string-url';
import type { DownloadOptions } from '@mongodb-js/mongodb-downloader';
import { downloadMongoDb } from '@mongodb-js/mongodb-downloader';
import type {
  Document,
  MongoClientOptions,
  TagSet,
  WriteConcernSettings,
} from 'mongodb';
import { MongoClient } from 'mongodb';
import {
  sleep,
  range,
  uuid,
  debug,
  jsonClone,
  debugVerbose,
  makeConnectionString,
  safePromiseAll,
  hasPortArg,
  allocatePort,
} from './util';
import { OIDCMockProviderProcess } from './oidc';
import { DockerComposeProject } from './docker-compose';
import { EventEmitter } from 'events';
import assert from 'assert';
import { handleTLSClientKeyOptions } from './tls-helpers';

/**
 * Description of a MongoDB user account that will be created in a test cluster.
 */
export interface MongoDBUserDoc {
  /**
   * SCRAM-SHA-256 username.
   */
  username: string;
  /**
   * SCRAM-SHA-256 password.
   */
  password: string;
  /**
   * Additional metadata for a given user.
   */
  customData?: Document;
  /**
   * Roles to assign to the user.
   */
  roles: ({ role: string; db?: string } | string)[];
  /**
   * Additional fields may be included as per the `createUser` command.
   */
  [key: string]: unknown;
}

/** Describe the individual members of a replica set */
export interface RSMemberOptions {
  /**
   * Tags to assign to the member, in the format expected by the Node.js driver.
   */
  tags?: TagSet;
  /**
   * Priority of the member. If none is specified, one member will be given priority 1
   * and all others priority 0. The mongodb-runner package assumes that the highest priority
   * member will become primary.
   */
  priority?: number;
  /**
   * Additional arguments for the member.
   */
  args?: string[];
  /**
   * Whether the member is an arbiter.
   */
  arbiterOnly?: boolean;
}

/**
 * Shared options for all cluster topologies.
 */
export interface CommonOptions {
  /**
   * Directory where server binaries will be downloaded and stored.
   * Defaults to the `MONGODB_RUNNER_DOWNLOAD_DIR` environment variable if set,
   * otherwise to `tmpDir`.
   */
  downloadDir?: string;
  /**
   * Various options to control the download of MongoDB binaries.
   */
  downloadOptions?: DownloadOptions;

  /**
   * OIDC mock provider command line (e.g. '--port=0' or full path to binary).
   * If provided, an OIDC mock provider will be started alongside the cluster,
   * and the necessary parameters to connect to it will be added to the
   * cluster's mongod/mongos processes.
   */
  oidc?: string;

  /**
   * MongoDB server version to download and use (e.g. '6.0.3', '8.x-enterprise', 'latest-alpha', etc.)
   */
  version?: string;
  /**
   * A direct URL to a MongoDB tarball to download and use. Takes precedence
   * over `version`.
   */
  downloadUrl?: string;
  /**
   * User accounts to create after starting the cluster.
   */
  users?: MongoDBUserDoc[];

  /**
   * Run the cluster with keyfile authentication: a keyfile is generated and
   * given to every mongod and mongos process, which enables authentication
   * on all topologies (a keyfile implies `--auth`). Cannot be combined with
   * a `--keyFile` argument or `--clusterAuthMode`, and not available in
   * docker mode.
   */
  createKeyFile?: boolean;

  /**
   * Whether to automatically add an additional TLS client certificate key file
   * to the cluster nodes based on whether TLS configuration was detected.
   *
   * Adding this is required in order for authentication to work when TLS is enabled.
   */
  tlsAddClientKey?: boolean;

  /**
   * Whether to require an API version for commands.
   */
  requireApiVersion?: number;

  /**
   * Topology of the cluster.
   */
  topology: 'standalone' | 'replset' | 'sharded';

  /**
   * When set, starts a docker compose project providing a DSC
   * backend before spawning any mongod processes, and injects
   * `--setParameter disaggregatedStorageConfig=...` into each one.
   */
  disaggregatedStorage?: DisaggregatedStorageOptions;
}

/**
 * Options specific to replica set clusters.
 */
export type RSOptions = {
  /** Number of arbiters to create (default: 0) */
  arbiters?: number;
  /** Number of secondary nodes to create (default: 2) */
  secondaries?: number;
  /** Explicitly specify replica set members. If set, `arbiters` and `secondaries` will be ignored. */
  rsMembers?: RSMemberOptions[];
};

export type ShardedOptions = {
  /** Arguments to pass to each mongos instance. */
  mongosArgs?: string[][];
  /** Number of shards to create or explicit shard configurations. */
  shards?: number | Partial<MongoClusterOptions>[];
  /**
   * Turn the config server replica set into a config shard (a config server
   * that also holds data) once the cluster is up, by running
   * `transitionFromDedicatedConfigServer` through mongos. Requires MongoDB
   * 8.0 or newer. Only meaningful for the `sharded` topology.
   */
  configShard?: boolean;
};

/** A replica set member of a shard, with its pre-allocated port. */
export interface ShardMemberDescriptor {
  host: string;
  port: number;
  priority: number;
  arbiterOnly: boolean;
}

/** Identifies a shard within a cluster for DSC setup. */
export interface ShardDescriptor {
  /** Zero-based shard index. In a sharded cluster, 0 is the config server. */
  index: number;
  /** True only for the dedicated config server replset in a sharded cluster. */
  isConfigServer: boolean;
  /** The replica set name (absent for standalone topologies). */
  replSetName?: string;
  /**
   * The members of this shard with their pre-allocated ports. With
   * DSC, ports are allocated before the servers start so
   * that the storage configuration can reference them.
   */
  members: ShardMemberDescriptor[];
}

/**
 * Options for DSC support. When provided, mongodb-runner will
 * launch a docker compose project providing the storage backend, then call the
 * supplied hooks before starting mongod processes.
 */
export interface DisaggregatedStorageOptions {
  /** Path to the docker-compose.yml file for the storage backend. */
  composeFile: string;

  /**
   * Environment variables used for variable interpolation in the compose file
   * (e.g. image repository/tag and host port mappings). Merged over the
   * current process environment.
   */
  env?: Record<string, string>;

  /**
   * Value for `--setParameter disaggregatedStorageConfig=...` injected into
   * every mongod, including the config server. Accepts a per-shard function
   * to produce different values per shard (e.g. different bucket names).
   */
  config:
    | string
    | Record<string, unknown>
    | ((shard: ShardDescriptor) => string | Record<string, unknown>);

  /**
   * Called immediately before `docker compose up` runs, once the compose
   * environment is fully built. Use this to release resources that would
   * otherwise prevent the containers from binding (e.g. reserved host ports).
   */
  beforeComposeUp?: () => Promise<void> | void;

  /**
   * Called once after `docker compose up` returns, before any mongod starts.
   * Should poll/retry until the storage layer is ready to accept connections.
   */
  waitForReady?: () => Promise<void>;

  /**
   * Called once per shard before that shard's mongod processes start.
   * Should create any resources (buckets, namespaces, etc.) needed by that shard.
   * For standalone/replset topologies, called once with index=0, isConfigServer=false.
   */
  setupShard?: (shard: ShardDescriptor) => Promise<void>;
}

export type MongoClusterOptions = Pick<
  MongoServerOptions,
  | 'logDir'
  | 'tmpDir'
  | 'args'
  | 'binDir'
  | 'docker'
  | 'internalClientOptions'
  | 'host'
  | 'detached'
  | 'startTimeoutMS'
  | 'firstLogEntryTimeoutMS'
> &
  CommonOptions &
  RSOptions &
  ShardedOptions;

export type MongoClusterEvents = {
  [k in keyof MongoServerEvents]: [serverUUID: string, ...MongoServerEvents[k]];
} & {
  newListener: [keyof MongoClusterEvents];
  removeListener: [keyof MongoClusterEvents];
};

export interface SerializedClusterProperties {
  topology: MongoClusterOptions['topology'];
  replSetName?: string;
  servers: SerializedServerProperties[];
  shards: SerializedClusterProperties[];
  oidcMockProviderProcess?: ReturnType<OIDCMockProviderProcess['serialize']>;
  dockerComposeProject?: ReturnType<DockerComposeProject['serialize']>;
  defaultConnectionOptions: Partial<MongoClientOptions>;
  users: MongoDBUserDoc[];
  /** True when the config server replica set is also a data-bearing shard. */
  configShard?: boolean;
  /** Path to the keyfile used by the cluster, generated or supplied, if any. */
  keyFilePath?: string;
  options?: MongoClusterOptions;
}

// Object keys whose values are credentials and must never be shown in the
// CLI's JSON output. `keyFileContents` is the keyfile used as the `__system`
// password, and `tlsCertificateKeyFilePassword` unlocks a client certificate.
const redactedKeys = new Set([
  'password',
  'pwd',
  'keyFileContents',
  'tlsCertificateKeyFilePassword',
]);

// Secrets can also appear as command-line argument values rather than object
// properties (e.g. `--tlsCertificateKeyFilePassword=...`).
const redactedArgFlags = ['--tlsCertificateKeyFilePassword'];

function redactSecrets<T>(value: T): T {
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (typeof item === 'string') {
        const flag = redactedArgFlags.find((f) => item === f);
        if (flag !== undefined) {
          result.push(`${flag}=<redacted>`);
          i++; // Skip the flag's value.
          continue;
        }
        const prefix = redactedArgFlags.find((f) => item.startsWith(`${f}=`));
        if (prefix !== undefined) {
          result.push(`${prefix}=<redacted>`);
          continue;
        }
      }
      result.push(redactSecrets(item));
    }
    return result as T;
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, val] of Object.entries(value)) {
      if (redactedKeys.has(key)) continue;
      result[key] = redactSecrets(val);
    }
    return result as T;
  }
  return value;
}

/**
 * Produce a credential-free view of a serialized cluster for display. Unlike
 * `serialize()`, whose output is persisted and must round-trip, this drops
 * secrets (keyfile contents, user passwords, TLS certificate passwords)
 * recursively, including copies nested in shards and options.
 */
export function redactSerializedCluster(
  serialized: SerializedClusterProperties,
): SerializedClusterProperties {
  return redactSecrets(serialized);
}

function removePortArg([...args]: string[]): string[] {
  let portArgIndex = -1;
  if ((portArgIndex = args.indexOf('--port')) !== -1) {
    args.splice(portArgIndex, 2);
  } else if (
    (portArgIndex = args.findIndex((arg) => arg.startsWith('--port='))) !== -1
  ) {
    args.splice(portArgIndex, 1);
  }
  return args;
}

/**
 * Return the member that should be treated as the initial primary: the one
 * with the highest priority. On a tie, a member with an unset priority
 * outranks one with an explicitly set priority (and earlier members outrank
 * later ones otherwise).
 *
 * Preferring an unset priority matters because replSetInitiate defaults the
 * initial primary's unset priority to 1: without this rule, for
 * `rsMembers: [{ priority: 0 }, {}]` the explicitly-zero member would win the
 * tie, every member would end up with priority 0, and the server would reject
 * the replica set configuration for having no electable member.
 */
export function findPrimary(
  members: RSMemberOptions[],
): RSMemberOptions | undefined {
  return members.find((m) =>
    members.every((m2) => {
      const priority = m.priority ?? 0;
      const otherPriority = m2.priority ?? 0;
      return (
        priority > otherPriority ||
        (priority === otherPriority &&
          (m.priority === undefined || m2.priority !== undefined))
      );
    }),
  );
}

function processRSMembers(options: MongoClusterOptions): {
  rsMembers: RSMemberOptions[];
  replSetName: string;
} {
  const {
    secondaries = 2,
    arbiters = 0,
    args: [...args] = [],
    rsMembers,
  } = options;

  let replSetName: string;
  if (!args.includes('--replSet')) {
    replSetName = `replSet-${uuid()}`;
    args.push('--replSet', replSetName);
  } else {
    replSetName = args[args.indexOf('--replSet') + 1];
  }

  const primaryArgs: string[] = [...args];
  const secondaryArgs = [...removePortArg(args), '--port', '0'];

  if (rsMembers) {
    const primary = findPrimary(rsMembers);
    return {
      rsMembers: rsMembers.map((m) => ({
        ...m,
        args: [
          ...(m.args ?? []),
          ...(hasPortArg(m.args)
            ? args
            : m === primary
              ? primaryArgs
              : secondaryArgs),
        ],
      })),
      replSetName,
    };
  }

  return {
    rsMembers: [
      { priority: 1, args: primaryArgs },
      ...range(secondaries).map(() => ({ priority: 0, args: secondaryArgs })),
      ...range(arbiters).map(() => ({
        priority: 0,
        arbiterOnly: true,
        args: secondaryArgs,
      })),
    ],
    replSetName,
  };
}

function buildDisaggregatedArgs(
  ds: DisaggregatedStorageOptions,
  shard: ShardDescriptor,
  baseArgs: string[],
): string[] {
  const raw = typeof ds.config === 'function' ? ds.config(shard) : ds.config;
  const value = typeof raw === 'string' ? raw : JSON.stringify(raw);
  return [
    ...baseArgs,
    '--setParameter',
    `disaggregatedStorageConfig=${value}`,
    '--setParameter',
    'disaggregatedStorageEnabled=true',
  ];
}

/** Remove any `--port <n>` / `--port=<n>` argument, flag included. */
function stripPortArg(args: string[]): string[] {
  return removePortArg(args).filter((arg) => arg !== '--port');
}

/** Return the value of a `--port <n>` / `--port=<n>` argument, if any. */
function getPortArg(args: string[] | undefined): number | undefined {
  if (!args) return undefined;
  const splitArgIndex = args.indexOf('--port');
  if (splitArgIndex !== -1) return +args[splitArgIndex + 1] || undefined;
  const arg = args.find((a) => a.startsWith('--port='));
  return arg ? +arg.split('=')[1] || undefined : undefined;
}

function processShardOptions(options: MongoClusterOptions): {
  shards: Partial<MongoClusterOptions>[];
  mongosArgs: string[][];
} {
  const shards: Partial<MongoClusterOptions>[] =
    typeof options.shards === 'number' || !options.shards
      ? range((options.shards ?? 3) + 1).map(
          () => ({}) as Partial<MongoClusterOptions>,
        )
      : options.shards;
  const { mongosArgs = [[]], args: mainArgs = [] } = options;
  return {
    shards: shards.map(({ args = [], ...perShardOpts }, i) => ({
      ...perShardOpts,
      args: [
        ...removePortArg(mainArgs),
        ...args,
        ...(args.includes('--configsvr') || args.includes('--shardsvr')
          ? []
          : i === 0
            ? ['--configsvr']
            : ['--shardsvr']),
      ],
    })),
    mongosArgs: mongosArgs.map((perMongosArgs, i) => [
      ...(i === 0 && !hasPortArg(perMongosArgs)
        ? mainArgs
        : removePortArg(mainArgs)),
      ...perMongosArgs,
    ]),
  };
}

/** Remove the bare `--auth` switch from an argument list. */
function removeAuthArg(args: string[]): string[] {
  return args.filter((arg) => arg !== '--auth');
}

/**
 * All argument lists that apply to the cluster's server processes: the main
 * args plus the per-shard, per-shard-member, per-replset-member, and
 * per-mongos lists, which are merged into the main args before the servers
 * start. Checks that reason about whether a configuration can start must
 * consider all of them: a `--keyFile` or `--clusterAuthMode` in any
 * member's args is as binding as one in the main args. They deliberately
 * err towards "configured": a setting found anywhere exempts a cluster
 * from the runner's own rejections, leaving genuinely broken mixes to the
 * servers' own startup errors.
 */
function nodeArgLists(options: MongoClusterOptions): string[][] {
  const shards = typeof options.shards === 'object' ? options.shards : [];
  const shardMemberArgs = shards.flatMap((shard) =>
    (shard.rsMembers ?? []).map((member) => member.args),
  );
  return [
    options.args,
    ...shards.map((shard) => shard.args),
    ...shardMemberArgs,
    ...(options.rsMembers?.map((member) => member.args) ?? []),
    ...(options.mongosArgs ?? []),
  ].filter((argList): argList is string[] => argList !== undefined);
}

/** True if `--keyFile` is set in any of the cluster's node argument lists. */
function hasKeyFileArg(options: MongoClusterOptions): boolean {
  return nodeArgLists(options).some(
    (argList) => getKeyFileOption(argList) !== undefined,
  );
}

/** True if `--clusterAuthMode` is set in any node argument list. */
function hasClusterAuthModeArg(options: MongoClusterOptions): boolean {
  return nodeArgLists(options).some(
    (argList) =>
      argList.includes('--clusterAuthMode') ||
      argList.some((arg) => arg.startsWith('--clusterAuthMode=')),
  );
}

/**
 * True if any node argument list points its server at a config file. Such a
 * file can supply options the runner cannot see (e.g. `security.keyFile`),
 * so whether a configuration can start has to be left to the server itself.
 */
function hasConfigFileArg(options: MongoClusterOptions): boolean {
  return nodeArgLists(options).some(
    (argList) =>
      argList.includes('--config') ||
      argList.includes('-f') ||
      argList.some((arg) => arg.startsWith('--config=')),
  );
}

/**
 * True if a bare `--auth` switch reaches a process that cannot use it: for
 * sharded clusters, mongos (which has no such option) through the main or
 * per-mongos args; for replica sets, mongod members started without any
 * internal authentication, through the main or per-member args (which
 * `processRSMembers` merges into the member commands). Auth switches
 * confined to mongod nodes of a sharded cluster (per-shard or per-member
 * args) are not covered: paired with a keyfile they are valid, and the
 * runner cannot tell from the args alone whether one is configured.
 */
function hasUnusableAuthArg(options: MongoClusterOptions): boolean {
  if (options.args?.includes('--auth')) return true;
  if (options.topology === 'sharded') {
    return (options.mongosArgs ?? []).some((args) => args.includes('--auth'));
  }
  return (options.rsMembers ?? []).some((member) =>
    member.args?.includes('--auth'),
  );
}

/**
 * With `createKeyFile`, the runner sets up keyfile authentication for the
 * cluster: it generates a keyfile and appends `--keyFile` to the args, from
 * where it propagates to all mongod and mongos processes (a keyfile itself
 * enables authorization). It is the simplest auth mode for replica sets
 * and sharded clusters: mongod refuses to start a replica set member with
 * `--auth` but no keyfile ("security.keyFile is required when
 * authorization is enabled with replica sets"), and mongos has no `--auth`
 * option at all — so for sharded clusters the bare `--auth` switch is
 * dropped, since mongos would reject it and the keyfile already implies it.
 * The option errors out instead when a `--keyFile` or `--clusterAuthMode`
 * is already configured for any cluster node, or in docker mode, where the
 * server processes cannot see host-side file paths.
 *
 * Without the option, args pass through untouched — on a replica set, a
 * supplied `--keyFile`, `--clusterAuthMode` (e.g. x509), or server config
 * file makes `--auth` workable, and the runner cannot see config-file
 * contents — except that `--auth` configurations which cannot start at
 * all are rejected up front with advice on how to run the cluster with
 * authentication instead, rather than failing later with the servers'
 * generic startup errors. On sharded clusters the rejection is
 * unconditional: mongos cannot even parse the `--auth` switch, so it is
 * rejected with a note to remove it, keyfile or not.
 *
 * Only called for top-level clusters: shard sub-clusters inherit the keyfile
 * through the merged parent args and must not generate their own, which the
 * rest of the cluster would not share.
 */
async function handleKeyFileOptions(
  options: MongoClusterOptions,
): Promise<Partial<MongoClusterOptions>> {
  const { createKeyFile, topology, tmpDir, docker } = options;
  const args = [...(options.args ?? [])];
  if (!createKeyFile) {
    // In docker mode the servers' own errors are left alone: a keyfile
    // there has to be supplied through a volume, so the advice differs.
    // Keyfiles, auth modes, or config files configured anywhere in the
    // node args (e.g. per replset member) may make `--auth` valid, so the
    // server decides in those cases.
    if (
      !docker &&
      topology !== 'standalone' &&
      hasUnusableAuthArg(options) &&
      (topology === 'sharded' ||
        (!hasConfigFileArg(options) &&
          !hasKeyFileArg(options) &&
          !hasClusterAuthModeArg(options)))
    ) {
      throw new Error(
        topology === 'sharded' && hasKeyFileArg(options)
          ? '--auth cannot start this cluster: mongos has no --auth option. ' +
              'Remove --auth; --keyFile already enables authorization.'
          : '--auth cannot start this cluster: mongod refuses to start a ' +
              'replica set member with --auth but no keyfile, and mongos has ' +
              'no --auth option at all. Pass --createKeyFile, or supply ' +
              '--keyFile yourself.',
      );
    }
    return {};
  }
  if (docker) {
    throw new Error(
      'createKeyFile is not available in docker mode: the server processes ' +
        'cannot see host-side file paths, so they cannot share a generated ' +
        'keyfile. Supply --keyFile yourself through a docker volume instead.',
    );
  }
  if (hasKeyFileArg(options)) {
    throw new Error(
      'createKeyFile cannot be combined with --keyFile: a keyfile is ' +
        'already configured for the cluster. Remove --keyFile to have one ' +
        'generated, or remove --createKeyFile to use the configured one.',
    );
  }
  if (hasClusterAuthModeArg(options)) {
    throw new Error(
      'createKeyFile conflicts with --clusterAuthMode: cluster authentication ' +
        'is configured explicitly, so no keyfile is generated. Remove ' +
        '--clusterAuthMode, or remove --createKeyFile and supply --keyFile ' +
        'yourself.',
    );
  }
  // mongod accepts keys of 6-1024 characters from the base64 charset and,
  // on non-Windows platforms, rejects keyfiles readable by group or other.
  // The path is resolved because server processes run with the tmpDir as
  // their working directory and would resolve a relative keyfile path
  // against that instead of the runner's own working directory.
  const keyFilePath = path.resolve(tmpDir, `keyfile-${uuid()}`);
  await fs.mkdir(path.dirname(keyFilePath), { recursive: true });
  await fs.writeFile(keyFilePath, randomBytes(64).toString('base64'), {
    mode: 0o600,
  });
  debug('generated keyfile for cluster', { keyFilePath });
  return {
    args: [
      ...(topology === 'sharded' ? removeAuthArg(args) : args),
      '--keyFile',
      keyFilePath,
    ],
    // mongos has no --auth option, so the bare switch is removed from the
    // per-mongos args as well; per-node args for mongods can keep it, since
    // mongod accepts --auth alongside a keyfile.
    mongosArgs:
      topology === 'sharded'
        ? options.mongosArgs?.map(removeAuthArg)
        : options.mongosArgs,
  };
}

export class MongoCluster extends EventEmitter<MongoClusterEvents> {
  private topology: MongoClusterOptions['topology'] = 'standalone';
  private replSetName?: string;
  private servers: MongoServer[] = []; // mongod/mongos
  private shards: MongoCluster[] = []; // replsets
  private oidcMockProviderProcess?: OIDCMockProviderProcess;
  private dockerComposeProject?: DockerComposeProject;
  private defaultConnectionOptions: Partial<MongoClientOptions> = {};
  private users: MongoDBUserDoc[] = [];
  private originalOptions?: MongoClusterOptions;
  /** True when the config server replica set is also a data-bearing shard. */
  private configShard = false;
  /**
   * Credentials of the temporary user used to run the config shard
   * transition on authenticated clusters, kept around so that the cluster
   * users can be created while it exists (the localhost exception closes
   * as soon as any user has been created and does not reopen).
   */
  private transitionUser?: { username: string; password: string };

  private constructor() {
    super();
    // NB: This will not retroactively add listeners to new server instances.
    // This should be fine, as we only pass "fully initialized" clusters to
    // callers, with all child clusters and individual servers already in place.
    this.on('newListener', (name) => {
      if (name === 'newListener' || name === 'removeListener') return;
      if (this.listenerCount(name) === 0) {
        for (const child of this.servers)
          child.on(name, (...args) => this.emit(name, child.id, ...args));
        for (const child of this.shards)
          child.on(name, (...args) => this.emit(name, ...args));
      }
    });
    /* see .start() */
  }

  private static downloadMongoDb(
    tmpdir: string,
    targetVersionSemverSpecifier?: string | undefined,
    options?: DownloadOptions | undefined,
    downloadUrl?: string | undefined,
  ): Promise<string> {
    return downloadMongoDb({
      directory: tmpdir,
      version: targetVersionSemverSpecifier,
      downloadOptions: options,
      useLockfile: true,
      downloadUrl,
    });
  }

  serialize(): SerializedClusterProperties {
    return {
      topology: this.topology,
      replSetName: this.replSetName,
      servers: this.servers.map((srv) => srv.serialize()),
      shards: this.shards.map((shard) => shard.serialize()),
      oidcMockProviderProcess: this.oidcMockProviderProcess?.serialize(),
      dockerComposeProject: this.dockerComposeProject?.serialize(),
      defaultConnectionOptions: jsonClone(this.defaultConnectionOptions ?? {}),
      users: jsonClone(this.users),
      configShard: this.configShard || undefined,
      keyFilePath: getKeyFileOption(this.originalOptions?.args),
      options: this.originalOptions
        ? jsonClone(this.originalOptions)
        : undefined,
    };
  }

  isClosed(): boolean {
    // Return true if and only if there are no running sub-clusters/servers
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    for (const _ of this.children()) return false;
    return true;
  }

  static async deserialize(
    serialized: SerializedClusterProperties,
  ): Promise<MongoCluster> {
    const cluster = new MongoCluster();
    cluster.topology = serialized.topology;
    cluster.replSetName = serialized.replSetName;
    cluster.defaultConnectionOptions = serialized.defaultConnectionOptions;
    cluster.users = serialized.users;
    cluster.configShard = serialized.configShard ?? false;
    cluster.servers = await safePromiseAll(
      serialized.servers.map((srv) => MongoServer.deserialize(srv)),
    );
    cluster.shards = await safePromiseAll(
      serialized.shards.map((shard) => MongoCluster.deserialize(shard)),
    );
    cluster.oidcMockProviderProcess = serialized.oidcMockProviderProcess
      ? OIDCMockProviderProcess.deserialize(serialized.oidcMockProviderProcess)
      : undefined;
    cluster.dockerComposeProject = serialized.dockerComposeProject
      ? DockerComposeProject.deserialize(serialized.dockerComposeProject)
      : undefined;
    cluster.originalOptions = serialized.options;
    return cluster;
  }

  get hostport(): string {
    return this.servers.map((srv) => srv.hostport).join(',');
  }

  get connectionString(): string {
    return makeConnectionString(
      this.hostport,
      this.replSetName,
      this.defaultConnectionOptions,
    );
  }

  get oidcIssuer(): string | undefined {
    return this.oidcMockProviderProcess?.issuer;
  }

  get connectionStringUrl(): ConnectionString {
    return new ConnectionString(this.connectionString);
  }

  get serverVersion(): string {
    return this.servers[0].serverVersion;
  }

  get serverVariant(): 'enterprise' | 'community' {
    return this.servers[0].serverVariant;
  }

  static async start(options: MongoClusterOptions): Promise<MongoCluster> {
    return await MongoCluster._start(options, undefined);
  }

  // Also used when starting the shards of a sharded cluster: shardContext
  // identifies the shard being started, and, if the parent cluster owns a
  // DSC docker compose project, the shards inherit the DSC context from it.
  // The shardContext default below is only applied to top-level (non-shard)
  // clusters, for which it is accurate.
  private static async _start(
    { ...options }: MongoClusterOptions,
    parentClusterContext:
      | {
          disaggregatedStorage?: DisaggregatedStorageOptions;
          shardContext: { index: number; isConfigServer: boolean };
        }
      | undefined,
  ): Promise<MongoCluster> {
    // The caller may hold host-port reservations for the storage backend (see
    // `beforeComposeUp`) from before this call. Capture them up front so they
    // can be released if startup fails before `docker compose up` runs.
    const reservedStorage =
      parentClusterContext?.disaggregatedStorage ??
      options.disaggregatedStorage;

    const cluster = new MongoCluster();
    try {
      if (!parentClusterContext) {
        // Only the top-level cluster decides on keyfile generation: shard
        // sub-clusters inherit the generated keyfile through the merged
        // parent args. This runs inside the try block so that a keyfile
        // rejection reaches the cleanup below, e.g. releasing host ports
        // reserved for the storage backend.
        options = { ...options, ...(await handleKeyFileOptions(options)) };
      }
      options = { ...options, ...(await handleTLSClientKeyOptions(options)) };

      cluster.originalOptions = options;
      cluster.topology = options.topology;
      cluster.users = options.users ?? [];
      cluster.defaultConnectionOptions = { ...options.internalClientOptions };
      if (!options.binDir) {
        options.binDir = await this.downloadMongoDb(
          options.downloadDir ??
            process.env.MONGODB_RUNNER_DOWNLOAD_DIR ??
            options.tmpDir,
          options.version,
          options.downloadOptions,
          options.downloadUrl,
        );
      }

      if (options.oidc !== undefined) {
        cluster.oidcMockProviderProcess = await OIDCMockProviderProcess.start(
          options.oidc || '--port=0',
        );
        const oidcServerConfig = [
          {
            issuer: cluster.oidcMockProviderProcess.issuer,
            audience: cluster.oidcMockProviderProcess.audience,
            authNamePrefix: 'dev',
            clientId: 'cid',
            authorizationClaim: 'groups',
          },
        ];
        delete options.oidc;
        options.args = [
          ...(options.args ?? []),
          '--setParameter',
          `oidcIdentityProviders=${JSON.stringify(oidcServerConfig)}`,
          '--setParameter',
          'authenticationMechanisms=SCRAM-SHA-256,MONGODB-OIDC',
          '--setParameter',
          'enableTestCommands=true',
        ];
      }

      let disaggregatedStorage = parentClusterContext?.disaggregatedStorage;
      if (!disaggregatedStorage && options.disaggregatedStorage) {
        disaggregatedStorage = options.disaggregatedStorage;
        delete options.disaggregatedStorage;
        cluster.dockerComposeProject = await DockerComposeProject.start(
          disaggregatedStorage.composeFile,
          {
            env: disaggregatedStorage.env,
            logDir: options.logDir,
            beforeUp: disaggregatedStorage.beforeComposeUp,
          },
        );
      }

      if (disaggregatedStorage) {
        if (cluster.dockerComposeProject) {
          // Only the compose-owning (top-level) cluster waits for readiness.
          await disaggregatedStorage.waitForReady?.();
        }
        if (options.secondaries === undefined) options.secondaries = 1;
      }
      return await this._startServers(
        cluster,
        options,
        disaggregatedStorage,
        parentClusterContext?.shardContext ?? {
          index: 0,
          isConfigServer: false,
        },
      );
    } catch (err) {
      // Don't leak servers or the compose project if cluster setup fails
      // partway through.
      try {
        await cluster.close();
      } catch {
        /* ignore */
      }
      if (!cluster.dockerComposeProject) {
        // Compose never started, so its `beforeComposeUp` hook (which releases
        // any port reservations held for it) has not run. Release them now.
        try {
          await reservedStorage?.beforeComposeUp?.();
        } catch {
          /* ignore */
        }
      }
      throw err;
    }
  }

  private static async _startServers(
    cluster: MongoCluster,
    options: MongoClusterOptions,
    disaggregatedStorage: DisaggregatedStorageOptions | undefined,
    shardContext: { index: number; isConfigServer: boolean },
  ): Promise<MongoCluster> {
    if (options.topology === 'standalone') {
      if (options.configShard) {
        throw new Error('configShard requires the sharded topology');
      }
      if (disaggregatedStorage) {
        // Pre-allocate the port so the storage configuration can reference it.
        let port = getPortArg(options.args);
        if (!port) {
          port = await allocatePort();
          options.args = [
            ...stripPortArg(options.args ?? []),
            '--port',
            String(port),
          ];
        }
        const descriptor: ShardDescriptor = {
          ...shardContext,
          members: [
            {
              host: options.host ?? '127.0.0.1',
              port,
              priority: 1,
              arbiterOnly: false,
            },
          ],
        };
        await disaggregatedStorage.setupShard?.(descriptor);
        options.args = buildDisaggregatedArgs(
          disaggregatedStorage,
          descriptor,
          options.args ?? [],
        );
      }
      cluster.servers.push(
        await MongoServer.start({
          ...options,
          binary: 'mongod',
        }),
      );
    } else if (options.topology === 'replset') {
      if (options.configShard) {
        throw new Error('configShard requires the sharded topology');
      }
      const { rsMembers, replSetName } = processRSMembers(options);
      if (disaggregatedStorage) {
        // Pre-allocate member ports so the storage configuration (which
        // embeds the replica set config, including member host:ports) can be
        // computed before the servers start.
        const members: ShardMemberDescriptor[] = [];
        for (const member of rsMembers) {
          let port = getPortArg(member.args);
          if (!port) {
            port = await allocatePort();
            member.args = [
              ...stripPortArg(member.args ?? []),
              '--port',
              String(port),
            ];
          }
          members.push({
            host: options.host ?? '127.0.0.1',
            port,
            priority: member.priority ?? 0,
            arbiterOnly: member.arbiterOnly ?? false,
          });
        }
        const descriptor: ShardDescriptor = {
          ...shardContext,
          replSetName,
          members,
        };
        await disaggregatedStorage.setupShard?.(descriptor);
        for (const member of rsMembers) {
          member.args = buildDisaggregatedArgs(
            disaggregatedStorage,
            descriptor,
            member.args ?? [],
          );
        }
      }

      debug('Starting replica set nodes', {
        replSetName,
        secondaries: rsMembers.filter((m) => !m.arbiterOnly).length - 1,
        arbiters: rsMembers.filter((m) => m.arbiterOnly).length,
      });
      const primaryMember = findPrimary(rsMembers);
      assert(primaryMember, 'no primary member found');

      const nodes = await safePromiseAll(
        rsMembers.map(async (member) => {
          const srv = await MongoServer.start({
            ...options,
            args: member.args,
            isArbiter: member.arbiterOnly ?? false,
            binary: 'mongod',
          });
          // Register here so the _start catch, which closes only registered
          // servers, also closes this process if a sibling start fails.
          cluster.servers.push(srv);
          return [srv, member] as const;
        }),
      );
      // The registrations above are in completion order for failure cleanup,
      // so restore rsMembers order once every start succeeds.
      cluster.servers = nodes.map(([srv]) => srv);
      const primaryEntry = nodes.find(([, member]) => member === primaryMember);
      assert(primaryEntry, 'no started server for the primary member');
      const primary = primaryEntry[0];

      await primary.withClient(async (client) => {
        // With DSC, the replica set config is provided to
        // the servers at startup (disaggregatedStorageConfig.replSetConfig)
        // and replSetInitiate is not supported.
        if (!disaggregatedStorage) {
          debug('Running rs.initiate');
          const rsConf = {
            _id: replSetName,
            configsvr: rsMembers.some((m) => m.args?.includes('--configsvr')),
            members: nodes.map(([srv, member], i) => {
              return {
                _id: i,
                host: srv.hostport,
                arbiterOnly: member.arbiterOnly ?? false,
                priority: member.priority ?? (member === primaryMember ? 1 : 0),
                tags: member.tags || {},
              };
            }),
          };
          debugVerbose('replSetInitiate:', rsConf);
          await client.db('admin').command({
            replSetInitiate: rsConf,
          });
        }

        for (let i = 0; i < 60; i++) {
          const status = await client.db('admin').command({
            replSetGetStatus: 1,
          });
          if (
            status.members.some((member: any) => member.stateStr === 'PRIMARY')
          ) {
            debug(
              'rs.status indicated primary for replset',
              status.set,
              status.members,
            );
            cluster.replSetName = status.set;
            break;
          }
          debug('rs.status did not include primary, waiting...');
          await sleep(1000);
        }
      });
    } else if (options.topology === 'sharded') {
      const { shards, mongosArgs } = processShardOptions(options);
      debug('starting config server and shard servers', shards);
      const allShards = await safePromiseAll(
        shards.map(async (s, i) => {
          const isConfigServer = s.args?.includes('--configsvr') ?? false;
          // The per-shard DSC setup (setupShard, config
          // injection) happens inside the recursive replset start, where the
          // member ports are known.
          const shardCluster = await MongoCluster._start(
            {
              ...options,
              ...s,
              topology: 'replset',
              requireApiVersion: undefined,
              users: isConfigServer ? undefined : options.users,
              configShard: undefined,
            },
            {
              disaggregatedStorage,
              shardContext: { index: i, isConfigServer },
            },
          );
          // Register here so the _start catch, which closes only registered
          // children, also closes this cluster if a sibling start fails.
          cluster.shards.push(shardCluster);
          return [shardCluster, isConfigServer] as const;
        }),
      );
      const configsvr = allShards.find(([, isConfig]) => isConfig)![0];
      const shardsvrs = allShards
        .filter(([, isConfig]) => !isConfig)
        .map(([shard]) => shard);
      // The registrations above are in completion order for failure cleanup,
      // so restore configsvr-first order once every start succeeds.
      cluster.shards = [configsvr, ...shardsvrs];

      const mongosServers: MongoServer[] = await safePromiseAll(
        mongosArgs.map(async (args) => {
          debug('starting mongos');
          const mongos = await MongoServer.start({
            ...options,
            binary: 'mongos',
            args: [
              ...args,
              '--configdb',
              `${configsvr.replSetName!}/${configsvr.hostport}`,
            ],
          });
          // Register here so the _start catch, which closes only registered
          // servers, also closes this process if a sibling start fails.
          cluster.servers.push(mongos);
          return mongos;
        }),
      );
      // The registrations above are in completion order for failure cleanup,
      // so restore mongosArgs order once every start succeeds.
      cluster.servers = mongosServers;
      const mongos = mongosServers[0];
      await mongos.withClient(async (client) => {
        for (const shard of shardsvrs) {
          const shardSpec = `${shard.replSetName!}/${shard.hostport}`;
          debug('adding shard', shardSpec);
          await client.db('admin').command({
            addShard: shardSpec,
          });
        }
        debug('added shards');
      });
      if (options.configShard) {
        debug('transitioning the config server to a config shard');
        // The localhost exception (which covers addShard above) does not
        // permit this command, so when the cluster enforces authentication,
        // create a temporary privileged user through the localhost exception
        // and run the transition (and the readiness poll) as that user.
        // `__system` cannot be used here because mongos only accepts it with
        // enableTestCommands.
        const runTransition = async (client: MongoClient): Promise<void> => {
          try {
            await client.db('admin').command({
              transitionFromDedicatedConfigServer: 1,
            });
          } catch (err) {
            throw new Error(
              `Failed to turn the config server into a config shard (requires MongoDB 8.0 or newer): ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
          // The command returns before the transition has finished; wait
          // until the config server shows up as a shard so that the
          // cluster is fully usable when start() returns.
          const deadline = Date.now() + 60_000;
          // eslint-disable-next-line no-constant-condition
          while (true) {
            const { shards: currentShards } = await client.db('admin').command({
              listShards: 1,
              // Bound each poll by the remaining time budget so that a
              // stalled mongos cannot hang start() indefinitely.
              maxTimeMS: Math.max(1, deadline - Date.now()),
            });
            if (currentShards.some((s: any) => s._id === 'config')) break;
            if (Date.now() >= deadline) {
              throw new Error(
                'Timed out waiting for transitionFromDedicatedConfigServer to complete',
              );
            }
            await sleep(1000);
          }
        };
        const needsCredentials =
          mongos.keyFileContents !== undefined || mongos.isAuth;
        if (!needsCredentials) {
          await mongos.withClient(runTransition, { timeoutMS: 60_000 });
        } else {
          // Creating the temporary user closes the localhost exception,
          // and it does not reopen once the user is dropped again, so the
          // user is kept until the cluster's own users have been created
          // (see addAuthIfNeeded / dropTransitionUserIfNeeded).
          if (!options.users?.length) {
            throw new Error(
              'configShard requires at least one user to be configured on clusters that enforce authentication: ' +
                'the temporary user created for the transition closes the localhost exception, ' +
                'and dropping it again would leave the cluster with no users and no way to authenticate',
            );
          }
          cluster.transitionUser = {
            username: `runner-config-shard-${uuid()}`,
            password: uuid(),
          };
          const { username, password } = cluster.transitionUser;
          await mongos.withClient(async (client) => {
            await client.db('admin').command({
              createUser: username,
              pwd: password,
              roles: ['root'],
              // User management commands can only use w:1 or w:majority
              writeConcern: { w: 'majority', j: true, wtimeout: 0 },
            });
          });
          try {
            await mongos.withClient(runTransition, {
              auth: { username, password },
              timeoutMS: 60_000,
            });
          } catch (err) {
            // Best effort: remove the temporary user again on failure so
            // that it does not linger with root privileges.
            await mongos
              .withClient(
                async (client) => {
                  await client.db('admin').command({ dropUser: username });
                },
                { auth: { username, password } },
              )
              .catch(() => undefined);
            cluster.transitionUser = undefined;
            throw err;
          }
        }
        cluster.configShard = true;
        debug('config server transitioned to a config shard');
      }
    }

    await cluster.addAuthIfNeeded();
    await cluster.dropTransitionUserIfNeeded();
    await cluster.addRequireApiVersionIfNeeded(options);
    try {
      await cluster.assertAllServersHaveInsertedLocalMetadata();
    } catch (err) {
      // Allow connection errors if automatic tls client key addition is disabled
      // since that option implies to users that they are taking responsibility for
      // ensuring that the correct runner instance is used for managing processes.
      // Similarly, adding TLS client keys automatically in Docker may not be
      // reliably possible due to filesystem path differences.
      if (options.tlsAddClientKey !== false && !options.docker) throw err;
    }
    return cluster;
  }

  private *children(): Iterable<MongoServer | MongoCluster> {
    yield* this.servers;
    yield* this.shards;
  }

  private *allServers(): Iterable<MongoServer> {
    for (const child of this.servers) yield child;
    for (const shard of this.shards) yield* shard.allServers();
  }

  async assertAllServersHaveInsertedLocalMetadata(): Promise<void> {
    await safePromiseAll(
      [...this.allServers()].map(
        async (server) => await server.assertHasInsertedLocalMetadata(),
      ),
    );
  }

  async addRequireApiVersionIfNeeded({
    ...options
  }: MongoClusterOptions): Promise<void> {
    // Set up requireApiVersion if requested.
    if (options.requireApiVersion === undefined) {
      return;
    }
    if (options.topology === 'replset') {
      throw new Error(
        'requireApiVersion is not supported for replica sets, see SERVER-97010',
      );
    }
    await safePromiseAll(
      [...this.servers].map(
        async (child) =>
          await child.withClient(async (client) => {
            const admin = client.db('admin');
            await admin.command({ setParameter: 1, requireApiVersion: true });
          }),
      ),
    );
    await this.updateDefaultConnectionOptions({
      serverApi: String(options.requireApiVersion) as '1',
    });
  }

  async addAuthIfNeeded(): Promise<void> {
    if (!this.users?.length) return;
    // Sleep to give time for a possible replset election to settle.
    await sleep(1000);
    // On authenticated config-shard clusters, the localhost exception has
    // been closed by the temporary transition user, so create the real
    // users as that user instead.
    const clientOptions: MongoClientOptions = this.transitionUser
      ? { auth: { ...this.transitionUser } }
      : {};
    await this.withClient(async (client) => {
      const admin = client.db('admin');
      for (const user of this.users) {
        const { username, password, ...rest } = user;
        debug('adding new user', { username, ...rest }, this.connectionString);
        await admin.command({
          createUser: username,
          pwd: password,
          // User management commands can only use w:1 or w:majority
          // https://github.com/mongodb/mongo/blob/4b65e1c663042d6c2e879ab20ba4b3c22439997a/src/mongo/db/global_catalog/sharding_catalog_client_impl.cpp#L1112-L1113
          writeConcern: { w: 'majority', j: true, wtimeout: 0 },
          ...rest,
        });
      }
    }, clientOptions);
    await this.updateDefaultConnectionOptions({
      auth: this.users[0],
    });
  }

  /**
   * Remove the temporary user used for the config shard transition, if one
   * was created. Must run after addAuthIfNeeded, since the temporary user
   * is what allows creating the cluster's own users on authenticated
   * clusters.
   */
  async dropTransitionUserIfNeeded(): Promise<void> {
    if (!this.transitionUser) return;
    const { username, password } = this.transitionUser;
    const mongos = this.servers.find((srv) => srv.isMongos);
    if (!mongos) {
      throw new Error(
        'Cannot drop the temporary config shard transition user: no mongos found',
      );
    }
    await mongos.withClient(
      async (client) => {
        await client.db('admin').command({ dropUser: username });
      },
      { auth: { username, password } },
    );
    this.transitionUser = undefined;
    debug('dropped the temporary config shard transition user', username);
  }

  async updateDefaultConnectionOptions(
    options: Partial<MongoClientOptions>,
  ): Promise<void> {
    await safePromiseAll(
      [...this.children()].map(async (child) =>
        child.updateDefaultConnectionOptions(options),
      ),
    );
    this.defaultConnectionOptions = {
      ...this.defaultConnectionOptions,
      ...options,
    };
  }

  async close(): Promise<void> {
    await safePromiseAll(
      [...this.children(), this.oidcMockProviderProcess].map((closable) =>
        closable?.close(),
      ),
    );
    await this.dockerComposeProject?.close();
    this.servers = [];
    this.shards = [];
  }

  async withClient<Fn extends (client: MongoClient) => any>(
    fn: Fn,
    clientOptions: MongoClientOptions = {},
  ): Promise<ReturnType<Fn>> {
    const client = await MongoClient.connect(this.connectionString, {
      ...this.getFullWriteConcernOptions(),
      ...this.defaultConnectionOptions,
      ...clientOptions,
    });
    try {
      return await fn(client);
    } finally {
      await client.close(true);
    }
  }

  ref(): void {
    for (const child of this.children()) child.ref();
  }

  unref(): void {
    for (const child of this.children()) child.unref();
  }

  // Return maximal write concern options based on topology
  getFullWriteConcernOptions(): { writeConcern?: WriteConcernSettings } {
    switch (this.topology) {
      case 'standalone':
        return {};
      case 'replset':
        return {
          writeConcern: {
            w: this.servers.filter((s) => !s.isArbiter).length,
            j: true,
          },
        };
      case 'sharded':
        return {
          writeConcern: {
            w: Math.min(
              ...this.shards
                .map((s) => s.getFullWriteConcernOptions().writeConcern?.w)
                .filter((w) => typeof w === 'number'),
            ),
            j: true,
          },
        };
      default:
        throw new Error(
          `Not implemented for topology ${this.topology as string}`,
        );
    }
  }
}

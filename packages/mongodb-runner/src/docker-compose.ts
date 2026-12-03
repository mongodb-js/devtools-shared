import { spawn } from 'child_process';
import { once } from 'events';
import { promises as fs } from 'fs';
import path from 'path';
import { debug, sleep, uuid } from './util';

/** Strip any characters that are not safe to use in a filename. */
export function sanitizeForFilename(value: string): string {
  return value.replace(/[^-_a-zA-Z0-9.]/g, '');
}

export interface DockerComposeProjectOptions {
  /**
   * Environment variables used for variable interpolation in the compose file.
   * Merged over the current process environment.
   */
  env?: Record<string, string>;
  /**
   * Compose project name (passed as `docker compose -p <name>`). Defaults to a
   * generated unique name so multiple projects from the same compose file can
   * coexist.
   */
  projectName?: string;
  /**
   * If set, the logs of all containers in the project are continuously
   * streamed (`docker compose logs --follow`) to a file in this directory
   * for the lifetime of the project. Streaming starts as soon as the project
   * is up, so the logs are preserved even if the current process dies before
   * the project is torn down, and are unaffected by Docker log rotation.
   */
  logDir?: string;
  /**
   * Called once, before the first `docker compose up` attempt, after the
   * project name is resolved. Use this to release resources that would
   * otherwise prevent the containers from binding (e.g. reserved host ports).
   */
  beforeUp?: () => Promise<void> | void;
  /**
   * How many times to try `docker compose up` before giving up. A failed `up`
   * is often transient (e.g. an image pull timing out), and the images pulled
   * so far stay in the local cache, so retrying is cheap. Each failed attempt
   * is followed by `docker compose down --volumes` on the project, so a
   * `projectName` that is already in use is taken down. Defaults to 3.
   */
  upAttempts?: number;
  /**
   * How long to wait between `docker compose up` attempts, in milliseconds.
   * Defaults to 15000.
   */
  upRetryIntervalMs?: number;
}

function dockerComposeArgs(
  composeFile: string,
  projectName: string,
  args: string[],
): string[] {
  return ['compose', '-f', composeFile, '-p', projectName, ...args];
}

async function runDockerCompose(
  composeFile: string,
  projectName: string,
  env: Record<string, string> | undefined,
  args: string[],
): Promise<{ code: number | null; stderr: string }> {
  const proc = spawn(
    'docker',
    dockerComposeArgs(composeFile, projectName, args),
    {
      stdio: ['inherit', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    },
  );
  await once(proc, 'spawn');
  debug('docker compose: spawned', { pid: proc.pid, args });
  let stderr = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk: string) => {
    stderr += chunk;
    for (const line of chunk.split('\n')) {
      if (line.trim()) debug('docker compose stderr:', line);
    }
  });
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk: string) => {
    for (const line of chunk.split('\n')) {
      if (line.trim()) debug('docker compose stdout:', line);
    }
  });
  const [code] = await once(proc, 'exit');
  debug('docker compose: exited', { code });
  return { code: code as number | null, stderr };
}

/**
 * Start a detached `docker compose logs --follow` process whose output is
 * redirected directly to a file, so it keeps streaming (and survives) even if
 * the current process exits.
 */
async function startLogFollower(
  composeFile: string,
  projectName: string,
  env: Record<string, string> | undefined,
  logDir: string,
): Promise<{ pid: number | undefined; logFile: string }> {
  await fs.mkdir(logDir, { recursive: true });
  const logFile = path.join(
    logDir,
    `docker-compose-${sanitizeForFilename(projectName)}.log`,
  );
  const handle = await fs.open(logFile, 'a');
  try {
    const proc = spawn(
      'docker',
      dockerComposeArgs(composeFile, projectName, [
        'logs',
        '--follow',
        '--no-color',
        '--timestamps',
      ]),
      {
        // Output goes straight to the file descriptor; no pumping through
        // this process, so the follower is fully independent of it.
        stdio: ['ignore', handle.fd, handle.fd],
        env: { ...process.env, ...env },
        detached: true,
      },
    );
    await once(proc, 'spawn');
    proc.unref();
    debug('started docker compose log follower', {
      pid: proc.pid,
      logFile,
    });
    return { pid: proc.pid, logFile };
  } finally {
    await handle.close(); // the child process holds its own copy
  }
}

export class DockerComposeProject {
  private constructor(
    private readonly composeFile: string,
    private readonly projectName: string,
    private readonly env?: Record<string, string>,
    private readonly logDir?: string,
    private readonly logFollowerPid?: number,
  ) {}

  static async start(
    composeFile: string,
    options: DockerComposeProjectOptions = {},
  ): Promise<DockerComposeProject> {
    const projectName =
      options.projectName ??
      options.env?.COMPOSE_PROJECT_NAME ??
      `mongodb-runner-${uuid()}`;
    debug('starting docker compose project', { composeFile, projectName });
    if (options.beforeUp) {
      await options.beforeUp();
    }
    const upAttempts = Math.max(1, Math.floor(options.upAttempts ?? 3) || 1);
    const upRetryIntervalMs = options.upRetryIntervalMs ?? 15_000;
    for (let attempt = 1; ; attempt++) {
      const { code, stderr } = await runDockerCompose(
        composeFile,
        projectName,
        options.env,
        ['up', '-d'],
      );
      if (code === 0) break;
      const upError = new Error(
        `docker compose up failed with exit code ${String(code)}: ${stderr}`,
      );
      // An `up` that got past the image pulls can leave containers running,
      // so take the project down before retrying, or before giving up so the
      // caller does not leak them. If that fails, retrying could leave two
      // copies of the project running at once, so give up.
      if (options.logDir) {
        // The log follower only starts after a successful `up`, so snapshot
        // the logs of any containers this attempt started before `down`
        // removes them.
        try {
          await new DockerComposeProject(
            composeFile,
            projectName,
            options.env,
          ).dumpLogs(options.logDir);
        } catch (err) {
          debug('failed to dump docker compose logs after failed up', err);
        }
      }
      const down = await runDockerCompose(
        composeFile,
        projectName,
        options.env,
        ['down', '--volumes'],
      );
      if (down.code !== 0) {
        debug('docker compose down after failed up failed', {
          code: String(down.code),
          stderr: down.stderr,
        });
        throw upError;
      }
      if (attempt >= upAttempts) throw upError;
      debug('docker compose up failed; retrying', {
        attempt,
        upAttempts,
        code: String(code),
      });
      await sleep(upRetryIntervalMs);
    }
    debug('docker compose project started');
    let logFollowerPid: number | undefined;
    if (options.logDir) {
      try {
        ({ pid: logFollowerPid } = await startLogFollower(
          composeFile,
          projectName,
          options.env,
          options.logDir,
        ));
      } catch (err) {
        debug('failed to start docker compose log follower', err);
      }
    }
    return new DockerComposeProject(
      composeFile,
      projectName,
      options.env,
      options.logDir,
      logFollowerPid,
    );
  }

  /**
   * Write a snapshot of the logs of all containers in the project (including
   * stopped ones) to a file in `logDir`. Returns the path of the written file.
   */
  async dumpLogs(logDir: string): Promise<string> {
    await fs.mkdir(logDir, { recursive: true });
    const outFile = path.join(
      logDir,
      `docker-compose-${sanitizeForFilename(
        this.projectName,
      )}-${sanitizeForFilename(new Date().toISOString())}.log`,
    );
    debug('dumping docker compose logs', { outFile });
    const handle = await fs.open(outFile, 'w');
    try {
      const proc = spawn(
        'docker',
        dockerComposeArgs(this.composeFile, this.projectName, [
          'logs',
          '--no-color',
          '--timestamps',
        ]),
        {
          stdio: ['ignore', handle.fd, handle.fd],
          env: { ...process.env, ...this.env },
        },
      );
      await once(proc, 'spawn');
      const [code] = await once(proc, 'exit');
      debug('dumped docker compose logs', { outFile, code });
    } finally {
      await handle.close();
    }
    return outFile;
  }

  private isLogFollowerRunning(): boolean {
    if (this.logFollowerPid === undefined) return false;
    try {
      process.kill(this.logFollowerPid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    debug('stopping docker compose project', {
      composeFile: this.composeFile,
      projectName: this.projectName,
    });
    // If the log follower died (or was never started) while the project kept
    // running, fall back to a one-off snapshot before teardown destroys the
    // container logs.
    if (this.logDir && !this.isLogFollowerRunning()) {
      try {
        await this.dumpLogs(this.logDir);
      } catch (err) {
        debug('failed to dump docker compose logs', err);
      }
    }
    const { code, stderr } = await runDockerCompose(
      this.composeFile,
      this.projectName,
      this.env,
      ['down', '--volumes'],
    );
    if (code !== 0) {
      debug('docker compose down failed', { code: String(code), stderr });
    }
    // The follower exits by itself once all containers are removed; the kill
    // is a fallback so we never leak the process.
    if (this.logFollowerPid !== undefined) {
      try {
        process.kill(this.logFollowerPid);
      } catch {
        /* already exited */
      }
    }
    debug('docker compose project stopped');
  }

  serialize(): unknown {
    return {
      composeFile: this.composeFile,
      projectName: this.projectName,
      env: this.env,
      logDir: this.logDir,
      logFollowerPid: this.logFollowerPid,
    };
  }

  static deserialize(serialized: any): DockerComposeProject {
    return new DockerComposeProject(
      serialized.composeFile,
      serialized.projectName,
      serialized.env,
      serialized.logDir,
      serialized.logFollowerPid,
    );
  }
}

/* eslint-disable no-console */
import fetch from 'node-fetch';
import * as tar from 'tar';
import { createHash } from 'crypto';
import { promisify } from 'util';
import { promises as fs, createWriteStream } from 'fs';
import path from 'path';
import decompress from '@xhmikosr/decompress';
import { pipeline, Transform, type Readable } from 'stream';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import getDownloadURL from '@mongodb-js/mongodb-artifact-url';
import type {
  Options as DownloadOptions,
  DownloadArtifactInfo,
} from '@mongodb-js/mongodb-artifact-url';
import createDebug from 'debug';
import { withLock } from './with-lock';

const debug = createDebug('mongodb-downloader');

const BYTES_PER_MB = 1024 * 1024;

/** Abort a download if no response/data is received for this long. */
const STALL_TIMEOUT_MS = 60_000;
/** How many times a failed or stalled download is attempted in total. */
const MAX_DOWNLOAD_ATTEMPTS = 3;

type DownloadStream = {
  body: Readable;
  totalBytes: number | null;
};

export type { DownloadOptions };

export type DownloadResult = DownloadArtifactInfo & {
  downloadedBinDir: string;
};

/**
 * Result of a download from a direct URL (`downloadUrl`). Since no download
 * URL lookup is performed, only the URL itself is known; the other artifact
 * metadata fields are unavailable.
 */
export type DownloadUrlResult = Partial<DownloadArtifactInfo> & {
  url: string;
  downloadedBinDir: string;
};

export type MongoDBDownloaderOptions = {
  /** The directory to download the artifacts to. */
  directory: string;
  /** The semantic version specifier for the target version. */
  version?: string;
  /** Whether to use a lockfile for preventing concurrent downloads of the same version. */
  useLockfile: boolean;
  /** The options to pass to the download URL lookup. */
  downloadOptions?: DownloadOptions;
  /**
   * A direct URL to a MongoDB tarball to download. If set, no download URL
   * lookup is performed: `version` is ignored, and of `downloadOptions`,
   * only `platform` and `crypt_shared` are consulted (they determine the
   * archive extraction layout). The result contains no artifact metadata
   * beyond the URL itself (see `DownloadUrlResult`).
   */
  downloadUrl?: string;
};

export class MongoDBDownloader {
  downloadMongoDbWithVersionInfo(
    options: MongoDBDownloaderOptions & { downloadUrl: string },
  ): Promise<DownloadUrlResult>;
  downloadMongoDbWithVersionInfo(
    options: MongoDBDownloaderOptions & { downloadUrl?: undefined },
  ): Promise<DownloadResult>;
  downloadMongoDbWithVersionInfo(
    options: MongoDBDownloaderOptions,
  ): Promise<DownloadResult | DownloadUrlResult>;
  async downloadMongoDbWithVersionInfo({
    downloadOptions = {},
    version = '*',
    directory,
    useLockfile,
    downloadUrl,
  }: MongoDBDownloaderOptions): Promise<DownloadResult | DownloadUrlResult> {
    await fs.mkdir(directory, { recursive: true });
    const isWindows = ['win32', 'windows'].includes(
      downloadOptions.platform ?? process.platform,
    );
    const isCryptLibrary = !!downloadOptions.crypt_shared;
    let isEnterprise = downloadOptions.enterprise ?? false;
    let versionName = version;

    if (/-enterprise$/.test(version)) {
      isEnterprise = true;
      version = version.replace(/-enterprise$/, '');
      versionName = versionName.replace(/-enterprise$/, '');
    }

    if (versionName !== 'latest-alpha') {
      versionName = versionName + (isEnterprise ? '-enterprise' : '-community');
    }

    const downloadTarget = downloadUrl
      ? path.resolve(
          directory,
          `mongodb-custom-${createHash('sha256')
            .update(downloadUrl)
            .digest('hex')
            .slice(0, 16)}`,
        )
      : path.resolve(
          directory,
          `mongodb-${process.platform}-${process.env.DISTRO_ID || 'none'}-${
            process.arch
          }-${versionName}`.replace(/[^a-zA-Z0-9_-]/g, ''),
        );
    const bindir = path.resolve(
      downloadTarget,
      isCryptLibrary && !isWindows ? 'lib' : 'bin',
    );

    return (async () => {
      const artifactInfoFile = path.join(bindir, '.artifact_info');

      // Check if already downloaded before acquiring lock
      const currentDownloadedFile = await this.getCurrentDownloadedFile({
        bindir,
        artifactInfoFile,
      });
      if (currentDownloadedFile) {
        debug(`Skipping download because ${downloadTarget} exists`);
        return currentDownloadedFile;
      }

      // Acquire the lock and perform download
      return await (useLockfile ? withLock : withoutLock)(
        downloadTarget,
        async () => {
          // Check again inside lock in case another process downloaded it
          const downloadedFile = await this.getCurrentDownloadedFile({
            bindir,
            artifactInfoFile,
          });
          if (downloadedFile) {
            debug(
              `Skipping download because ${downloadTarget} exists after waiting on lock`,
            );
            return downloadedFile;
          }

          await fs.mkdir(downloadTarget, { recursive: true });
          const artifactInfo: DownloadArtifactInfo | { url: string } =
            downloadUrl
              ? { url: downloadUrl }
              : await this.lookupDownloadUrl({
                  targetVersion: version,
                  enterprise: isEnterprise,
                  options: downloadOptions,
                });
          const { url } = artifactInfo;
          debug(`Downloading ${url} into ${downloadTarget}...`);

          // Retry inside the lock: a stalled attempt is aborted by the stall
          // timeout, so the lock is never held indefinitely.
          for (let attempt = 1; ; attempt++) {
            try {
              await this.downloadAndExtract({
                url,
                downloadTarget,
                isCryptLibrary,
                bindir,
              });
              break;
            } catch (err) {
              if (attempt >= MAX_DOWNLOAD_ATTEMPTS) throw err;
              debug(
                `Download attempt ${attempt}/${MAX_DOWNLOAD_ATTEMPTS} failed, retrying`,
                err,
              );
              // Discard partial extraction before trying again
              await fs.rm(downloadTarget, { recursive: true, force: true });
              await fs.mkdir(downloadTarget, { recursive: true });
            }
          }
          await fs.writeFile(artifactInfoFile, JSON.stringify(artifactInfo));
          debug(`Download complete`, bindir);
          return { ...artifactInfo, downloadedBinDir: bindir };
        },
      );
    })();
  }

  static HWM = 1024 * 1024;

  private async downloadAndExtract({
    withExtraStripDepth = 0,
    downloadTarget,
    isCryptLibrary,
    bindir,
    url,
  }: {
    withExtraStripDepth?: number;
    downloadTarget: string;
    isCryptLibrary: boolean;
    bindir: string;
    url: string;
  }): Promise<void> {
    const { body, totalBytes } = await this.openDownloadStream(url);
    const totalMB = totalBytes ? (totalBytes / BYTES_PER_MB).toFixed(1) : null;
    debug(`Download started`, { url, totalMB });
    let downloadedBytes = 0;
    let lastProgressLog = Date.now();
    // Destroy the stream if no data arrives for STALL_TIMEOUT_MS
    let stallTimer: NodeJS.Timeout | undefined;
    const resetStallTimer = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        body.destroy(
          new Error(
            `Download of ${url} stalled: no data received for ${
              STALL_TIMEOUT_MS / 1000
            }s`,
          ),
        );
      }, STALL_TIMEOUT_MS);
    };
    resetStallTimer();
    const progress = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        resetStallTimer();
        downloadedBytes += chunk.length;
        if (Date.now() - lastProgressLog >= 3000) {
          lastProgressLog = Date.now();
          const downloadedMB = (downloadedBytes / BYTES_PER_MB).toFixed(1);
          debug(
            `Downloading: ${downloadedMB}MB${totalMB ? ` / ${totalMB}MB` : ''}`,
          );
        }
        callback(null, chunk);
      },
    });
    const isTarball = /\.tgz$|\.tar(\.[^.]+)?$/.exec(url);
    const filename = path.join(
      downloadTarget,
      path.basename(new URL(url).pathname),
    );
    try {
      await promisify(pipeline)(
        body,
        progress,
        // the server's tarballs can contain hard links, which the (unmaintained?)
        // `download` package is unable to handle (https://github.com/kevva/decompress/issues/93)
        isTarball
          ? tar.x({ cwd: downloadTarget, strip: isCryptLibrary ? 0 : 1 })
          : createWriteStream(filename, {
              highWaterMark: MongoDBDownloader.HWM,
            }),
      );
    } finally {
      clearTimeout(stallTimer);
    }
    if (!isTarball) {
      debug(`Written file ${url} to ${filename}, extracting...`);
      await decompress(filename, downloadTarget, {
        strip: isCryptLibrary ? 0 : 1,
        filter: (file) => path.extname(file.path) !== '.pdb', // Windows .pdb files are huge and useless
      });
    }

    try {
      await fs.stat(bindir); // Make sure it exists.
    } catch (err) {
      if (withExtraStripDepth === 0 && url.includes('macos')) {
        // The server team changed how macos release artifacts are packed
        // and added a `./` prefix to paths in the tarball,
        // which seems like it shouldn't change anything but does
        // in fact require an increased path strip depth.
        // eslint-disable-next-line no-console
        console.info('Retry due to miscalculated --strip-components depth');
        return await this.downloadAndExtract({
          withExtraStripDepth: 1,
          url,
          downloadTarget,
          isCryptLibrary,
          bindir,
        });
      }
      throw err;
    }
  }

  private async openDownloadStream(url: string): Promise<DownloadStream> {
    const parsedUrl = new URL(url);
    return parsedUrl.protocol === 's3:'
      ? await this.openS3DownloadStream(parsedUrl)
      : await this.openHttpDownloadStream(url);
  }

  private async openHttpDownloadStream(url: string): Promise<DownloadStream> {
    // Time out waiting for the response headers; body stalls are handled by
    // the watchdog in downloadAndExtract.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STALL_TIMEOUT_MS);
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetch(url, {
        highWaterMark: MongoDBDownloader.HWM,
        signal: controller.signal,
      } as Parameters<typeof fetch>[1]);
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error(
          `Failed to download ${url}: no response within ${
            STALL_TIMEOUT_MS / 1000
          }s`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      throw new Error(
        `Failed to download ${url}: ${response.status} ${response.statusText}`,
      );
    }
    const contentLength = response.headers.get('content-length');
    return {
      body: response.body as Readable,
      totalBytes: contentLength ? +contentLength : null,
    };
  }

  private async openS3DownloadStream(url: URL): Promise<DownloadStream> {
    const client = new S3Client({});
    try {
      const response = await client.send(
        new GetObjectCommand({
          Bucket: url.hostname,
          Key: decodeURIComponent(url.pathname.replace(/^\//, '')),
        }),
      );
      if (!response.Body) {
        throw new Error(`Failed to download ${url.href}: empty response body`);
      }
      return {
        body: response.Body as Readable,
        totalBytes: response.ContentLength ?? null,
      };
    } catch (err) {
      throw translateS3Error(err);
    }
  }

  private async lookupDownloadUrl({
    targetVersion,
    enterprise,
    options,
  }: {
    targetVersion: string;
    enterprise: boolean;
    options: DownloadOptions;
  }): Promise<DownloadArtifactInfo> {
    return await getDownloadURL({
      version: targetVersion,
      enterprise,
      ...options,
    });
  }

  private async getCurrentDownloadedFile({
    bindir,
    artifactInfoFile,
  }: {
    bindir: string;
    artifactInfoFile: string;
  }): Promise<DownloadResult | DownloadUrlResult | undefined> {
    try {
      await fs.stat(artifactInfoFile);
      return {
        ...JSON.parse(await fs.readFile(artifactInfoFile, 'utf8')),
        downloadedBinDir: bindir,
      };
    } catch {
      /* ignore - file doesn't exist, proceed with download */
    }
  }
}

function translateS3Error(err: unknown): Error {
  if (err instanceof Error && err.name === 'CredentialsProviderError') {
    return new Error(
      'Unable to download from s3://: no AWS credentials were found, so access to the private bucket is not possible. Configure credentials through the environment or a shared AWS config file.',
    );
  }
  if (err instanceof Error && err.message === 'Region is missing') {
    return new Error(
      'Unable to download from s3://: no AWS region configured. Set the AWS_REGION environment variable or configure a region in your AWS config.',
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}

/** Runs the callback without a lock, using same interface as `withLock` */
async function withoutLock<T>(
  bindir: string,
  callback: () => Promise<T>,
): Promise<T> {
  return await callback();
}

const downloader = new MongoDBDownloader();

/** Download mongod + mongos with version info and return version info and the path to a directory containing them. */
export function downloadMongoDbWithVersionInfo(
  options: MongoDBDownloaderOptions & { downloadUrl: string },
): Promise<DownloadUrlResult>;
export function downloadMongoDbWithVersionInfo(
  options: MongoDBDownloaderOptions & { downloadUrl?: undefined },
): Promise<DownloadResult>;
export function downloadMongoDbWithVersionInfo(
  options: MongoDBDownloaderOptions,
): Promise<DownloadResult | DownloadUrlResult>;
export async function downloadMongoDbWithVersionInfo(
  options: MongoDBDownloaderOptions,
): Promise<DownloadResult | DownloadUrlResult> {
  return await downloader.downloadMongoDbWithVersionInfo(options);
}
/** Download mongod + mongos and return the path to a directory containing them. */
export async function downloadMongoDb(
  options: MongoDBDownloaderOptions,
): Promise<string> {
  return (await downloader.downloadMongoDbWithVersionInfo(options))
    .downloadedBinDir;
}

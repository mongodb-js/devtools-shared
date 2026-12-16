import { expect } from 'chai';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { Readable } from 'stream';
import { gunzipSync } from 'zlib';
import sinon from 'sinon';
import { S3Client } from '@aws-sdk/client-s3';
import { MongoDBDownloader } from '.';

describe('MongoDBDownloader', function () {
  this.timeout(60_000);

  let directory: string;
  let testDownloader: MongoDBDownloader;
  let downloadAndExtractStub: sinon.SinonStub;
  let lookupDownloadUrlStub: sinon.SinonStub;

  beforeEach(async function () {
    directory = path.join(
      os.tmpdir(),
      `download-integration-tests-${Date.now()}`,
    );
    await fs.mkdir(directory, { recursive: true });

    // Create a test instance of the downloader
    testDownloader = new MongoDBDownloader();

    // Mock the downloadAndExtract method to avoid actual downloads
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    downloadAndExtractStub = sinon
      .stub(testDownloader as any, 'downloadAndExtract')
      .callsFake(async (...args: any[]) => {
        // Create the bindir and a fake mongod executable
        const params = args[0] as {
          bindir: string;
          url: string;
          downloadTarget: string;
          isCryptLibrary: boolean;
        };
        await fs.mkdir(params.bindir, { recursive: true });
        await fs.writeFile(
          path.join(params.bindir, 'mongod'),
          '#!/bin/bash\necho "This is a mock mongod"',
        );
      });

    // Mock the lookupDownloadUrl method to avoid network calls
    lookupDownloadUrlStub = sinon
      .stub(testDownloader as any, 'lookupDownloadUrl')
      .resolves({
        version: '8.2.0',
        url: 'https://example.com/mongodb-8.2.0.tgz',
        name: 'mongodb-8.2.0',
      });
  });
  const version = '8.2.0';

  afterEach(async function () {
    // Restore stubs
    downloadAndExtractStub.restore();
    lookupDownloadUrlStub.restore();

    try {
      await fs.rm(directory, { recursive: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('without lockfile', function () {
    it('should download multiple times in parallel', async function () {
      const results = await Promise.all([
        testDownloader.downloadMongoDbWithVersionInfo({
          directory,
          version,
          useLockfile: false,
        }),
        testDownloader.downloadMongoDbWithVersionInfo({
          directory,
          version,
          useLockfile: false,
        }),
        testDownloader.downloadMongoDbWithVersionInfo({
          directory,
          version,
          useLockfile: false,
        }),
      ]);
      expect(results[0].version).to.equal(version);
      expect(results[0].downloadedBinDir).to.be.a('string');

      expect(downloadAndExtractStub).to.have.callCount(3);
    });

    it('should skip download if already completed sequentially', async function () {
      const result = await testDownloader.downloadMongoDbWithVersionInfo({
        directory,
        version,
        useLockfile: false,
      });

      const result2 = await testDownloader.downloadMongoDbWithVersionInfo({
        directory,
        version,
        useLockfile: false,
      });
      expect(result2.version).to.equal(version);
      expect(result2.downloadedBinDir).to.equal(result.downloadedBinDir);

      expect(downloadAndExtractStub).to.have.been.calledOnce;
    });

    it('should handle different versions independently', async function () {
      const version2 = '8.1.0';

      // Update stub to return different version info for the second call
      lookupDownloadUrlStub.onSecondCall().resolves({
        version: '8.1.0',
        url: 'https://example.com/mongodb-8.1.0.tgz',
        name: 'mongodb-8.1.0',
      });

      // Download different versions
      const [result1, result2] = await Promise.all([
        testDownloader.downloadMongoDbWithVersionInfo({
          directory,
          version,
          useLockfile: false,
        }),
        testDownloader.downloadMongoDbWithVersionInfo({
          directory,
          version: version2,
          useLockfile: false,
        }),
      ]);

      expect(result1.version).to.not.equal(result2.version);
      expect(result1.downloadedBinDir).to.not.equal(result2.downloadedBinDir);

      // Verify both downloaded directories exist and contain mongod
      expect(await fs.stat(result1.downloadedBinDir)).to.be.ok;
      expect(await fs.stat(path.join(result1.downloadedBinDir, 'mongod'))).to.be
        .ok;
      expect(await fs.stat(result2.downloadedBinDir)).to.be.ok;
      expect(await fs.stat(path.join(result2.downloadedBinDir, 'mongod'))).to.be
        .ok;

      // Verify downloadAndExtract was called twice (once for each version)
      expect(downloadAndExtractStub).to.have.been.calledTwice;
    });
  });

  describe('with lockfile', function () {
    it('should prevent concurrent downloads of the same version', async function () {
      const results = await Promise.all([
        testDownloader.downloadMongoDbWithVersionInfo({
          directory,
          version,
          useLockfile: true,
        }),
        testDownloader.downloadMongoDbWithVersionInfo({
          directory,
          version,
          useLockfile: true,
        }),
        testDownloader.downloadMongoDbWithVersionInfo({
          directory,
          version,
          useLockfile: true,
        }),
      ]);

      // All results should be identical
      expect(results[0].version).to.equal(version);
      expect(results[1].version).to.equal(version);
      expect(results[2].version).to.equal(version);

      expect(results[0].downloadedBinDir).to.equal(results[1].downloadedBinDir);
      expect(results[1].downloadedBinDir).to.equal(results[2].downloadedBinDir);

      // Verify the downloaded directory exists and contains mongod
      expect(await fs.stat(results[0].downloadedBinDir)).to.be.ok;
      expect(await fs.stat(path.join(results[0].downloadedBinDir, 'mongod'))).to
        .be.ok;

      // Verify downloadAndExtract was called only once despite 3 concurrent requests
      expect(downloadAndExtractStub).to.have.been.calledOnce;
    });

    it('should wait for existing download to complete', async function () {
      // First, download MongoDB normally
      const result = await testDownloader.downloadMongoDbWithVersionInfo({
        directory,
        version,
        useLockfile: true,
      });

      expect(result.version).to.equal(version);
      expect(result.downloadedBinDir).to.be.a('string');

      // Verify the downloaded directory exists and contains mongod
      expect(await fs.stat(result.downloadedBinDir)).to.be.ok;
      expect(await fs.stat(path.join(result.downloadedBinDir, 'mongod'))).to.be
        .ok;

      // Verify downloadAndExtract was called once
      expect(downloadAndExtractStub).to.have.been.calledOnce;
    });

    it('should skip download if already completed', async function () {
      // First download
      const result1 = await testDownloader.downloadMongoDbWithVersionInfo({
        directory,
        version,
        useLockfile: true,
      });

      // Second download should use cached result
      const result2 = await testDownloader.downloadMongoDbWithVersionInfo({
        directory,
        version,
        useLockfile: true,
      });

      expect(result1.version).to.equal(version);
      expect(result2.version).to.equal(version);

      // Verify the downloaded directory exists and contains mongod
      expect(await fs.stat(result1.downloadedBinDir)).to.be.ok;
      expect(await fs.stat(path.join(result1.downloadedBinDir, 'mongod'))).to.be
        .ok;

      // Verify downloadAndExtract was called only once, not twice
      expect(downloadAndExtractStub).to.have.been.calledOnce;
    });

    it('should handle different versions independently', async function () {
      const version2 = '8.1.0';

      // Update stub to return different version info for the second call
      lookupDownloadUrlStub.onSecondCall().resolves({
        version: '8.1.0',
        url: 'https://example.com/mongodb-8.1.0.tgz',
        name: 'mongodb-8.1.0',
      });

      // Download different versions
      const [result1, result2] = await Promise.all([
        testDownloader.downloadMongoDbWithVersionInfo({
          directory,
          version,
          useLockfile: true,
        }),
        testDownloader.downloadMongoDbWithVersionInfo({
          directory,
          version: version2,
          useLockfile: true,
        }),
      ]);

      expect(result1.version).to.not.equal(result2.version);
      expect(result1.downloadedBinDir).to.not.equal(result2.downloadedBinDir);

      // Verify both downloaded directories exist and contain mongod
      expect(await fs.stat(result1.downloadedBinDir)).to.be.ok;
      expect(await fs.stat(path.join(result1.downloadedBinDir, 'mongod'))).to.be
        .ok;
      expect(await fs.stat(result2.downloadedBinDir)).to.be.ok;
      expect(await fs.stat(path.join(result2.downloadedBinDir, 'mongod'))).to.be
        .ok;

      // Verify downloadAndExtract was called twice (once for each version)
      expect(downloadAndExtractStub).to.have.been.calledTwice;
    });
  });

  describe('version name', function () {
    for (const {
      version,
      enterprise,
      expectedVersion,
      expectedVersionName,
      expectedEnterpriseFlag,
    } of [
      {
        version: '8.1.0',
        enterprise: undefined,
        expectedVersion: '8.1.0',
        expectedVersionName: '8.1.0-community',
        expectedEnterpriseFlag: false,
      },
      {
        version: '8.1.0',
        enterprise: false,
        expectedVersion: '8.1.0',
        expectedVersionName: '8.1.0-community',
        expectedEnterpriseFlag: false,
      },
      {
        version: '8.1.0',
        enterprise: true,
        expectedVersion: '8.1.0',
        expectedVersionName: '8.1.0-enterprise',
        expectedEnterpriseFlag: true,
      },
      {
        version: '8.1.0-enterprise',
        enterprise: undefined,
        expectedVersion: '8.1.0',
        expectedVersionName: '8.1.0-enterprise',
        expectedEnterpriseFlag: true,
      },
      {
        version: '8.1.0-enterprise',
        enterprise: false,
        expectedVersion: '8.1.0',
        expectedVersionName: '8.1.0-enterprise',
        expectedEnterpriseFlag: true,
      },
      {
        version: '8.1.0-enterprise',
        enterprise: true,
        expectedVersion: '8.1.0',
        expectedVersionName: '8.1.0-enterprise',
        expectedEnterpriseFlag: true,
      },
      {
        version: 'latest-alpha',
        enterprise: undefined,
        expectedVersion: 'latest-alpha',
        expectedVersionName: 'latest-alpha',
        expectedEnterpriseFlag: false,
      },
      {
        version: 'latest-alpha',
        enterprise: true,
        expectedVersion: 'latest-alpha',
        expectedVersionName: 'latest-alpha',
        expectedEnterpriseFlag: true,
      },
      {
        version: '7.0.5',
        enterprise: false,
        expectedVersion: '7.0.5',
        expectedVersionName: '7.0.5-community',
        expectedEnterpriseFlag: false,
      },
      {
        version: '8.1.0-rc0',
        enterprise: false,
        expectedVersion: '8.1.0-rc0',
        expectedVersionName: '8.1.0-rc0-community',
        expectedEnterpriseFlag: false,
      },
    ]) {
      it(`should resolve correct version for ${version} with enterprise=${String(enterprise)}`, async function () {
        lookupDownloadUrlStub.resetHistory();

        const opts: {
          directory: string;
          version: string;
          useLockfile: boolean;
          downloadOptions?: { enterprise: boolean };
        } = {
          directory,
          version,
          useLockfile: false,
        };

        if (enterprise !== undefined) {
          opts.downloadOptions = { enterprise: enterprise };
        }

        const result =
          await testDownloader.downloadMongoDbWithVersionInfo(opts);

        // Verify lookup call
        expect(lookupDownloadUrlStub).to.have.been.calledOnce;

        const callArgs = lookupDownloadUrlStub.firstCall.args[0];
        expect(callArgs.targetVersion).to.equal(expectedVersion);
        expect(callArgs.enterprise).to.equal(expectedEnterpriseFlag);

        // Verify path contains expected string
        expect(result.downloadedBinDir).to.include(
          expectedVersionName.replaceAll('.', ''),
        );
      });
    }
  });

  describe('zip extraction', function () {
    const archive = Buffer.from(
      'UEsDBBQAAAAIAEdhTl0H0hEgCAAAAAYAAAAWAAAAbW9uZ29kYi9iaW4vbW9uZ29kLmV4ZcvNz0vPTwEA' +
        'UEsDBBQAAAAIAEdhTl2FTYPfCQAAAAcAAAAWAAAAbW9uZ29kYi9iaW4vbW9uZ29kLnBkYiuuzE3KzykG' +
        'AFBLAwQUAAAACABHYU5dmw3x+gcAAAAFAAAAFgAAAGJpbi9tb25nb19jcnlwdF92MS5kbGxLLqosKAEA' +
        'UEsBAhQDFAAAAAgAR2FOXQfSESAIAAAABgAAABYAAAAAAAAAAAAAAIABAAAAAG1vbmdvZGIvYmluL21v' +
        'bmdvZC5leGVQSwECFAMUAAAACABHYU5dhU2D3wkAAAAHAAAAFgAAAAAAAAAAAAAAgAE8AAAAbW9uZ29k' +
        'Yi9iaW4vbW9uZ29kLnBkYlBLAQIUAxQAAAAIAEdhTl2bDfH6BwAAAAUAAAAWAAAAAAAAAAAAAACAAXkA' +
        'AABiaW4vbW9uZ29fY3J5cHRfdjEuZGxsUEsFBgAAAAADAAMAzAAAALQAAAAAAA==',
      'base64',
    );

    for (const isCryptLibrary of [false, true]) {
      it(`extracts ${isCryptLibrary ? 'crypt libraries without stripping' : 'server binaries with stripping and without debug symbols'}`, async function () {
        downloadAndExtractStub.restore();
        const streamStub = sinon
          .stub(
            testDownloader as unknown as {
              openDownloadStream: (url: string) => Promise<{
                body: Readable;
                totalBytes: number;
              }>;
            },
            'openDownloadStream',
          )
          .resolves({
            body: Readable.from(archive),
            totalBytes: archive.length,
          });

        try {
          const result = await testDownloader.downloadMongoDbWithVersionInfo({
            directory,
            useLockfile: false,
            downloadUrl: 'https://example.com/mongodb.zip',
            downloadOptions: {
              platform: 'win32',
              crypt_shared: isCryptLibrary,
            },
          });
          const binary = isCryptLibrary ? 'mongo_crypt_v1.dll' : 'mongod.exe';
          expect(
            await fs.readFile(
              path.join(result.downloadedBinDir, binary),
              'utf8',
            ),
          ).to.equal(isCryptLibrary ? 'crypt' : 'mongod');
          expect(await fs.readdir(result.downloadedBinDir)).to.have.members([
            '.artifact_info',
            binary,
          ]);
        } finally {
          streamStub.restore();
        }
      });
    }
  });

  describe('tarball extraction', function () {
    // mongodb/bin/mongod, mongodb/bin/mongos (hard link to mongod),
    // lib/mongo_crypt_v1.so; built with bsdtar --format ustar
    const archive = Buffer.from(
      'H4sIAMK/IWsAA+2WWw6CMBBFu5SuQKfTxyyHiCaGRMAAmrh7eWhiaiISaA1xzk/hh5lyuB3ysjiW' +
        'h3QrAgIAZK3s1hZ/HW6U1Qq0JgKUoMBZFNKGbOrJpW52VdvK3Of4m1sJ+cN/mhXBvoHp/pVB9h+F' +
        'V//D9fI12vfhjPnk33n+0aERcraTb2D/QZwz6+At//XyNcbz75//DjUJqWIcTn+e/1MW9t+vY/L8' +
        'ByLSPP9j0Pnvo5Xsq9u5Sa5qU5cL1xjPv/Xyr5GI538Meuu/boJhGIaJzh19GzUVABQAAA==',
      'base64',
    );

    for (const isCryptLibrary of [false, true]) {
      it(`extracts ${isCryptLibrary ? 'crypt libraries without stripping' : 'server binaries with stripping and hard links'}`, async function () {
        downloadAndExtractStub.restore();
        const streamStub = sinon
          .stub(
            testDownloader as unknown as {
              openDownloadStream: (url: string) => Promise<{
                body: Readable;
                totalBytes: number;
              }>;
            },
            'openDownloadStream',
          )
          .resolves({
            body: Readable.from(archive),
            totalBytes: archive.length,
          });

        try {
          const result = await testDownloader.downloadMongoDbWithVersionInfo({
            directory,
            useLockfile: false,
            downloadUrl: 'https://example.com/mongodb.tgz',
            downloadOptions: {
              platform: 'linux',
              crypt_shared: isCryptLibrary,
            },
          });
          const { downloadedBinDir } = result;
          if (isCryptLibrary) {
            expect(path.basename(downloadedBinDir)).to.equal('lib');
            expect(
              await fs.readFile(
                path.join(downloadedBinDir, 'mongo_crypt_v1.so'),
                'utf8',
              ),
            ).to.equal('crypt');
            expect(await fs.readdir(downloadedBinDir)).to.have.members([
              '.artifact_info',
              'mongo_crypt_v1.so',
            ]);
          } else {
            expect(path.basename(downloadedBinDir)).to.equal('bin');
            for (const binary of ['mongod', 'mongos']) {
              expect(
                await fs.readFile(path.join(downloadedBinDir, binary), 'utf8'),
              ).to.equal('mongod');
            }
            expect(await fs.readdir(downloadedBinDir)).to.have.members([
              '.artifact_info',
              'mongod',
              'mongos',
            ]);
          }
        } finally {
          streamStub.restore();
        }
      });
    }

    it('fails when the download stream errors part way', async function () {
      downloadAndExtractStub.restore();
      // Deliver the first chunk, then fail like a dropped connection would
      let sentFirstChunk = false;
      const body = new Readable({
        read() {
          if (sentFirstChunk) {
            this.destroy(new Error('connection reset'));
          } else {
            sentFirstChunk = true;
            this.push(archive.subarray(0, 32));
          }
        },
      });
      const streamStub = sinon
        .stub(
          testDownloader as unknown as {
            openDownloadStream: (url: string) => Promise<{
              body: Readable;
              totalBytes: number;
            }>;
          },
          'openDownloadStream',
        )
        .resolves({ body, totalBytes: archive.length });

      try {
        const error = await testDownloader
          .downloadMongoDbWithVersionInfo({
            directory,
            useLockfile: false,
            downloadUrl: 'https://example.com/mongodb.tgz',
            downloadOptions: { platform: 'linux' },
          })
          .catch((err: Error) => err);
        expect(error).to.be.instanceOf(Error);
        expect((error as Error).message).to.equal('connection reset');
      } finally {
        streamStub.restore();
      }
    });

    it('stops the download once the archive has been extracted', async function () {
      downloadAndExtractStub.restore();
      // A tar archive followed by data that never ends: tar stops at the
      // end-of-archive marker, so the download must be destroyed, not drained.
      const tarArchive = gunzipSync(archive);
      let sentArchive = false;
      const body = new Readable({
        read() {
          if (sentArchive) {
            this.push(Buffer.alloc(64 * 1024));
          } else {
            sentArchive = true;
            this.push(tarArchive);
          }
        },
      });
      const streamStub = sinon
        .stub(
          testDownloader as unknown as {
            openDownloadStream: (url: string) => Promise<{
              body: Readable;
              totalBytes: number | null;
            }>;
          },
          'openDownloadStream',
        )
        .resolves({ body, totalBytes: null });

      try {
        const result = await testDownloader.downloadMongoDbWithVersionInfo({
          directory,
          useLockfile: false,
          downloadUrl: 'https://example.com/mongodb.tar',
          downloadOptions: { platform: 'linux' },
        });
        expect(
          await fs.readFile(
            path.join(result.downloadedBinDir, 'mongod'),
            'utf8',
          ),
        ).to.equal('mongod');
        expect(body.destroyed).to.equal(true);
      } finally {
        streamStub.restore();
      }
    });
  });

  describe('unsupported archives', function () {
    it('rejects a download URL with an unknown archive extension', async function () {
      downloadAndExtractStub.restore();
      const body = Readable.from([Buffer.from('not an archive')]);
      const streamStub = sinon
        .stub(
          testDownloader as unknown as {
            openDownloadStream: (url: string) => Promise<{
              body: Readable;
              totalBytes: number;
            }>;
          },
          'openDownloadStream',
        )
        .resolves({ body, totalBytes: 14 });

      try {
        const error = await testDownloader
          .downloadMongoDbWithVersionInfo({
            directory,
            useLockfile: false,
            downloadUrl: 'https://example.com/mongodb.7z',
            downloadOptions: { platform: 'linux' },
          })
          .catch((err: Error) => err);
        expect((error as Error).message).to.equal(
          'Unsupported archive format: https://example.com/mongodb.7z',
        );
        expect(body.destroyed).to.equal(true);
      } finally {
        streamStub.restore();
      }
    });
  });

  describe('s3 downloads', function () {
    const s3Url =
      's3://origin-mongodb-server-latest/server-latest/mongodb-mongo-master-nightly/mongodb-linux-x86_64-enterprise-ubuntu2204-latest.tgz';
    const awsEnvKeys = [
      'AWS_REGION',
      'AWS_DEFAULT_REGION',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
      'AWS_EC2_METADATA_DISABLED',
      'AWS_SHARED_CREDENTIALS_FILE',
      'AWS_CONFIG_FILE',
      'AWS_PROFILE',
      'AWS_DEFAULT_PROFILE',
    ] as const;
    let savedEnv: Record<string, string | undefined>;

    type OpenDownloadStream = (url: string) => Promise<{
      body: Readable;
      totalBytes: number | null;
    }>;

    function openDownloadStream(url: string): Promise<{
      body: Readable;
      totalBytes: number | null;
    }> {
      return (
        testDownloader as unknown as {
          openDownloadStream: OpenDownloadStream;
        }
      ).openDownloadStream(url);
    }

    async function captureError(
      promise: Promise<unknown>,
    ): Promise<Error | undefined> {
      try {
        await promise;
      } catch (err) {
        return err as Error;
      }
      return undefined;
    }

    function disableLocalAwsConfig(): void {
      process.env.AWS_EC2_METADATA_DISABLED = 'true';
      process.env.AWS_SHARED_CREDENTIALS_FILE = path.join(
        directory,
        'missing-credentials',
      );
      process.env.AWS_CONFIG_FILE = path.join(directory, 'missing-config');
    }

    beforeEach(function () {
      savedEnv = {};
      for (const key of awsEnvKeys) {
        savedEnv[key] = process.env[key];
        delete process.env[key];
      }
    });

    afterEach(function () {
      for (const key of awsEnvKeys) {
        const value = savedEnv[key];
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    });

    it('fails with an actionable message when credentials are absent', async function () {
      process.env.AWS_REGION = 'us-east-1';
      disableLocalAwsConfig();

      const error = await captureError(openDownloadStream(s3Url));

      expect(error?.message).to.match(/credentials/i);
      expect(error?.message).to.match(/access/i);
    });

    it('fails with an actionable message when the region is absent', async function () {
      process.env.AWS_ACCESS_KEY_ID = 'access-key-id';
      process.env.AWS_SECRET_ACCESS_KEY = 'secret-access-key';
      disableLocalAwsConfig();

      const error = await captureError(openDownloadStream(s3Url));

      expect(error?.message).to.match(/region/i);
    });

    it('propagates non-credential errors unchanged', async function () {
      const accessDenied = new Error('Access Denied');
      accessDenied.name = 'AccessDenied';
      const sendStub = sinon.stub(
        S3Client.prototype,
        'send',
      ) as sinon.SinonStub;
      sendStub.rejects(accessDenied);

      try {
        const error = await captureError(openDownloadStream(s3Url));

        expect(error).to.equal(accessDenied);
      } finally {
        sendStub.restore();
      }
    });

    it('downloads using the bucket and key from the s3 URL', async function () {
      const body = Readable.from('tarball');
      const sendStub = sinon.stub(
        S3Client.prototype,
        'send',
      ) as sinon.SinonStub;
      sendStub.resolves({ Body: body, ContentLength: 7 });

      try {
        const result = await openDownloadStream(s3Url);

        expect(sendStub).to.have.been.calledOnce;
        const command = sendStub.firstCall.args[0] as {
          input: { Bucket: string; Key: string };
        };
        expect(command.input.Bucket).to.equal('origin-mongodb-server-latest');
        expect(command.input.Key).to.equal(
          'server-latest/mongodb-mongo-master-nightly/mongodb-linux-x86_64-enterprise-ubuntu2204-latest.tgz',
        );
        expect(result.body).to.equal(body);
        expect(result.totalBytes).to.equal(7);
      } finally {
        sendStub.restore();
      }
    });
  });
});

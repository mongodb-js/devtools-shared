import yauzl from 'yauzl';
import { createWriteStream, promises as fs } from 'fs';
import path from 'path';
import type { Readable } from 'stream';
import { pipeline } from 'stream/promises';

export type ExtractZipOptions = {
  /** Number of leading path segments to remove from each entry. */
  strip: number;
  /** Return false to skip an entry. Receives the path after stripping. */
  filter?: (entryPath: string) => boolean;
};

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/**
 * Extracts a zip archive from disk into `outDir`, one entry at a time.
 *
 * Unlike @xhmikosr/decompress, which reads the whole archive into memory and
 * inflates every entry into a buffer before filtering, this streams each entry
 * straight to disk, and entries rejected by `filter` are never inflated. This
 * matters for the Windows server zips (~1GB compressed, several GB of .pdb
 * debug symbols uncompressed), which otherwise exhaust memory on CI hosts.
 */
export async function extractZip(
  zipPath: string,
  outDir: string,
  { strip, filter }: ExtractZipOptions,
): Promise<void> {
  const root = path.resolve(outDir);
  const zipfile = await openZip(zipPath);
  try {
    for (
      let entry = await nextEntry(zipfile);
      entry;
      entry = await nextEntry(zipfile)
    ) {
      const isDirectory = entry.fileName.endsWith('/');
      const segments = entry.fileName
        .split('/')
        .filter((segment) => segment !== '' && segment !== '.')
        .slice(strip);
      if (segments.length === 0) continue;
      if (filter && !filter(segments.join('/'))) continue;

      // yauzl already rejects absolute and `..` paths; this is a second guard.
      const dest = path.resolve(root, ...segments);
      if (!dest.startsWith(root + path.sep)) {
        throw new Error(
          `Refusing to extract ${entry.fileName} outside of ${root}`,
        );
      }

      if (isDirectory) {
        await fs.mkdir(dest, { recursive: true });
        continue;
      }

      const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
      if ((mode & S_IFMT) === S_IFLNK) {
        throw new Error(`Unsupported symlink entry in zip: ${entry.fileName}`);
      }

      await fs.mkdir(path.dirname(dest), { recursive: true });
      await pipeline(
        await openEntryStream(zipfile, entry),
        // Never honor setuid/setgid/sticky bits from an archive
        createWriteStream(dest, { mode: mode & 0o777 || 0o644 }),
      );
    }
  } finally {
    zipfile.close();
  }
}

function openZip(zipPath: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      zipPath,
      { lazyEntries: true, autoClose: false },
      (err, zipfile) => {
        if (err || !zipfile) {
          reject(err ?? new Error(`Failed to open zip file ${zipPath}`));
        } else {
          resolve(zipfile);
        }
      },
    );
  });
}

function nextEntry(zipfile: yauzl.ZipFile): Promise<yauzl.Entry | null> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      zipfile.off('entry', onEntry);
      zipfile.off('end', onEnd);
      zipfile.off('error', onError);
    };
    const onEntry = (entry: yauzl.Entry) => {
      cleanup();
      resolve(entry);
    };
    const onEnd = () => {
      cleanup();
      resolve(null);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    zipfile.on('entry', onEntry);
    zipfile.on('end', onEnd);
    zipfile.on('error', onError);
    zipfile.readEntry();
  });
}

function openEntryStream(
  zipfile: yauzl.ZipFile,
  entry: yauzl.Entry,
): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(
          err ?? new Error(`Failed to read ${entry.fileName} from zip file`),
        );
      } else {
        resolve(stream);
      }
    });
  });
}

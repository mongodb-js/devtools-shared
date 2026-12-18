import type { WriteStream } from 'fs';
import { createWriteStream } from 'fs';
import { StringWriter } from './utils';
import path from 'path';
import * as fs from 'fs/promises';
import {
  CORE_SCHEMA,
  binaryTag,
  defineScalarTag,
  defineSequenceTag,
  load,
  mergeTag,
  omapTag,
  pairsTag,
  setTag,
  timestampTag,
  type LoadOptions,
} from 'js-yaml';
import * as bson from 'bson';
import { once } from 'events';

export type YamlFiles = ReturnType<GeneratorBase['listSourceYAMLFiles']>;

class BsonDate extends Date {
  constructor(value: string | number | Date) {
    if (typeof value === 'string') {
      const number = Number(value);
      if (!Number.isNaN(number)) {
        value = number;
      }
    }
    super(value);
  }

  toString(): string {
    if (this.getTime() === 0) {
      return '0';
    }

    return this.toISOString();
  }
}

export abstract class GeneratorBase {
  private outputBuffer: StringWriter | undefined;
  private outputStream?: WriteStream;

  public static loadOptions: LoadOptions = {
    // Equivalent to js-yaml v4's DEFAULT_SCHEMA.
    schema: CORE_SCHEMA.withTags(
      mergeTag,
      binaryTag,
      omapTag,
      pairsTag,
      setTag,
      // BsonDate is a Date subclass, so restrict the default timestamp tag to plain Dates.
      {
        ...timestampTag,
        identify: (data: unknown) =>
          data instanceof Date && !(data instanceof BsonDate),
      },
      defineScalarTag('!bson_utcdatetime', {
        resolve(data: string) {
          return new BsonDate(data);
        },
        identify: (data) => data instanceof BsonDate,
        represent(data: unknown) {
          if (data instanceof BsonDate) {
            return data.toString();
          }
          throw new Error(
            `Expected Date, but got ${(data as object).constructor.name}`,
          );
        },
      }),
      defineScalarTag('!bson_objectId', {
        resolve(data: string) {
          return bson.ObjectId.createFromHexString(data);
        },
        identify(data) {
          return data instanceof bson.ObjectId;
        },
        represent(data: unknown) {
          if (data instanceof bson.ObjectId) {
            return data.toHexString();
          }

          throw new Error(
            `Expected bson.ObjectId, but got ${(data as object).constructor.name}`,
          );
        },
      }),
      defineScalarTag('!bson_uuid', {
        resolve(data: string) {
          return bson.UUID.createFromHexString(data);
        },
        identify(data) {
          return data instanceof bson.UUID;
        },
        represent(data: unknown) {
          if (data instanceof bson.UUID) {
            return data.toHexString();
          }

          throw new Error(
            `Expected bson.UUID, but got ${(data as object).constructor.name}`,
          );
        },
      }),
      defineScalarTag('!bson_regex', {
        resolve(data: string) {
          return new bson.BSONRegExp(data);
        },
        identify(data) {
          return data instanceof bson.BSONRegExp && !data.options;
        },
        represent(data: unknown) {
          if (data instanceof bson.BSONRegExp) {
            return data.pattern;
          }

          throw new Error(
            `Expected bson.BSONRegExp, but got ${(data as object).constructor.name}`,
          );
        },
      }),
      defineSequenceTag<unknown[], bson.BSONRegExp>('!bson_regex', {
        create: () => [],
        addItem(items, item) {
          items.push(item);
        },
        finalize([data, flags]) {
          return new bson.BSONRegExp(data as string, flags as string);
        },
        identify(data) {
          return data instanceof bson.BSONRegExp && !!data.options;
        },
        represent(data: unknown) {
          if (data instanceof bson.BSONRegExp) {
            return [data.pattern, data.options];
          }

          throw new Error(
            `Expected bson.BSONRegExp, but got ${(data as object).constructor.name}`,
          );
        },
      }),
      defineScalarTag('!bson_binary', {
        resolve(data: string) {
          return bson.Binary.createFromBase64(data);
        },
        identify(data) {
          return data instanceof bson.Binary;
        },
        represent(data: unknown) {
          if (data instanceof bson.Binary) {
            return data.toString('base64');
          }

          throw new Error(
            `Expected bson.Binary, but got ${(data as object).constructor.name}`,
          );
        },
      }),
      defineScalarTag('!bson_decimal128', {
        resolve(data: string) {
          return bson.Decimal128.fromString(data);
        },
        identify(data) {
          return data instanceof bson.Decimal128;
        },
        represent(data: unknown) {
          if (data instanceof bson.Decimal128) {
            return data.toString();
          }

          throw new Error(
            `Expected bson.Decimal128, but got ${(data as object).constructor.name}`,
          );
        },
      }),
      defineScalarTag('!bson_int64', {
        resolve(data: string) {
          return bson.Long.fromString(data);
        },
        identify(data) {
          return data instanceof bson.Long;
        },
        represent(data: unknown) {
          if (data instanceof bson.Long) {
            return data.toString();
          }

          throw new Error(
            `Expected bson.Long, but got ${(data as object).constructor.name}`,
          );
        },
      }),
    ),
  };

  protected configDir = path.join(
    __dirname,
    '..',
    'mql-specifications',
    'definitions',
  );

  // The `types` category describes closed-set types using a different schema
  // (schemas/type.json); those types are modeled directly in the generator's
  // type mappings. The `pipeline` category describes the top-level pipeline
  // containers, which are also modeled directly as type mappings.
  private static readonly ignoredCategories = new Set(['types', 'pipeline']);

  private async *listCategories(
    filterRegex: RegExp | undefined,
  ): AsyncIterable<{
    category: string;
    folder: string;
  }> {
    for await (const folder of await fs.readdir(this.configDir, {
      withFileTypes: true,
    })) {
      if (GeneratorBase.ignoredCategories.has(folder.name)) {
        continue;
      }
      if (folder.isDirectory() && filterRegex?.test(folder.name) !== false) {
        yield {
          category: folder.name,
          folder: path.join(folder.parentPath, folder.name),
        };
      }
    }
  }

  private async *listSourceYAMLFiles(
    categoryRegex: RegExp | undefined,
    operatorRegex: RegExp | undefined,
  ): AsyncIterable<{
    category: string;
    operators: () => AsyncIterable<{ yaml: unknown; path: string }>;
  }> {
    for await (const { category, folder } of this.listCategories(
      categoryRegex,
    )) {
      yield {
        category,
        operators: async function* () {
          for await (const file of await fs.readdir(folder, {
            withFileTypes: true,
          })) {
            if (
              file.isFile() &&
              file.name.endsWith('.yaml') &&
              operatorRegex?.test(file.name) !== false
            ) {
              const filePath = path.join(file.parentPath, file.name);
              const content = await fs.readFile(filePath, 'utf8');
              const parsed = load(content, GeneratorBase.loadOptions);

              yield { yaml: parsed, path: filePath };
            }
          }
        },
      };
    }
  }

  protected async emitToFile(filePath: string): Promise<void> {
    await this.flushFile();

    this.outputStream = createWriteStream(filePath, { encoding: 'utf8' });
  }

  private async flushFile(): Promise<void> {
    if (this.outputStream) {
      this.outputStream.end();
      await once(this.outputStream, 'close');
    }
  }

  protected emit(str: string): void {
    (this.outputBuffer ?? this.outputStream ?? process.stdout).write(str);
  }

  protected toComment(str?: string, docsUrl?: string): string {
    if (!str) {
      return '';
    }

    return [
      '',
      '',
      '/**',
      ...str
        .replace(/\*\//g, '*//*')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l)
        .map((l) => ` * ${l}`),
      ...(docsUrl ? [` * @see {@link ${docsUrl}}`] : []),
      ' */',
      '',
    ].join('\n');
  }

  protected emitComment(str: string, docsUrl?: string): void {
    this.emit(this.toComment(str, docsUrl));
  }

  protected getOutputOf(fn: () => void): string {
    this.outputBuffer = new StringWriter();
    fn();
    const output = this.outputBuffer.toString();
    this.outputBuffer = undefined;
    return output;
  }

  protected abstract generateImpl(iterable: YamlFiles): Promise<void>;

  public async generate(
    categoryFilter?: string,
    operatorFilter?: string,
  ): Promise<void> {
    const categoryRegex = categoryFilter
      ? new RegExp(categoryFilter)
      : undefined;
    const operatorRegex = operatorFilter
      ? new RegExp(operatorFilter)
      : undefined;

    const files = this.listSourceYAMLFiles(categoryRegex, operatorRegex);
    await this.generateImpl(files);

    await this.flushFile();
  }
}

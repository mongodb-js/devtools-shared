import { BSON, bsonType } from 'bson';
import type { Replacer } from './messagify.mjs';

/** The BSON type of each BSON value in a message, by instance */
export type BSONValues = Map<object, string>;

const BSON_PROTOTYPES = new Map<string, object>()
  .set('BSONRegExp', BSON.BSONRegExp.prototype)
  .set('BSONSymbol', BSON.BSONSymbol.prototype)
  .set('Binary', BSON.Binary.prototype)
  .set('Code', BSON.Code.prototype)
  .set('DBRef', BSON.DBRef.prototype)
  .set('Decimal128', BSON.Decimal128.prototype)
  .set('Double', BSON.Double.prototype)
  .set('Int32', BSON.Int32.prototype)
  .set('Long', BSON.Long.prototype)
  .set('MaxKey', BSON.MaxKey.prototype)
  .set('MinKey', BSON.MinKey.prototype)
  .set('ObjectId', BSON.ObjectId.prototype)
  .set('Timestamp', BSON.Timestamp.prototype)
  .set('UUID', BSON.UUID.prototype);

/**
 * Recognised by [bsonType] rather than `instanceof`, so values made by
 * another copy of `bson` are found too.
 */
export function isBSONValue(value: object): value is { [bsonType]: string } {
  const tag = (value as { [bsonType]?: unknown })[bsonType];
  return typeof tag === 'string' && BSON_PROTOTYPES.has(tag);
}

/**
 * Structured clone keeps a BSON value's own properties but not its prototype.
 * This records each BSON value by instance so `reviveBSON` can put the
 * prototype back on the clone, which is the same instance in the clone of
 * `bsonValues`.
 */
export class BSONReplacer implements Replacer {
  readonly bsonValues: BSONValues = new Map();

  replace(_parent: object | undefined, _key: unknown, value: object): void {
    if (!isBSONValue(value)) return;
    // UUID and Binary share the `Binary` tag
    this.bsonValues.set(
      value,
      value instanceof BSON.UUID ? 'UUID' : value[bsonType],
    );
  }
}

/** Gives every value `BSONReplacer` recorded its BSON prototype back */
export function reviveBSON(bsonValues: BSONValues): void {
  for (const [value, type] of bsonValues) {
    const prototype = BSON_PROTOTYPES.get(type);
    if (!prototype) {
      throw new Error(`Cannot revive unknown BSON type: ${type}`);
    }
    Object.setPrototypeOf(value, prototype);
  }
}

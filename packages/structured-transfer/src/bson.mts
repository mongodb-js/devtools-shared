import { BSON } from 'bson';
import type { Replacer } from './messagify.mjs';

/** The BSON type of each BSON value in a message, by instance */
export type BSONValues = Map<object, string>;

const BSON_PROTOTYPES = new Map<string, object>([
  ['BSONRegExp', BSON.BSONRegExp.prototype],
  ['BSONSymbol', BSON.BSONSymbol.prototype],
  ['Binary', BSON.Binary.prototype],
  ['Code', BSON.Code.prototype],
  ['DBRef', BSON.DBRef.prototype],
  ['Decimal128', BSON.Decimal128.prototype],
  ['Double', BSON.Double.prototype],
  ['Int32', BSON.Int32.prototype],
  ['Long', BSON.Long.prototype],
  ['MaxKey', BSON.MaxKey.prototype],
  ['MinKey', BSON.MinKey.prototype],
  ['ObjectId', BSON.ObjectId.prototype],
  ['Timestamp', BSON.Timestamp.prototype],
  ['UUID', BSON.UUID.prototype],
]);

/**
 * Recognised by `_bsontype` rather than `instanceof`, so values made by
 * another copy of `bson` are found too.
 */
export function isBSONValue(value: object): value is { _bsontype: string } {
  const tag = (value as { _bsontype?: unknown })._bsontype;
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
      value instanceof BSON.UUID ? 'UUID' : value._bsontype,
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

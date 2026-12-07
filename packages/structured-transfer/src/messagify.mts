import { bsonType } from 'bson';
import { isBSONValue } from './bson.mjs';

/**
 * Sees every object in a message before it is posted. `parent` and `key` say
 * where `value` sits, so a replacer can put something else in its place;
 * they are undefined where nothing can be put back: the message itself, a Map
 * key or a Set member.
 */
export interface Replacer {
  replace(parent: object | undefined, key: unknown, value: object): void;
}

type Entry = { parent: object | undefined; key: unknown; value: unknown };

/**
 * Identifies built-in types by `Symbol.toStringTag`, which the spec defines on
 * each of their prototypes. Unlike `instanceof` it holds across realms, e.g.
 * a Map made in another context.
 */
export function hasToStringTag(value: object, tag: string): boolean {
  return (
    (value as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag] === tag
  );
}

function isMap(value: object): value is Map<unknown, unknown> {
  return hasToStringTag(value, 'Map');
}

function isSet(value: object): value is Set<unknown> {
  return hasToStringTag(value, 'Set');
}

/**
 * `Object.prototype` is the only prototype whose own prototype is null, in any
 * realm, so this also accepts documents made in another context while class
 * instances stay leaves.
 */
function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/**
 * The values a BSON value holds that are ordinary documents and may contain
 * more BSON, e.g. an ObjectId in a DBRef's `oid`. Every other BSON value is a
 * leaf.
 */
function bsonChildren(value: { [bsonType]: string }): Entry[] {
  if (value[bsonType] === 'Code') {
    const { scope } = value as unknown as { scope?: unknown };
    return [{ parent: value, key: 'scope', value: scope }];
  }
  if (value[bsonType] === 'DBRef') {
    const { oid, fields } = value as unknown as {
      oid?: unknown;
      fields?: unknown;
    };
    return [
      { parent: value, key: 'oid', value: oid },
      { parent: value, key: 'fields', value: fields },
    ];
  }
  return [];
}

function children(value: object): Entry[] {
  if (isBSONValue(value)) return bsonChildren(value);
  if (Array.isArray(value)) {
    return Array.from(value, (item, index) => ({
      parent: value,
      key: index,
      value: item,
    }));
  }
  if (isMap(value)) {
    return Array.from(value).flatMap(([key, item]) => [
      { parent: undefined, key: undefined, value: key },
      { parent: value, key, value: item },
    ]);
  }
  if (isSet(value)) {
    return Array.from(value, (item) => ({
      parent: undefined,
      key: undefined,
      value: item,
    }));
  }
  if (isPlainObject(value)) {
    return Object.keys(value).map((key) => ({
      parent: value,
      key,
      value: (value as Record<string, unknown>)[key],
    }));
  }
  return [];
}

/**
 * Walks `deliverable` and hands every object in it to each replacer. Arrays,
 * Maps, Sets, plain objects and the documents inside BSON values are walked
 * into; anything else (class instances, typed arrays, Dates) is a leaf.
 *
 * Replacers are called for every place an object appears, so a value reachable
 * two ways is seen twice, but its contents are walked once.
 *
 * @returns `deliverable`, which replacers may have changed in place
 */
export function messagify<T>(
  deliverable: T,
  replacers: readonly Replacer[],
): T {
  const stack: Entry[] = [
    { parent: undefined, key: undefined, value: deliverable },
  ];
  const walked = new Set<object>();

  while (stack.length > 0) {
    const { parent, key, value } = stack.pop() as Entry;
    if (value === null || typeof value !== 'object') continue;

    for (const replacer of replacers) replacer.replace(parent, key, value);

    if (walked.has(value)) continue;
    walked.add(value);
    // Not push(...children): spreading a large array overflows the call stack
    for (const child of children(value)) stack.push(child);
  }

  return deliverable;
}

/** Puts `value` at `key` in `parent`, which is an object, array or Map */
export function setChild(parent: object, key: unknown, value: unknown): void {
  if (isMap(parent)) {
    parent.set(key, value);
    return;
  }
  // Defined rather than assigned, so a `__proto__` key can only ever be an own
  // property and never reaches the prototype setter
  Object.defineProperty(parent, key as PropertyKey, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/** Reads `key` from `parent` without invoking a getter or the prototype */
export function getChild(parent: object, key: unknown): unknown {
  if (isMap(parent)) return parent.get(key);
  return Object.getOwnPropertyDescriptor(parent, key as PropertyKey)?.value;
}

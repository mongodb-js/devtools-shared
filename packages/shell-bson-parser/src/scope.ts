import * as bson from 'bson';

// Returns the same object but frozen and with a null prototype.
function lookupMap<T extends object>(input: T): Readonly<T> {
  return Object.freeze(
    Object.create(null, Object.getOwnPropertyDescriptors(input)),
  );
}

function NumberLong(v: any) {
  if (typeof v === 'string') {
    return bson.Long.fromString(v);
  } else {
    return bson.Long.fromNumber(v);
  }
}

// eslint-disable-next-line @typescript-eslint/ban-types
const SCOPE_CALL: { [x: string]: Function } = lookupMap({
  Date: function (...args: any[]) {
    // casting our arguments as an empty array because we don't know
    // the length of our arguments, and should allow users to pass what
    // they want as date arguments
    return Date(...(args as []));
  },
});

// eslint-disable-next-line @typescript-eslint/ban-types
const SCOPE_NEW: { [x: string]: Function } = lookupMap({
  Date: function (...args: any[]) {
    // casting our arguments as an empty array because we don't know
    // the length of our arguments, and should allow users to pass what
    // they want as date arguments
    return new Date(...(args as []));
  },
});

// eslint-disable-next-line @typescript-eslint/ban-types
const SCOPE_ANY: { [x: string]: Function } = lookupMap({
  RegExp: RegExp,
  Binary: function (buffer: any, subType: any) {
    return new bson.Binary(buffer, subType);
  },

  // Legacy UUID functions from
  // https://github.com/mongodb/mongo-csharp-driver/blob/ac2b2a61c6b7a193cf0266dfb8c65f86c2bf7572/uuidhelpers.js
  LegacyJavaUUID: function (u: any) {
    if (u === undefined) {
      // Generate a new UUID and format it.
      u = new bson.UUID().toHexString();
    }

    let hex: string = String.prototype.replace.call(u, /[{}-]/g, () => '');
    let msb = String.prototype.substring.call(hex, 0, 16);
    let lsb = String.prototype.substring.call(hex, 16, 32);
    msb =
      String.prototype.substring.call(msb, 14, 16) +
      String.prototype.substring.call(msb, 12, 14) +
      String.prototype.substring.call(msb, 10, 12) +
      String.prototype.substring.call(msb, 8, 10) +
      String.prototype.substring.call(msb, 6, 8) +
      String.prototype.substring.call(msb, 4, 6) +
      String.prototype.substring.call(msb, 2, 4) +
      String.prototype.substring.call(msb, 0, 2);
    lsb =
      String.prototype.substring.call(lsb, 14, 16) +
      String.prototype.substring.call(lsb, 12, 14) +
      String.prototype.substring.call(lsb, 10, 12) +
      String.prototype.substring.call(lsb, 8, 10) +
      String.prototype.substring.call(lsb, 6, 8) +
      String.prototype.substring.call(lsb, 4, 6) +
      String.prototype.substring.call(lsb, 2, 4) +
      String.prototype.substring.call(lsb, 0, 2);
    hex = msb + lsb;

    const hexBuffer = bson.ByteUtils.fromHex(hex);
    return new bson.Binary(hexBuffer, 3);
  },
  LegacyCSharpUUID: function (u: any) {
    if (u === undefined) {
      // Generate a new UUID and format it.
      u = new bson.UUID().toHexString();
    }

    let hex: string = String.prototype.replace.call(u, /[{}-]/g, () => '');
    const a =
      String.prototype.substring.call(hex, 6, 8) +
      String.prototype.substring.call(hex, 4, 6) +
      String.prototype.substring.call(hex, 2, 4) +
      String.prototype.substring.call(hex, 0, 2);
    const b =
      String.prototype.substring.call(hex, 10, 12) +
      String.prototype.substring.call(hex, 8, 10);
    const c =
      String.prototype.substring.call(hex, 14, 16) +
      String.prototype.substring.call(hex, 12, 14);
    const d = String.prototype.substring.call(hex, 16, 32);
    hex = a + b + c + d;

    const hexBuffer = bson.ByteUtils.fromHex(hex);
    return new bson.Binary(hexBuffer, 3);
  },
  LegacyPythonUUID: function (u: any) {
    if (u === undefined) {
      return new bson.Binary(new bson.UUID().toBinary().buffer, 3);
    }

    return new bson.Binary(
      bson.ByteUtils.fromHex(
        String.prototype.replace.call(u, /[{}-]/g, () => ''),
      ),
      3,
    );
  },
  BinData: function (t: any, d: any) {
    return new bson.Binary(bson.ByteUtils.fromBase64(d), t);
  },
  UUID: function (u: any) {
    if (u === undefined) {
      return new bson.UUID().toBinary();
    }
    return new bson.Binary(bson.ByteUtils.fromHex(u.replace(/-/g, '')), 4);
  },
  Code: function (c: any, s: any) {
    return new bson.Code(c, s);
  },
  DBRef: function (namespace: any, oid: any, db: any, fields: any) {
    return new (bson as any).DBRef(namespace, oid, db, fields);
  },
  Decimal128: function (s: any) {
    return bson.Decimal128.fromString(s);
  },
  NumberDecimal: function (s: any) {
    return bson.Decimal128.fromString(s);
  },
  Double: function (s: any) {
    return new bson.Double(s);
  },
  Int32: function (i: any) {
    return new bson.Int32(i);
  },
  NumberInt: function (s: any) {
    return new bson.Int32(s);
  },
  Long: function (low: any, high: any) {
    return new bson.Long(low, high);
  },
  NumberLong: NumberLong,
  Int64: NumberLong,
  Map: function (arr: any) {
    return new ((bson as any).Map ?? Map)(arr);
  },
  MaxKey: function () {
    return new bson.MaxKey();
  },
  MinKey: function () {
    return new bson.MinKey();
  },
  ObjectID: function (i: any) {
    return new bson.ObjectId(i);
  },
  ObjectId: function (i: any) {
    return new bson.ObjectId(i);
  },
  Symbol: function (i: any) {
    return new (bson as any).BSONSymbol(i);
  },
  Timestamp: function (low: any, high: any) {
    if (
      (typeof low === 'number' && typeof high === 'number') ||
      high !== undefined
    ) {
      // https://www.mongodb.com/docs/manual/reference/bson-types/#timestamps
      // reverse the order to match the legacy shell
      return new bson.Timestamp({ t: low, i: high });
    }

    return new bson.Timestamp(low);
  },
  ISODate: function (input?: string): Date {
    if (input === undefined) return new Date();
    if (typeof input !== 'string') return new Date(input);
    const isoDateRegex =
      /^(?<Y>\d{4})-?(?<M>\d{2})-?(?<D>\d{2})([T ](?<h>\d{2})(:?(?<m>\d{2})(:?((?<s>\d{2})(\.(?<ms>\d+))?))?)?(?<tz>Z|([+-])(\d{2}):?(\d{2})?)?)?$/;
    const match = input.match(isoDateRegex);
    if (match !== null && match.groups !== undefined) {
      // Normalize the representation because ISO-8601 accepts e.g.
      // '20201002T102950Z' without : and -, but `new Date()` does not.
      const { Y, M, D, h, m, s, ms, tz } = match.groups;
      const normalized = `${Y}-${M}-${D}T${h || '00'}:${m || '00'}:${
        s || '00'
      }.${ms || '000'}${tz || 'Z'}`;
      const date = new Date(normalized);
      // Make sur we're in the range 0000-01-01T00:00:00.000Z - 9999-12-31T23:59:59.999Z
      if (
        date.getTime() >= -62167219200000 &&
        date.getTime() <= 253402300799999
      ) {
        return date;
      }
    }
    throw new Error(`${JSON.stringify(input)} is not a valid ISODate`);
  },
});

export const GLOBALS: { [x: string]: any } = lookupMap({
  Infinity: Infinity,
  NaN: NaN,
  undefined: undefined,
});

type AllowedMethods = { [methodName: string]: boolean };

/**
 * Internal object of Member -> Allowed methods on that member.
 *
 * Allowed Methods is allowed to be a string, which just indirects to another member.
 * (Pretty much only for ISODate to save on some boilerplate)
 */
type ClassExpressions = {
  [member: string]: {
    class: typeof Math | typeof Date | typeof bson.Binary;
    allowedMethods: AllowedMethods | string;
  };
};

const ALLOWED_CLASS_EXPRESSIONS: ClassExpressions = lookupMap({
  Math: lookupMap({
    class: Math,
    allowedMethods: lookupMap({
      abs: true,
      acos: true,
      acosh: true,
      asin: true,
      asinh: true,
      atan: true,
      atan2: true,
      atanh: true,
      cbrt: true,
      ceil: true,
      clz32: true,
      cos: true,
      cosh: true,
      exp: true,
      expm1: true,
      floor: true,
      fround: true,
      hypot: true,
      imul: true,
      log: true,
      log10: true,
      log1p: true,
      log2: true,
      max: true,
      min: true,
      pow: true,
      round: true,
      sign: true,
      sin: true,
      sinh: true,
      sqrt: true,
      tan: true,
      tanh: true,
      trunc: true,
    }),
  }),
  Date: lookupMap({
    class: Date,
    allowedMethods: lookupMap({
      getDate: true,
      getDay: true,
      getFullYear: true,
      getHours: true,
      getMilliseconds: true,
      getMinutes: true,
      getMonth: true,
      getSeconds: true,
      getTime: true,
      getTimezoneOffset: true,
      getUTCDate: true,
      getUTCDay: true,
      getUTCFullYear: true,
      getUTCHours: true,
      getUTCMilliseconds: true,
      getUTCMinutes: true,
      getUTCMonth: true,
      getUTCSeconds: true,
      getYear: true,
      now: true,
      setDate: true,
      setFullYear: true,
      setHours: true,
      setMilliseconds: true,
      setMinutes: true,
      setMonth: true,
      setSeconds: true,
      setTime: true,
      setUTCDate: true,
      setUTCFullYear: true,
      setUTCHours: true,
      setUTCMilliseconds: true,
      setUTCMinutes: true,
      setUTCMonth: true,
      setUTCSeconds: true,
      setYear: true,
      toISOString: true,
      UTC: true,
      valueOf: true,
    }),
  }),
  ISODate: lookupMap({
    class: Date,
    allowedMethods: 'Date',
  }),
  Binary: lookupMap({
    class: bson.Binary,
    // lookupMap: a plain object would allowlist inherited names like `constructor`
    allowedMethods: lookupMap({
      createFromHexString: true,
      createFromBase64: true,
    }),
  }),
});

export const GLOBAL_FUNCTIONS = Object.freeze([
  ...Object.keys(SCOPE_ANY),
  ...Object.keys(SCOPE_NEW),
  ...Object.keys(SCOPE_CALL),
]);

// eslint-disable-next-line @typescript-eslint/ban-types
export function getScopeFunction(key: string, withNew: boolean): Function {
  if (withNew && SCOPE_NEW[key]) {
    return SCOPE_NEW[key];
  } else if (!withNew && SCOPE_CALL[key]) {
    return SCOPE_CALL[key];
  } else if (SCOPE_ANY[key]) {
    return SCOPE_ANY[key];
  }

  throw new Error(
    `Attempted to access scope property '${key}' that doesn't exist`,
  );
}

export function isMethodAllowListed(member: string, property: string): boolean {
  if (Object.prototype.hasOwnProperty.call(ALLOWED_CLASS_EXPRESSIONS, member)) {
    const allowedMethods = ALLOWED_CLASS_EXPRESSIONS[member].allowedMethods;

    if (typeof allowedMethods === 'string') {
      return (
        ALLOWED_CLASS_EXPRESSIONS[allowedMethods]
          .allowedMethods as AllowedMethods
      )[property];
    }
    return allowedMethods[property];
  }

  return false;
}

// Methods allowed on primitive values returned by other calls,
// e.g. `new Date().toISOString().slice(0, 10)`.
const PRIMITIVE_METHODS: { [type: string]: AllowedMethods } = lookupMap({
  string: lookupMap({
    slice: true,
    substring: true,
    replace: true,
    split: true,
    padStart: true,
    toString: true,
  }),
  number: lookupMap({ toString: true }),
});

export function isPrimitiveMethodAllowListed(property: string): boolean {
  return !!PRIMITIVE_METHODS.string[property];
}

/**
 * Runtime check at the point of invocation: is `method` allowed on the
 * actual `receiver` value? Defense-in-depth on top of the AST checker.
 */
export function isMethodAllowedOn(receiver: unknown, method: string): boolean {
  for (const member of Object.keys(ALLOWED_CLASS_EXPRESSIONS)) {
    if (receiver === ALLOWED_CLASS_EXPRESSIONS[member].class) {
      return !!isMethodAllowListed(member, method);
    }
  }
  if (receiver instanceof Date) return !!isMethodAllowListed('Date', method);
  const type = typeof receiver;
  if (type === 'string' || type === 'number') {
    return !!PRIMITIVE_METHODS[type][method];
  }
  return false;
}

export function getClass(member: string) {
  if (Object.prototype.hasOwnProperty.call(ALLOWED_CLASS_EXPRESSIONS, member)) {
    return ALLOWED_CLASS_EXPRESSIONS[member].class;
  }
  throw new Error(`Attempted to access member '${member}' that doesn't exist`);
}

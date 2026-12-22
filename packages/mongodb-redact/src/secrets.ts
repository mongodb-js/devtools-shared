// RegExp.escape is not widely available yet, so we are going to use regexp.escape
// as it's extremely simple and at some point we can get rid of it easily.
// We still prefer the built-in when it's available, as it is significantly
// faster to call.
import _escape from 'regexp.escape';

// Roughly ordered by sensitivity, since that influences the order in which
// secrets are redacted.
export const SECRET_KIND = [
  'private key',
  'password',
  'user',
  'email',
  'base64',
  'ip',
  'url',
  'mongodb uri',
] as const;

export type SecretKind = (typeof SECRET_KIND)[number];

export type Secret = {
  readonly value: string;
  readonly kind: SecretKind;
};

const escape =
  'escape' in RegExp && typeof RegExp.escape === 'function'
    ? (RegExp.escape as (str: string) => string)
    : _escape;
const cachedSecretsReplacers = new WeakMap<
  object,
  <T extends string>(content: T) => T
>();

// Build a secret replacer. Instead of a naive approach, we cache
// a replacer function build for each secrets input, so that repeated
// calls with the same array (which is a typical case, because the core
// redact function often works on nested objects) are sped up.
// We also group secrets by their kind to reduce the number of total
// regular expression replacements we need to perform.
// (NB: The secrets cache is currently based on the array reference,
// not its contents, as we would not be able to rely on regular GC
// in that case. If it turns out to be helpful, it could be replaced
// by a LRU cache based on the serialized contents of `secrets`.)
function getSecretsReplacer(secrets: Secret[], secretCacheKey: object) {
  const existingEntry = cachedSecretsReplacers.get(secretCacheKey);
  if (existingEntry) {
    return existingEntry;
  }

  const groupedByKind = new Map<SecretKind, string[]>(
    SECRET_KIND.map((kind) => [kind, []]),
  );
  for (const { value, kind } of secrets) {
    if (!SECRET_KIND.includes(kind)) {
      throw new Error(
        `Unknown secret kind ${kind}. Valid types: ${SECRET_KIND.join(', ')}`,
      );
    }
    if (value.length === 0) continue;

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    groupedByKind.get(kind)!.push(value);
  }

  const replacements: [RegExp, string][] = [];
  for (const [kind, values] of groupedByKind) {
    if (values.length === 0) continue;
    const escapedValue = values
      .sort((a, b) => b.length - a.length)
      .map((value) => escape(value))
      .join('|');
    const regex = new RegExp(
      `(\\b|(?<!\\w))(${escapedValue})(\\b|(?<!\\w))`,
      'g',
    );
    replacements.push([regex, `<${kind}>`]);
  }

  const builtReplacer = <T extends string>(content: T): T => {
    let result = content;
    for (const [regex, replacement] of replacements) {
      result = result.replace(regex, replacement) as T;
    }
    return result;
  };
  cachedSecretsReplacers.set(secretCacheKey, builtReplacer);
  return builtReplacer;
}

export function redactSecretsOnString<T extends string>(
  content: T,
  secrets: Secret[],
  secretCacheKey: object,
): T {
  return getSecretsReplacer(secrets, secretCacheKey)(content);
}

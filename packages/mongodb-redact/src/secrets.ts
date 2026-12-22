// RegExp.escape is not widely available yet, so we are going to use regexp.escape
// as it's extremely simple and at some point we can get rid of it easily.
// We still prefer the built-in when it's available, as it is significantly
// faster to call.
import _escape from 'regexp.escape';

export const SECRET_KIND = [
  'base64',
  'private key',
  'user',
  'password',
  'email',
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

function getSecretsReplacer(secrets: Secret[], secretCacheKey: object) {
  const existingEntry = cachedSecretsReplacers.get(secretCacheKey);
  if (existingEntry) {
    return existingEntry;
  }
  const replacements: [RegExp, string][] = [];
  for (const { value, kind } of secrets) {
    if (!SECRET_KIND.includes(kind)) {
      throw new Error(
        `Unknown secret kind ${kind}. Valid types: ${SECRET_KIND.join(', ')}`,
      );
    }

    const escapedValue = escape(value);
    const regex = new RegExp(`(?<!\\w)${escapedValue}(?!\\w)`, 'g');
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

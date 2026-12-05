/**
 * A thrown value ready to post. Structured clone keeps only an Error's
 * `message`, `stack` and `cause`, and resets `name` to `"Error"` unless it is
 * a built-in error type, so everything else travels in `errorProps`.
 */
export type SerializedError = {
  error: unknown;
  errorProps: Record<string, unknown>;
};

// Copying these onto an object could change its prototype or what it claims
// to be, instead of setting a property
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function serializeError(error: unknown): SerializedError {
  // Not instanceof: an error from another realm fails it
  if (!Error.isError(error)) return { error, errorProps: {} };
  return { error, errorProps: { ...error, name: error.name } };
}

/**
 * Puts `errorProps` back on the cloned error as own data properties. They are
 * defined rather than assigned, so no setter runs, and keys that could change
 * the error's prototype are skipped.
 */
export function deserializeError({
  error,
  errorProps,
}: SerializedError): unknown {
  if (typeof error !== 'object' || error === null) return error;
  for (const key of Object.keys(errorProps)) {
    if (UNSAFE_KEYS.has(key)) continue;
    Object.defineProperty(error, key, {
      value: errorProps[key],
      writable: true,
      enumerable: key !== 'name',
      configurable: true,
    });
  }
  return error;
}

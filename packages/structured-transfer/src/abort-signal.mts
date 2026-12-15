import type { Replacer } from './messagify.mjs';
import { getChild, hasToStringTag, setChild } from './messagify.mjs';
import type { SerializedError } from './errors.mjs';
import { deserializeError, serializeError } from './errors.mjs';

/** What an AbortSignal is replaced with in a posted message */
export type AbortSignalStandIn = {
  abortSignalId: number;
  /** Set when the signal had already aborted before the message was sent */
  abortReason?: SerializedError;
};

/** Where each replaced signal sat, so the receiver can put one back */
export type SignalParents = [parent: object, key: unknown][];

function isAbortSignal(value: object): value is AbortSignal {
  return hasToStringTag(value, 'AbortSignal');
}

// One counter for the process keeps ids unique on every channel it sends on
let nextAbortSignalId = 0;

/**
 * AbortSignals cannot be cloned, so this swaps each one for an
 * `AbortSignalStandIn` and calls `onAbort` when it aborts, for the sender to
 * forward to the receiver's `AbortSignalRegistry`.
 *
 * Swapping writes into the caller's objects. `postMessage` clones
 * synchronously, so call `restore()` right after posting (in a `finally`) to
 * put the caller's signals back, and `dispose()` once the request settles.
 */
export class AbortSignalReplacer implements Replacer {
  readonly signalParents: SignalParents = [];
  private readonly ids = new Map<AbortSignal, number>();
  private readonly swapped: [
    parent: object,
    key: unknown,
    signal: AbortSignal,
  ][] = [];
  private readonly listeners: (() => void)[] = [];

  private readonly onAbort: (id: number, reason: SerializedError) => void;

  constructor(onAbort: (id: number, reason: SerializedError) => void) {
    this.onAbort = onAbort;
  }

  replace(parent: object | undefined, key: unknown, value: object): void {
    if (!isAbortSignal(value)) return;
    if (!parent) {
      throw new TypeError(
        'An AbortSignal can only be sent inside an object, array or Map value',
      );
    }

    const standIn: AbortSignalStandIn = { abortSignalId: this.idFor(value) };
    if (value.aborted) standIn.abortReason = serializeError(value.reason);

    setChild(parent, key, standIn);
    this.swapped.push([parent, key, value]);
    this.signalParents.push([parent, key]);
  }

  private idFor(signal: AbortSignal): number {
    let id = this.ids.get(signal);
    if (id !== undefined) return id;
    id = nextAbortSignalId++;
    this.ids.set(signal, id);
    if (!signal.aborted) {
      const abortId = id;
      const listener = () =>
        this.onAbort(abortId, serializeError(signal.reason));
      signal.addEventListener('abort', listener, { once: true });
      this.listeners.push(() => signal.removeEventListener('abort', listener));
    }
    return id;
  }

  /** Puts the caller's signals back where the stand-ins are */
  restore(): void {
    for (const [parent, key, signal] of this.swapped) {
      setChild(parent, key, signal);
    }
    this.swapped.length = 0;
  }

  /** Stops forwarding aborts, once the request has settled */
  dispose(): void {
    for (const removeListener of this.listeners) removeListener();
    this.listeners.length = 0;
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

/**
 * The receiving side of `AbortSignalReplacer`, one per channel. `revive` puts
 * a live signal where each stand-in is; `abort` aborts it when the sender's
 * abort message arrives.
 */
export class AbortSignalRegistry {
  private readonly controllers = new Map<number, AbortController>();

  /**
   * @returns a handle that forgets this message's signals when disposed, once
   *   the request it came with has settled
   */
  revive(signalParents: SignalParents): Disposable {
    const ids: number[] = [];
    for (const [parent, key] of signalParents) {
      const { abortSignalId, abortReason } = getChild(
        parent,
        key,
      ) as AbortSignalStandIn;

      let controller = this.controllers.get(abortSignalId);
      if (!controller) {
        controller = new AbortController();
        if (abortReason) controller.abort(deserializeError(abortReason));
        this.controllers.set(abortSignalId, controller);
        ids.push(abortSignalId);
      }
      setChild(parent, key, controller.signal);
    }
    return {
      [Symbol.dispose]: () => {
        for (const id of ids) this.controllers.delete(id);
      },
    };
  }

  /** Aborts the signal with `id`; ignored if its request already settled */
  abort(id: number, reason: SerializedError): void {
    const controller = this.controllers.get(id);
    this.controllers.delete(id);
    controller?.abort(deserializeError(reason));
  }
}

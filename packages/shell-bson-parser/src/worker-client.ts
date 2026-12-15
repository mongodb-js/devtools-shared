import * as WebWorkerModule from 'web-worker';
const WebWorker = (WebWorkerModule as unknown as { default: typeof Worker })
  .default;
import { deserializeError } from '@mongodb-js/structured-transfer';
import { trackBSON, untrackBSON } from './structured-clone-bson.js';
import type { WorkerResponse } from './worker-types.js';

/** Default execution timeout for worker requests */
const DEFAULT_EXECUTION_TIMEOUT_MS = 5_000;

export type ExecutionOptions = {
  /** Defaults to `5_000` (5 seconds). */
  executionTimeoutMs?: number;
};

/** Exported for tests */
export function getExecutionTimeoutMs(executionTimeoutMs?: number): number {
  if (!executionTimeoutMs || executionTimeoutMs <= 0) {
    return DEFAULT_EXECUTION_TIMEOUT_MS;
  }
  return executionTimeoutMs;
}

let worker: Worker | null = null;
let workerPromise: Promise<Worker> | null = null;
// Aborted by terminateWorker() so that a worker whose startup is still in
// flight is not created (and leaked) after the caller asked for termination
let startupController: AbortController | null = null;
let blobUrl: string | null = null;
let nextId = 0;
const pending = new Map<
  number,
  {
    resolve: (v: any) => void;
    reject: (e: Error) => void;
    executionTimer: ReturnType<typeof setTimeout>;
  }
>();

/** Exported for tests */
export async function getWorkerScriptUrl(
  signal?: AbortSignal,
): Promise<string> {
  const override =
    typeof process !== 'undefined'
      ? process.env.TEST_WORKER_SCRIPT_URL
      : undefined;
  if (override) {
    return new URL(override, import.meta.url).toString();
  }

  const scriptUrl = new URL('./worker.mjs', import.meta.url);
  if (scriptUrl.protocol === 'file:') {
    return scriptUrl.toString();
  }
  const response = await fetch(scriptUrl, { signal });
  if (!response.ok) {
    throw new Error(
      `Failed to fetch shell-bson-parser worker script: ${response.status} ${response.statusText}`,
    );
  }
  const code = await response.text();
  signal?.throwIfAborted();
  // Compass Web injects whatwg-url for bare URL references; it lacks blob APIs.
  // Use the native constructor for blob creation and revocation.
  blobUrl = globalThis.URL.createObjectURL(
    new Blob([code], { type: 'text/javascript' }),
  );
  return blobUrl;
}

// In Node.js the web-worker polyfill keeps the underlying worker_threads
// Worker under this (undocumented) key. Browsers have no such handle.
const NODE_WORKER = Symbol.for('worker');

/**
 * The worker is a long-lived singleton: it should only keep a Node.js process
 * alive while it has requests in flight, not while idle.
 */
function setWorkerRef(target: Worker, keepAlive: boolean): void {
  const nodeWorker = (target as unknown as Record<symbol, unknown>)[
    NODE_WORKER
  ];
  // Native (browser/renderer) workers have no Node handle; returning here also
  // keeps us off polyfilled `process` objects that lack ref/unref
  if (!nodeWorker) return;
  if (keepAlive) process.ref(nodeWorker);
  else process.unref(nodeWorker);
}

function releaseRequest(id: number): void {
  const entry = pending.get(id);
  if (!entry) return;
  clearTimeout(entry.executionTimer);
  pending.delete(id);
  if (pending.size === 0 && worker) setWorkerRef(worker, false);
}

function createWorker(): Promise<Worker> {
  if (worker) {
    return Promise.resolve(worker);
  }
  if (workerPromise) {
    return workerPromise;
  }

  const controller = new AbortController();
  startupController = controller;
  const startup = (async () => {
    const scriptUrl = await getWorkerScriptUrl(controller.signal);
    controller.signal.throwIfAborted();
    const newWorker = new WebWorker(
      scriptUrl,
      typeof globalThis.Worker === 'function' ? undefined : { type: 'module' },
    );
    const onMessageHandler = (event: MessageEvent<WorkerResponse>) => {
      const response = event.data;
      const entry = pending.get(response.id);
      if (!entry) {
        return;
      }
      releaseRequest(response.id);
      if (!response.ok) {
        entry.reject(deserializeError(response) as Error);
        return;
      }
      try {
        entry.resolve(untrackBSON(response.result));
      } catch (err) {
        entry.reject(err as Error);
      }
    };

    const onErrorHandler = (event: ErrorEvent) => {
      terminateWorker(new Error(event.message || 'Worker error'));
    };

    const onMessageErrorHandler = () => {
      terminateWorker(new Error('Worker message could not be deserialized'));
    };

    newWorker.addEventListener('message', onMessageHandler);
    newWorker.addEventListener('error', onErrorHandler);
    newWorker.addEventListener('messageerror', onMessageErrorHandler);

    setWorkerRef(newWorker, false);
    worker = newWorker;
    return newWorker;
  })();
  workerPromise = startup;

  startup.catch(() => {
    // A newer startup may have begun after terminateWorker(), keep that one
    if (workerPromise === startup) workerPromise = null;
  });

  return startup;
}

export async function callWorker<T>(
  args: unknown[],
  executionOptions?: ExecutionOptions,
): Promise<T> {
  const activeWorker = await createWorker();
  const id = nextId++;
  const executionTimeoutMs = getExecutionTimeoutMs(
    executionOptions?.executionTimeoutMs,
  );
  const promise = new Promise<T>((resolve, reject) => {
    const executionTimer = setTimeout(() => {
      // Terminate the worker if this message is taking too long to execute,
      // this means all the other pending requests will also be terminated.
      terminateWorker(
        new Error(`Worker execution timed out after ${executionTimeoutMs}ms`),
      );
    }, executionTimeoutMs);
    // The worker keeps the process alive while busy; the timer only times out
    if (typeof executionTimer === 'object') executionTimer.unref();
    pending.set(id, { resolve, reject, executionTimer });
  });
  if (pending.size === 1) setWorkerRef(activeWorker, true);
  try {
    activeWorker.postMessage({
      id,
      args: trackBSON(args),
    });
  } catch (err) {
    const entry = pending.get(id);
    releaseRequest(id);
    entry?.reject(err as Error);
  }
  return promise;
}

export function terminateWorker(
  reason: Error = new Error('Worker terminated'),
): void {
  startupController?.abort(reason);
  startupController = null;
  if (worker) worker.terminate();
  if (blobUrl) globalThis.URL.revokeObjectURL(blobUrl);

  worker = null;
  workerPromise = null;
  blobUrl = null;

  for (const [id, entry] of pending) {
    clearTimeout(entry.executionTimer);
    entry.reject(reason);
    pending.delete(id);
  }
}

# @mongodb-js/structured-transfer

Carry BSON values, errors and AbortSignals across a `postMessage` boundary
(MessagePort, Worker, Electron utility process) so they arrive working.

Structured clone keeps a BSON value's properties but not its prototype, keeps
only an Error's `message`, `stack` and `cause`, and cannot clone an
AbortSignal at all. This package records what it needs next to the message on
the sending side and puts it back on the receiving side.

This package does not own a port or an RPC protocol. It changes a message
before you post it and after you receive it.

`bson` is a peer dependency. BSON values are revived with the receiver's own
`bson` classes, so keep exactly one copy of `bson` in your dependency tree.

## Usage

```ts
import {
  AbortSignalRegistry,
  AbortSignalReplacer,
  BSONReplacer,
  deserializeError,
  messagify,
  reviveBSON,
  serializeError,
} from '@mongodb-js/structured-transfer';

// Sender
const bson = new BSONReplacer();
const signals = new AbortSignalReplacer((abortSignalId, reason) =>
  port.postMessage({ kind: 'abort', abortSignalId, reason }),
);
try {
  messagify(args, [bson, signals]);
  port.postMessage({
    kind: 'request',
    id,
    args,
    bsonValues: bson.bsonValues,
    signalParents: signals.signalParents,
  });
} catch (error) {
  // No response will arrive to clean up after a message that was never sent
  signals.dispose();
  throw error;
} finally {
  // AbortSignals were swapped for stand-ins in `args`, even if messagify
  // threw partway through; put them back
  signals.restore();
}
// ...once the response arrives:
signals.dispose();

// Receiver, one registry per channel; dispose it when the channel closes to
// abort whatever is still running
const registry = new AbortSignalRegistry();
port.on('message', ({ data }) => {
  if (data.kind === 'abort') {
    registry.abort(data.abortSignalId, data.reason);
    return;
  }
  reviveBSON(data.bsonValues);
  const revived = registry.revive(data.signalParents);
  run(data.args)
    .then(/* ... */)
    .catch((error) => {
      // Rejections: send `serializeError(error)`; the other side calls
      // `deserializeError` on it
    })
    .finally(() => revived[Symbol.dispose]());
});
```

## Errors

`serializeError(error)` returns `{ error, errorProps }`, where `errorProps` holds
the error's own enumerable properties and its `name`. `deserializeError` puts
them back on the cloned error as own data properties. It never runs a setter,
and skips `__proto__`, `constructor` and `prototype`. Only the error's `name` is
restored, not its class.

An AbortSignal's reason crosses under the same rules.

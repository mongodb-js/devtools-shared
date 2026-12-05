import { expect } from 'chai';
import { ObjectId } from 'bson';
import type {
  SerializedError,
  SignalParents,
  BSONValues,
} from '../dist/index.mjs';
import {
  AbortSignalRegistry,
  AbortSignalReplacer,
  BSONReplacer,
  deserializeError,
  messagify,
  reviveBSON,
  serializeError,
} from '../dist/index.mjs';

type Request = {
  kind: 'request';
  args: unknown[];
  bsonValues: BSONValues;
  signalParents: SignalParents;
};
type Abort = { kind: 'abort'; abortSignalId: number; reason: SerializedError };
type Response = { kind: 'response'; rejection: SerializedError };

describe('structured-transfer over a MessageChannel', function () {
  let channel: MessageChannel;

  beforeEach(function () {
    channel = new MessageChannel();
    channel.port1.start();
    channel.port2.start();
  });

  afterEach(function () {
    channel.port1.close();
    channel.port2.close();
  });

  it('deliver BSON and a live signal, then carry the abort and the rejection back', async function () {
    const { port1: client, port2: server } = channel;
    const registry = new AbortSignalRegistry();
    const received = new Promise<{
      filter: { _id: unknown };
      signal: AbortSignal;
    }>((resolve) => {
      server.addEventListener('message', ({ data }: MessageEvent) => {
        const message = data as Request | Abort;
        if (message.kind === 'abort') {
          registry.abort(message.abortSignalId, message.reason);
          return;
        }
        reviveBSON(message.bsonValues);
        registry.revive(message.signalParents);
        const [filter, options] = message.args as [
          { _id: unknown },
          { signal: AbortSignal },
        ];
        options.signal.addEventListener('abort', () => {
          const error = Object.assign(new Error('operation aborted'), {
            name: 'MongoOperationAbortedError',
            code: 11601,
          });
          server.postMessage({
            kind: 'response',
            rejection: serializeError(error),
          } satisfies Response);
        });
        resolve({ filter, signal: options.signal });
      });
    });
    const responded = new Promise<Response>((resolve) => {
      client.addEventListener('message', ({ data }: MessageEvent) =>
        resolve(data as Response),
      );
    });

    const id = new ObjectId();
    const controller = new AbortController();
    const args = [{ _id: id }, { signal: controller.signal }];
    const bson = new BSONReplacer();
    const signals = new AbortSignalReplacer((abortSignalId, reason) =>
      client.postMessage({
        kind: 'abort',
        abortSignalId,
        reason,
      } satisfies Abort),
    );
    try {
      messagify(args, [bson, signals]);
      client.postMessage({
        kind: 'request',
        args,
        bsonValues: bson.bsonValues,
        signalParents: signals.signalParents,
      } satisfies Request);
    } finally {
      signals.restore();
    }

    const { filter, signal } = await received;
    controller.abort(new Error('user cancelled'));
    const { rejection } = await responded;
    signals.dispose();

    expect(args[1]).to.deep.equal({ signal: controller.signal });
    expect(filter._id).to.be.instanceOf(ObjectId);
    expect((filter._id as ObjectId).equals(id)).to.equal(true);
    expect(signal.aborted).to.equal(true);
    expect(signal.reason).to.have.property('message', 'user cancelled');
    expect(deserializeError(rejection)).to.include({
      name: 'MongoOperationAbortedError',
      message: 'operation aborted',
      code: 11601,
    });
  });
});

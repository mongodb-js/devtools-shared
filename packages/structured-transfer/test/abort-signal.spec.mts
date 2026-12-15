import { expect } from 'chai';
import type { SerializedError } from '../dist/errors.mjs';
import type {
  AbortSignalStandIn,
  SignalParents,
} from '../dist/abort-signal.mjs';
import {
  AbortSignalRegistry,
  AbortSignalReplacer,
} from '../dist/abort-signal.mjs';
import { messagify } from '../dist/messagify.mjs';

type Aborted = { id: number; reason: SerializedError };

describe('AbortSignal', function () {
  let aborts: Aborted[];
  let replacer: AbortSignalReplacer;
  let registry: AbortSignalRegistry;

  beforeEach(function () {
    aborts = [];
    replacer = new AbortSignalReplacer((id, reason) =>
      aborts.push({ id, reason }),
    );
    registry = new AbortSignalRegistry();
  });

  afterEach(function () {
    replacer.dispose();
  });

  /** Sends like a client would: swap, clone, restore */
  function send<T>(data: T): { data: T; signalParents: SignalParents } {
    messagify(data, [replacer]);
    try {
      return structuredClone({ data, signalParents: replacer.signalParents });
    } finally {
      replacer.restore();
    }
  }

  function forwardAborts(): void {
    for (const { id, reason } of aborts)
      registry.abort(id, structuredClone(reason));
  }

  it('replace a signal with a stand-in that can be cloned', function () {
    const controller = new AbortController();
    const options = { signal: controller.signal };

    messagify({ options }, [replacer]);

    expect(options.signal as unknown as AbortSignalStandIn).to.have.keys(
      'abortSignalId',
    );
    expect(() => structuredClone(options)).to.not.throw();
  });

  it("put the caller's signal back on restore", function () {
    const controller = new AbortController();
    const options = { signal: controller.signal };

    send({ options });

    expect(options.signal).to.equal(controller.signal);
  });

  it('give the receiver a live signal in place of the stand-in', function () {
    const controller = new AbortController();
    const { data, signalParents } = send({
      options: { signal: controller.signal },
    });

    registry.revive(signalParents);

    expect(data.options.signal).to.be.instanceOf(AbortSignal);
    expect(data.options.signal.aborted).to.equal(false);
  });

  it("abort the receiver's signal with the sender's reason", function () {
    const controller = new AbortController();
    const { data, signalParents } = send({
      options: { signal: controller.signal },
    });
    registry.revive(signalParents);

    controller.abort(new RangeError('stop'));
    forwardAborts();

    expect(data.options.signal.aborted).to.equal(true);
    expect(data.options.signal.reason)
      .to.be.instanceOf(RangeError)
      .with.property('message', 'stop');
  });

  it('keep a custom reason name under the error rules', function () {
    const controller = new AbortController();
    const { data, signalParents } = send({
      options: { signal: controller.signal },
    });
    registry.revive(signalParents);
    const reason = Object.assign(new Error('gone'), {
      name: 'CancelError',
      code: 7,
    });

    controller.abort(reason);
    forwardAborts();

    expect(data.options.signal.reason).to.include({
      name: 'CancelError',
      code: 7,
    });
  });

  it('deliver a signal that aborted before sending as already aborted', function () {
    const { data, signalParents } = send({
      options: { signal: AbortSignal.abort(new Error('too late')) },
    });

    registry.revive(signalParents);

    expect(aborts).to.deep.equal([]);
    expect(data.options.signal.aborted).to.equal(true);
    expect(data.options.signal.reason).to.have.property('message', 'too late');
  });

  it('give every signal in a message its own id', function () {
    const first = new AbortController();
    const second = new AbortController();
    const { data, signalParents } = send({
      list: [first.signal],
      map: new Map([['k', second.signal]]),
    });
    registry.revive(signalParents);

    second.abort();
    forwardAborts();

    expect(data.list[0].aborted).to.equal(false);
    expect(data.map.get('k')?.aborted).to.equal(true);
  });

  it('send one id for a signal that appears twice', function () {
    const controller = new AbortController();
    const { data, signalParents } = send({
      a: controller.signal,
      b: controller.signal,
    });
    registry.revive(signalParents);

    expect(data.a).to.equal(data.b);
  });

  it('stop forwarding aborts once disposed', function () {
    const controller = new AbortController();
    send({ options: { signal: controller.signal } });

    replacer.dispose();
    controller.abort();

    expect(aborts).to.deep.equal([]);
  });

  it('stop forwarding aborts when disposed through Symbol.dispose', function () {
    const controller = new AbortController();
    send({ options: { signal: controller.signal } });

    replacer[Symbol.dispose]();
    controller.abort();

    expect(aborts).to.deep.equal([]);
  });

  it('forget revived signals when disposed through Symbol.dispose', function () {
    const controller = new AbortController();
    const { data, signalParents } = send({
      options: { signal: controller.signal },
    });

    registry.revive(signalParents)[Symbol.dispose]();
    controller.abort();
    forwardAborts();

    expect(aborts).to.have.lengthOf(1);
    expect(data.options.signal.aborted).to.equal(false);
  });

  it('ignore an abort that arrives after the request settled', function () {
    const controller = new AbortController();
    const { data, signalParents } = send({
      options: { signal: controller.signal },
    });
    const revived = registry.revive(signalParents);

    revived[Symbol.dispose]();
    controller.abort();
    forwardAborts();

    expect(aborts).to.have.lengthOf(1);
    expect(data.options.signal.aborted).to.equal(false);
  });

  it('put signals back when messagify throws partway through', function () {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    // Walked last to first, so `options` is swapped before the Set throws
    const deliverable = {
      bad: new Set([new AbortController().signal]),
      options,
    };

    expect(() => messagify(deliverable, [replacer])).to.throw(
      TypeError,
      'An AbortSignal can only be sent inside an object, array or Map value',
    );
    expect(replacer.signalParents).to.have.lengthOf(1);
    replacer.restore();

    expect(options.signal).to.equal(controller.signal);
  });

  it('reject a signal sent as the whole message', function () {
    expect(() => messagify(new AbortController().signal, [replacer])).to.throw(
      TypeError,
      'An AbortSignal can only be sent inside an object, array or Map value',
    );
  });
});

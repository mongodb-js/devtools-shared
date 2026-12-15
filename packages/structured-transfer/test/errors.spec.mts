import { runInNewContext } from 'vm';
import { expect } from 'chai';
import { deserializeError, serializeError } from '../dist/errors.mjs';

class MongoServerError extends Error {
  code = 11000;
  errInfo = { details: 'duplicate key' };
  constructor(message: string) {
    super(message);
    this.name = 'MongoServerError';
  }
}

function roundTrip(error: unknown): unknown {
  return deserializeError(structuredClone(serializeError(error)));
}

describe('serializeError and deserializeError', function () {
  it('restore own properties that structured clone drops', function () {
    const result = roundTrip(new MongoServerError('dup')) as MongoServerError;

    expect(result).to.be.instanceOf(Error);
    expect(result.message).to.equal('dup');
    expect(result.code).to.equal(11000);
    expect(result.errInfo).to.deep.equal({ details: 'duplicate key' });
  });

  it('restore a custom name, which structured clone resets to "Error"', function () {
    const result = roundTrip(new MongoServerError('dup')) as Error;

    expect(result.name).to.equal('MongoServerError');
    expect(Object.keys(result)).to.not.include('name');
  });

  it('restore props and name of an error made in another realm', function () {
    const error = runInNewContext(
      'Object.assign(new Error("far"), { name: "RemoteError", code: 9 })',
    ) as Error & { code: number };

    const result = roundTrip(error) as Error & { code: number };

    expect(result.name).to.equal('RemoteError');
    expect(result.code).to.equal(9);
  });

  it('keep a built-in error type', function () {
    const result = roundTrip(new TypeError('bad'));

    expect(result).to.be.instanceOf(TypeError);
  });

  it('pass a thrown value that is not an Error through unchanged', function () {
    expect(roundTrip('just a string')).to.equal('just a string');
    expect(roundTrip({ code: 1 })).to.deep.equal({ code: 1 });
  });

  it('do not change the prototype for a `__proto__` key in the props', function () {
    const error = new Error('boom');
    const errorProps = JSON.parse(
      '{"__proto__": {"polluted": true}, "constructor": 1, "prototype": 2, "code": 3}',
    );

    const result = deserializeError({ error, errorProps }) as Error & {
      code: number;
    };

    expect(Object.getPrototypeOf(result)).to.equal(Error.prototype);
    expect(result).to.not.have.own.property('__proto__');
    expect(result).to.not.have.own.property('constructor');
    expect(result).to.not.have.own.property('prototype');
    expect(result.code).to.equal(3);
  });

  it('define props without running setters on the error', function () {
    const error = new Error('boom');
    let setterRan = false;
    Object.defineProperty(error, 'code', {
      set() {
        setterRan = true;
      },
      configurable: true,
    });

    const result = deserializeError({ error, errorProps: { code: 5 } }) as {
      code: number;
    };

    expect(setterRan).to.equal(false);
    expect(result.code).to.equal(5);
  });
});

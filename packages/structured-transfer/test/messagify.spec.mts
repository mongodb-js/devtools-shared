import { runInNewContext } from 'vm';
import { expect } from 'chai';
import type { Replacer } from '../dist/messagify.mjs';
import { getChild, messagify, setChild } from '../dist/messagify.mjs';

type Seen = { parent: object | undefined; key: unknown; value: object };

class RecordingReplacer implements Replacer {
  readonly seen: Seen[] = [];
  replace(parent: object | undefined, key: unknown, value: object): void {
    this.seen.push({ parent, key, value });
  }
}

function walk(value: unknown): Seen[] {
  const replacer = new RecordingReplacer();
  messagify(value, [replacer]);
  return replacer.seen;
}

describe('messagify', function () {
  it('return the deliverable it was given', function () {
    const deliverable = { a: 1 };
    expect(messagify(deliverable, [])).to.equal(deliverable);
  });

  it('report the message itself without a parent', function () {
    const deliverable = { a: 1 };
    expect(walk(deliverable)).to.deep.equal([
      { parent: undefined, key: undefined, value: deliverable },
    ]);
  });

  it('report where each object sits in objects, arrays and Map values', function () {
    const inObject = {};
    const inArray = {};
    const inMap = {};
    const array = [inArray];
    const map = new Map([['k', inMap]]);
    const deliverable = { inObject, array, map };

    const seen = walk(deliverable);

    expect(seen).to.deep.include({
      parent: deliverable,
      key: 'inObject',
      value: inObject,
    });
    expect(seen).to.deep.include({ parent: array, key: 0, value: inArray });
    expect(seen).to.deep.include({ parent: map, key: 'k', value: inMap });
  });

  it('walk into a Map and a Set made in another realm', function () {
    const { map, set } = runInNewContext(
      '({ map: new Map([["k", { inMap: true }]]), set: new Set([{ inSet: true }]) })',
    ) as { map: Map<string, object>; set: Set<object> };

    const values = walk({ map, set }).map(({ value }) => value);

    expect(values).to.include(map.get('k'));
    expect(values).to.include([...set][0]);
  });

  it('walk past a hole in a sparse array', function () {
    const first = {};
    const last = {};
    // eslint-disable-next-line no-sparse-arrays
    const deliverable = [first, , last];

    const values = walk(deliverable).map(({ value }) => value);

    expect(values).to.include(first);
    expect(values).to.include(last);
  });

  it('walk into a plain object made in another realm', function () {
    const deliverable = runInNewContext('({ nested: { deep: {} } })') as {
      nested: { deep: object };
    };

    const values = walk(deliverable).map(({ value }) => value);

    expect(values).to.include(deliverable.nested.deep);
  });

  it('report Map keys and Set members without a parent', function () {
    const mapKey = {};
    const setMember = {};
    const seen = walk({
      map: new Map([[mapKey, 1]]),
      set: new Set([setMember]),
    });

    const unplaced = seen.filter(({ parent }) => parent === undefined);
    expect(unplaced.map(({ value }) => value)).to.include.members([
      mapKey,
      setMember,
    ]);
  });

  it('report a shared object at every place it appears but walks into it once', function () {
    const leaf = {};
    const shared = { leaf };
    const deliverable = { a: shared, b: shared };

    const seen = walk(deliverable);

    expect(seen.filter(({ value }) => value === shared)).to.have.lengthOf(2);
    expect(seen.filter(({ value }) => value === leaf)).to.have.lengthOf(1);
  });

  it('do not walk into class instances', function () {
    class Thing {
      inner = {};
    }
    const thing = new Thing();

    const seen = walk({ thing });

    expect(seen.map(({ value }) => value)).to.not.include(thing.inner);
  });

  it('terminate on a cycle', function () {
    const deliverable: { self?: unknown } = {};
    deliverable.self = deliverable;

    expect(walk(deliverable)).to.have.lengthOf(2);
  });

  it('walk arrays too large to spread into a call', function () {
    const deliverable = Array.from({ length: 200_000 }, () => ({}));

    expect(walk(deliverable)).to.have.lengthOf(200_001);
  });

  describe('setChild and getChild', function () {
    it('set and read a `__proto__` key as an own property', function () {
      const parent = JSON.parse('{"__proto__": 1}') as object;

      setChild(parent, '__proto__', { replaced: true });

      expect(Object.getPrototypeOf(parent)).to.equal(Object.prototype);
      expect(getChild(parent, '__proto__')).to.deep.equal({ replaced: true });
    });

    it('do not read through the prototype', function () {
      expect(getChild({}, 'toString')).to.equal(undefined);
    });

    it('set and read Map entries', function () {
      const map = new Map<string, number>();

      setChild(map, 'k', 1);

      expect(getChild(map, 'k')).to.equal(1);
    });
  });
});

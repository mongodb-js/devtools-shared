import type { BSONValues } from '@mongodb-js/structured-transfer';
import {
  BSONReplacer,
  messagify,
  reviveBSON,
} from '@mongodb-js/structured-transfer';

export type TrackedPayload<T> = {
  data: T;
  bsonTypes: BSONValues;
};

export function trackBSON<T>(data: T): TrackedPayload<T> {
  const replacer = new BSONReplacer();
  messagify(data, [replacer]);
  return { data, bsonTypes: replacer.bsonValues };
}

export function untrackBSON<T>({ data, bsonTypes }: TrackedPayload<T>): T {
  reviveBSON(bsonTypes);
  return data;
}

/**
 * Every query, update and read option Understudy uses (store/query.ts), run
 * against the configured database. `npm test` runs it on SQLite and
 * `npm run test:mongo` on MongoDB: the same answers on both is what makes an
 * adapter correct.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.UNDERSTUDY_DB_NAME = 'understudy_test_queries';
const { dropAll, close, connect, ensureSchema } = await import('../src/store/db.js');
const { ObjectId } = await import('bson');

interface Thing {
  _id?: InstanceType<typeof ObjectId>;
  app: string;
  slug: string;
  n?: number;
  at?: Date;
  tags?: string[];
  steps?: { id?: string; ok: boolean; fp: string }[];
  nested?: { flow?: string; lost?: string[] };
  vars?: Record<string, string>;
  links?: { to: string }[];
}

const things = async () => (await connect()).collection<Thing>('things');
const slugs = async (filter: object, opts = {}) => (await (await things()).find(filter as never, opts).sort({ slug: 1 }).toArray()).map((t) => t.slug);

before(async () => {
  await dropAll();
  await ensureSchema();
  await (await things()).insertMany([
    { app: 'a', slug: 'one', n: 1, at: new Date('2026-01-01'), tags: ['x', 'y'], steps: [{ id: 's1', ok: true, fp: 'f1' }, { id: 's2', ok: false, fp: 'f2' }], nested: { flow: 'base' }, vars: { bundle: 'Family' } },
    { app: 'a', slug: 'two', n: 2, at: new Date('2026-02-01'), tags: ['y'], steps: [{ ok: true, fp: 'f2' }] },
    { app: 'a', slug: 'three', n: 3, steps: [] },
    { app: 'b', slug: 'one', n: 10 },
  ]);
});
after(async () => { try { await dropAll(); } finally { await close(); } });

test('equality: a field, a dotted path, an array element, a whole array, an embedded document', async () => {
  assert.deepEqual(await slugs({ app: 'a' }), ['one', 'three', 'two']);
  assert.deepEqual(await slugs({ 'nested.flow': 'base' }), ['one']);
  assert.deepEqual(await slugs({ tags: 'y' }), ['one', 'two'], 'an array matches any element');
  assert.deepEqual(await slugs({ tags: ['y'] }), ['two'], 'or the whole array');
  assert.deepEqual(await slugs({ vars: { bundle: 'Family' } }), ['one']);
  assert.deepEqual(await slugs({ 'nested.flow': null, app: 'a' }), ['three', 'two'], 'null matches missing');
});

test('$exists, through arrays and by index', async () => {
  assert.deepEqual(await slugs({ app: 'a', vars: { $exists: false } }), ['three', 'two']);
  assert.deepEqual(await slugs({ 'steps.0': { $exists: true } }), ['one', 'two']);
  assert.deepEqual(await slugs({ 'steps.0': { $exists: true }, 'steps.id': { $exists: false } }), ['two']);
});

test('$in $nin $ne $gt $lt, $regex, $elemMatch, $and $or', async () => {
  assert.deepEqual(await slugs({ app: 'a', slug: { $in: ['one', 'three'] } }), ['one', 'three']);
  assert.deepEqual(await slugs({ app: 'a', tags: { $in: ['x'] } }), ['one']);
  assert.deepEqual(await slugs({ app: 'a', slug: { $nin: ['one'] } }), ['three', 'two']);
  assert.deepEqual(await slugs({ app: 'a', 'nested.flow': { $ne: 'base' } }), ['three', 'two'], '$ne matches missing');
  assert.deepEqual(await slugs({ n: { $gt: 1, $lt: 10 } }), ['three', 'two']);
  assert.deepEqual(await slugs({ at: { $gt: new Date('2026-01-15') } }), ['two']);
  assert.deepEqual(await slugs({ slug: { $regex: '^T', $options: 'i' } }), ['three', 'two']);
  assert.deepEqual(await slugs({ steps: { $elemMatch: { fp: 'f2', ok: false } } }), ['one']);
  assert.deepEqual(await slugs({ app: 'a', $or: [{ n: 1 }, { n: 3 }] }), ['one', 'three']);
  assert.deepEqual(await slugs({ $and: [{ app: 'a' }, { $or: [{ tags: 'x' }, { n: 2 }] }] }), ['one', 'two']);
});

test('by id, projection, sort, limit, count, distinct', async () => {
  const c = await things();
  const one = (await c.findOne({ app: 'a', slug: 'one' }))!;
  assert.equal((one._id as { _bsontype?: string })._bsontype, 'ObjectId', 'an id comes back as an ObjectId (the driver and Understudy load different copies of bson, so not instanceof)');
  assert.ok(one.at instanceof Date, 'dates come back as dates');
  assert.equal((await c.findOne({ _id: one._id }))?.slug, 'one');
  assert.deepEqual(await slugs({ app: 'a', _id: { $ne: one._id } }), ['three', 'two']);

  const picked = (await c.findOne({ _id: one._id }, { projection: { slug: 1 } }))!;
  assert.deepEqual(Object.keys(picked).sort(), ['_id', 'slug']);
  const dropped = (await c.findOne({ _id: one._id }, { projection: { steps: 0, tags: 0 } }))!;
  assert.equal('steps' in dropped || 'tags' in dropped, false);
  assert.equal(dropped.slug, 'one');

  assert.deepEqual((await c.find({ app: 'a' }).sort({ n: -1 }).limit(2).toArray()).map((t) => t.slug), ['three', 'two']);
  assert.deepEqual((await c.find({}).sort({ app: -1, n: 1 }).toArray()).map((t) => `${t.app}${t.n}`), ['b10', 'a1', 'a2', 'a3']);
  assert.equal((await c.findOne({ app: 'a' }, { sort: { at: -1 } }))?.slug, 'two', 'missing sorts first, so last when descending');
  assert.equal((await c.find({ app: 'a' }).sort({ n: 1 }).limit(1).next())?.slug, 'one');
  assert.equal(await c.countDocuments({ app: 'a' }), 3);
  assert.equal(await c.countDocuments({ app: 'a' }, { limit: 1 }), 1);
  assert.deepEqual(((await c.distinct('app')) as string[]).sort(), ['a', 'b']);
  const seen: string[] = [];
  for await (const t of c.find({ app: 'b' })) seen.push(t.slug);
  assert.deepEqual(seen, ['one']);
});

test('updates: $set (dotted) $unset $inc $addToSet; updateMany; upsert with $setOnInsert', async () => {
  const c = await things();
  await assert.rejects(c.updateOne({ app: 'a', slug: 'two' }, { $set: { n: 20 }, $inc: { n: 1 } }), /conflict/, 'one field, two changes');
  await c.updateOne({ app: 'a', slug: 'two' }, { $set: { 'nested.flow': 'other', n: 20 }, $unset: { tags: '' } });
  let two = (await c.findOne({ app: 'a', slug: 'two' }))!;
  assert.deepEqual([two.nested, two.n, 'tags' in two], [{ flow: 'other' }, 20, false]);

  await c.updateOne({ app: 'a', slug: 'two' }, { $inc: { n: 5 }, $addToSet: { links: { to: 'p' } } });
  await c.updateOne({ app: 'a', slug: 'two' }, { $addToSet: { links: { to: 'p' } } });
  two = (await c.findOne({ app: 'a', slug: 'two' }))!;
  assert.equal(two.n, 25);
  assert.deepEqual(two.links, [{ to: 'p' }], '$addToSet adds once');

  assert.equal((await c.updateMany({ app: 'a', n: { $lt: 10 } }, { $set: { tags: ['low'] } })).matchedCount, 2);
  assert.deepEqual(await slugs({ tags: 'low' }), ['one', 'three']);

  const miss = await c.updateOne({ app: 'c', slug: 'new' }, { $set: { n: 1 }, $setOnInsert: { tags: ['fresh'] } }, { upsert: true });
  assert.equal(miss.matchedCount, 0);
  const made = (await c.findOne({ app: 'c' }))!;
  assert.deepEqual([made.slug, made.n, made.tags], ['new', 1, ['fresh']], 'an upsert starts from the filter');
  await c.updateOne({ app: 'c', slug: 'new' }, { $set: { n: 2 }, $setOnInsert: { tags: ['again'] } }, { upsert: true });
  assert.deepEqual((await c.findOne({ app: 'c' }))!.tags, ['fresh'], '$setOnInsert only on insert');

  await c.bulkWrite([
    { updateOne: { filter: { app: 'c', slug: 'new' }, update: { $inc: { n: 1 } }, upsert: true } },
    { updateOne: { filter: { app: 'c', slug: 'newer' }, update: { $inc: { n: 1 } }, upsert: true } },
  ]);
  assert.deepEqual((await c.find({ app: 'c' }).sort({ slug: 1 }).toArray()).map((t) => t.n), [3, 1]);
});

test('replace, delete, and unique keys', async () => {
  const c = await things();
  const flows = (await connect()).collection<{ app: string; slug: string; variant?: string }>('flows');
  await flows.insertOne({ app: 'a', slug: 'f' });
  await flows.insertOne({ app: 'a', slug: 'f', variant: 'v' });
  await assert.rejects(flows.insertOne({ app: 'a', slug: 'f' }), /duplicate key/, 'one main flow per name');

  await c.replaceOne({ app: 'b', slug: 'one' }, { app: 'b', slug: 'uno' });
  assert.equal((await c.findOne({ app: 'b' }))!.slug, 'uno');
  assert.equal((await c.findOne({ app: 'b' }))!.n, undefined, 'a replacement replaces');
  await c.replaceOne({ _id: 'fixed' as never }, { app: 'd', slug: 'byid' }, { upsert: true });
  assert.equal((await c.findOne({ app: 'd' }))!._id as unknown, 'fixed');

  assert.equal((await c.deleteOne({ app: 'b' })).deletedCount, 1);
  assert.equal((await c.deleteOne({ app: 'b' })).deletedCount, 0);
  assert.equal(await c.countDocuments({ app: 'b' }), 0);
  const { insertedId } = await c.insertOne({ app: 'e', slug: 'x' });
  assert.equal((insertedId as unknown as { _bsontype?: string })._bsontype, 'ObjectId');
});

test('ids and dates stay themselves: inserted with their own _id, or set by an update', async () => {
  const t = await things();
  const own = new ObjectId();
  const ref = new ObjectId();
  const at = new Date('2026-12-03T10:00:00Z');
  await t.insertOne({ _id: own, app: 'ids', slug: 'own-id', at });
  await t.updateOne({ _id: own }, { $set: { nested: { flow: 'x' }, ref, refs: [ref] } as never });
  const back = (await t.findOne({ _id: own })) as unknown as { _id: unknown; at: unknown; ref: unknown; refs: unknown[] };
  // Not instanceof: MongoDB's driver returns its own copy of the class.
  const isId = (v: unknown, of: InstanceType<typeof ObjectId>) => (v as { _bsontype?: string })._bsontype === 'ObjectId' && String(v) === of.toHexString();
  assert.ok(isId(back._id, own), `_id came back as ${JSON.stringify(back._id)}`);
  assert.ok(isId(back.ref, ref), 'an ObjectId set by $set');
  assert.ok(isId(back.refs[0], ref), 'and one inside an array');
  assert.ok(back.at instanceof Date && +back.at === +at);
  await t.deleteOne({ _id: own });
});

/**
 * MongoDB-style queries and updates, run over plain documents in memory —
 * for any database that stores Understudy's documents but can't run these
 * itself (SQLite, and the next ones).
 *
 * Only what Understudy uses, with MongoDB's meaning, so every adapter behaves
 * like the MongoDB one:
 *
 *   filters   field equality (dotted paths, an array matches any element),
 *             $exists $eq $ne $in $nin $gt $gte $lt $lte $regex $elemMatch $and $or
 *   updates   $set $unset $inc $addToSet $setOnInsert
 *   reads     projection (include or exclude), sort, limit
 *
 * Anything else throws, naming it — a new query must be added here (and
 * tested) before it is used, or it would silently match the wrong documents.
 */

import { ObjectId } from 'bson';
import type { Document } from './adapter.js';

type Doc = Record<string, unknown>;

const isPlain = (v: unknown): v is Doc =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof ObjectId) && !(v instanceof RegExp);
/**
 * A deep copy of a document or value: arrays and plain objects copied, Dates
 * copied, and everything else — ObjectIds, RegExps, other BSON values — kept
 * as itself, since nothing changes them in place. `structuredClone` would
 * turn an ObjectId into a plain object, so a document inserted with its own
 * id, or an id set by an update, came back as one.
 */
export function clone<T>(v: T): T {
  if (v instanceof Date) return new Date(v.getTime()) as T;
  if (Array.isArray(v)) return v.map(clone) as T;
  if (v && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) as T;
  }
  return v;
}

const isOperators = (v: unknown): v is Doc => isPlain(v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => k.startsWith('$'));

// --- reading a path --------------------------------------------------------------

/**
 * Every value a dotted path reaches. Through an array, a name looks inside each
 * element (`steps.id`) and a number picks one (`steps.0`). A missing field is
 * `undefined`.
 */
function reach(value: unknown, parts: string[]): unknown[] {
  if (!parts.length) return [value];
  const [head, ...rest] = parts as [string, ...string[]];
  if (Array.isArray(value)) {
    if (/^\d+$/.test(head)) return reach(value[Number(head)], rest);
    const inside = value.flatMap((el) => (isPlain(el) ? reach(el, parts) : []));
    return inside.length ? inside : [undefined];
  }
  if (isPlain(value)) return reach(value[head], rest);
  return [undefined];
}

/** The values a path reaches, with arrays opened up: what a condition is tested against. */
function candidates(doc: Doc, path: string): unknown[] {
  const found = reach(doc, path.split('.'));
  return [...found, ...found.flatMap((v) => (Array.isArray(v) ? v : []))];
}

// --- comparing -------------------------------------------------------------------

export function same(a: unknown, b: unknown): boolean {
  if (a instanceof ObjectId || b instanceof ObjectId) return a instanceof ObjectId && b instanceof ObjectId && a.equals(b);
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isPlain(a) && isPlain(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => same(a[k], b[k]));
  }
  return a === b;
}

/** MongoDB's order across types, for sorting: missing and null first, then numbers, strings, objects, arrays, ids, booleans, dates. */
const RANK = (v: unknown): number =>
  v === undefined || v === null ? 0 : typeof v === 'number' ? 1 : typeof v === 'string' ? 2 : Array.isArray(v) ? 4 : v instanceof ObjectId ? 5 : typeof v === 'boolean' ? 6 : v instanceof Date ? 7 : isPlain(v) ? 3 : 8;

export function compare(a: unknown, b: unknown): number {
  const ra = RANK(a);
  const rb = RANK(b);
  if (ra !== rb) return ra - rb;
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (a instanceof ObjectId && b instanceof ObjectId) return a.toHexString() < b.toHexString() ? -1 : a.toHexString() > b.toHexString() ? 1 : 0;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  return 0;
}

/** $gt and friends compare only values of the same kind, as MongoDB does. */
const comparable = (a: unknown, b: unknown) => RANK(a) === RANK(b) && RANK(a) !== 0;

// --- filters ---------------------------------------------------------------------

/** Does the document match the filter? */
export function matches(doc: Doc, filter: Document): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$and') { if (!(cond as Document[]).every((f) => matches(doc, f))) return false; continue; }
    if (key === '$or') { if (!(cond as Document[]).some((f) => matches(doc, f))) return false; continue; }
    if (key.startsWith('$')) throw new Error(`query operator ${key} is not supported here — see store/query.ts`);
    if (!fieldMatches(doc, key, cond)) return false;
  }
  return true;
}

function equals(doc: Doc, path: string, want: unknown): boolean {
  const found = candidates(doc, path);
  // `field: null` matches a field that is missing, as in MongoDB.
  if (want === null) return found.some((v) => v === null || v === undefined);
  return found.some((v) => same(v, want));
}

function fieldMatches(doc: Doc, path: string, cond: unknown): boolean {
  if (!isOperators(cond)) return equals(doc, path, cond);
  return Object.entries(cond).every(([op, arg]) => {
    switch (op) {
      case '$eq': return equals(doc, path, arg);
      case '$ne': return !equals(doc, path, arg);
      case '$in': return (arg as unknown[]).some((a) => equals(doc, path, a));
      case '$nin': return !(arg as unknown[]).some((a) => equals(doc, path, a));
      case '$exists': return reach(doc, path.split('.')).some((v) => v !== undefined) === Boolean(arg);
      case '$gt': return candidates(doc, path).some((v) => comparable(v, arg) && compare(v, arg) > 0);
      case '$gte': return candidates(doc, path).some((v) => comparable(v, arg) && compare(v, arg) >= 0);
      case '$lt': return candidates(doc, path).some((v) => comparable(v, arg) && compare(v, arg) < 0);
      case '$lte': return candidates(doc, path).some((v) => comparable(v, arg) && compare(v, arg) <= 0);
      case '$regex': {
        const re = arg instanceof RegExp ? arg : new RegExp(String(arg), String(cond.$options ?? ''));
        return candidates(doc, path).some((v) => typeof v === 'string' && re.test(v));
      }
      case '$options': return true; // read with $regex
      case '$elemMatch':
        return reach(doc, path.split('.')).some((v) => Array.isArray(v) && v.some((el) => isPlain(el) && matches(el, arg as Document)));
      default: throw new Error(`query operator ${op} is not supported here — see store/query.ts`);
    }
  });
}

// --- updates ---------------------------------------------------------------------

function setPath(doc: Doc, path: string, value: unknown): void {
  const parts = path.split('.');
  let at: Doc = doc;
  for (const p of parts.slice(0, -1)) {
    if (!isPlain(at[p]) && !Array.isArray(at[p])) at[p] = {};
    at = at[p] as Doc;
  }
  at[parts.at(-1)!] = value;
}

function unsetPath(doc: Doc, path: string): void {
  const parts = path.split('.');
  let at: unknown = doc;
  for (const p of parts.slice(0, -1)) {
    at = isPlain(at) || Array.isArray(at) ? (at as Doc)[p] : undefined;
    if (at === undefined) return;
  }
  if (isPlain(at)) delete at[parts.at(-1)!];
}

const getPath = (doc: Doc, path: string): unknown => reach(doc, path.split('.'))[0];

/** Apply an update to a document, in place. `inserting`: it is a new document from an upsert. */
export function applyUpdate(doc: Doc, update: Document, inserting = false): void {
  // As in MongoDB: one update can't touch a field twice, or a field and a field inside it.
  const paths = Object.values(update).flatMap((fields) => Object.keys(fields as Doc));
  for (const a of paths) {
    const b = paths.find((p) => p !== a ? p.startsWith(`${a}.`) : paths.indexOf(p) !== paths.lastIndexOf(p));
    if (b) throw new Error(`Updating the path '${b}' would create a conflict at '${a}'`);
  }
  for (const [op, fields] of Object.entries(update)) {
    for (const [path, value] of Object.entries(fields as Doc)) {
      switch (op) {
        case '$set': setPath(doc, path, clone(value)); break;
        case '$setOnInsert': if (inserting) setPath(doc, path, clone(value)); break;
        case '$unset': unsetPath(doc, path); break;
        case '$inc': setPath(doc, path, (Number(getPath(doc, path) ?? 0)) + Number(value)); break;
        case '$addToSet': {
          const list = getPath(doc, path);
          if (list !== undefined && !Array.isArray(list)) throw new Error(`$addToSet: ${path} is not an array`);
          const arr = (list as unknown[] | undefined) ?? [];
          if (!arr.some((x) => same(x, value))) arr.push(clone(value));
          setPath(doc, path, arr);
          break;
        }
        default: throw new Error(`update operator ${op} is not supported here — see store/query.ts`);
      }
    }
  }
}

/** The document an upsert starts from: the filter's plain equalities (`{app, slug}`), as MongoDB does. */
export function seedFrom(filter: Document): Doc {
  const doc: Doc = {};
  for (const [k, v] of Object.entries(filter)) {
    if (k.startsWith('$') || isOperators(v)) continue;
    setPath(doc, k, clone(v));
  }
  return doc;
}

// --- reading ---------------------------------------------------------------------

/** Keep only the fields asked for (`{a: 1}`; `_id` too unless `_id: 0`), or drop some (`{a: 0}`). */
export function project<T extends Doc>(doc: T, projection: Record<string, 0 | 1> | undefined): T {
  if (!projection || !Object.keys(projection).length) return doc;
  const including = Object.entries(projection).some(([k, v]) => k !== '_id' && v);
  if (!including) {
    const out = clone(doc);
    for (const [k, v] of Object.entries(projection)) if (!v) unsetPath(out, k);
    return out;
  }
  const out: Doc = {};
  if (projection._id !== 0 && doc._id !== undefined) out._id = doc._id;
  for (const [k, v] of Object.entries(projection)) {
    if (!v || k === '_id') continue;
    const value = getPath(doc, k);
    if (value !== undefined) setPath(out, k, clone(value));
  }
  return out as T;
}

export function sortBy<T extends Doc>(docs: T[], by: Record<string, 1 | -1> | undefined): T[] {
  if (!by) return docs;
  const keys = Object.entries(by);
  return [...docs].sort((a, b) => {
    for (const [k, dir] of keys) {
      const c = compare(getPath(a, k), getPath(b, k));
      if (c) return c * dir;
    }
    return 0;
  });
}

/** How alike two vectors are, scored as MongoDB's vector search scores it: (1 + cosine) / 2, from 0 to 1. */
export function similarity(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return (1 + dot / (Math.sqrt(na * nb) || 1)) / 2;
}

/** Rank documents by `similarity` to `vector`. */
export function nearest<T extends Doc>(docs: T[], vector: number[], limit: number): (T & { score: number })[] {
  return docs
    .filter((d) => Array.isArray(d.embedding) && (d.embedding as number[]).length === vector.length)
    .map((d) => {
      const { embedding, ...rest } = d;
      return { ...(rest as T), score: similarity(embedding as number[], vector) };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

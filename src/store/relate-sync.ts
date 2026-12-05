/**
 * Moving memory between the Relate store's working copy (SQLite) and its
 * Relate file — see store/relatedb.ts for why there are two.
 *
 *   flush    working copy → a new .rl, written beside the old one and renamed
 *            over it, so the file is never half written: every document as a
 *            node (its JSON in `doc`), and the graph between them
 *   hydrate  .rl → a new working copy, from the documents alone
 *
 * Run as a child process (`node relate-sync.js flush|hydrate <rl> <work>
 * <prefix> [--force]`): Relate keeps a file locked until the process that
 * opened it ends, and the process holding the working copy may live for hours
 * (the MCP server). Exit codes: 0 done, 3 another flush is running, 4 the .rl
 * changed since this working copy last saw it (`--force` overwrites it).
 *
 * In the file, beside each document's own properties:
 *
 *   (:Flow)-[:IN_APP]->(:App)
 *   (:Flow)-[:REQUIRES|ESTABLISHES]->(:State {app, name})
 *   (:Flow)-[:CUT_FROM {steps}]->(:Flow)     (:Flow)-[:BUILT_FROM {at}]->(:Flow)
 *   (:Flow)-[:STARTS_ON|ENDS_ON]->(:Page)    (:Page)-[:LINKS_TO {role, name, source}]->(:Page)
 *   (:Run)-[:RAN]->(:Flow)                   (:Run)-[:RAISED]->(:Finding)
 *   (:Understudy {format, flushedAt})        one, saying what wrote the file
 */

import { existsSync, linkSync, renameSync, rmSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { EJSON } from 'bson';
import { SCHEMA, type Adapter } from './adapter.js';
import { openSqlite } from './sqlite.js';
import { mergeLinks } from '../memory/pages.js';
import { partNames } from '../flows/assemble.js';
import type { Finding, Flow, Page, Run } from './types.js';

type Doc = Record<string, unknown>;
type Run_ = (cypher: string, params?: Record<string, unknown>) => Record<string, unknown>[];

/** Every collection that holds memory. */
export const COLLECTIONS = [...Object.keys(SCHEMA.unique)];
const LABEL: Record<string, string> = { apps: 'App', flows: 'Flow', pages: 'Page', notes: 'Note', findings: 'Finding', runs: 'Run', meta: 'Meta' };
const FORMAT = 1;

const toJson = (v: unknown) => EJSON.stringify(v, { relaxed: true });
const fromJson = (s: string) => EJSON.parse(s, { relaxed: true }) as Doc;

/** The working copy's own record of what it has written and flushed. Lives in its `relate_sync` collection. */
export interface SyncState { _id: 'sync'; writes: number; flushedWrites: number; rl?: { size: number; mtimeMs: number } }

export const fileStamp = (path: string) => {
  try { const s = statSync(path); return { size: s.size, mtimeMs: s.mtimeMs }; } catch { return undefined; }
};
const sameStamp = (a?: SyncState['rl'], b?: SyncState['rl']) => (!a && !b) || (!!a && !!b && a.size === b.size && a.mtimeMs === b.mtimeMs);

async function relateLib() {
  try {
    const m = (await import('@relate/relate')) as unknown as { default?: typeof import('@relate/relate') } & typeof import('@relate/relate');
    return m.default ?? m;
  } catch (e) {
    throw new Error(`the Relate store needs @relate/relate (npm install @relate/relate): ${(e as Error).message.split('\n')[0]}`);
  }
}

// --- flush -------------------------------------------------------------------------

export type FlushResult = { ok: true; documents: number } | { ok: false; busy: true } | { ok: false; diverged: true };

export async function flush(rl: string, work: string, prefix: string, opts: { force?: boolean } = {}): Promise<FlushResult> {
  const lock = `${work}.flush-lock`;
  if (!takeLock(lock)) return { ok: false, busy: true };
  const db = await openSqlite(work, prefix);
  try {
    const sync = db.collection<SyncState>('relate_sync');
    const state = (await sync.findOne({ _id: 'sync' })) ?? { _id: 'sync' as const, writes: 0, flushedWrites: 0 };
    if (!opts.force && !sameStamp(fileStamp(rl), state.rl) && state.rl !== undefined) return { ok: false, diverged: true };

    const docs = await readAll(db);
    // Relate picks single-file storage by the .rl ending, so the copy being built ends in it too.
    const tmp = join(dirname(rl), `.${basename(rl, '.rl')}.${process.pid}.tmp.rl`);
    rmSync(tmp, { recursive: true, force: true });
    const { Database } = await relateLib();
    const conn = Database.open(tmp).connect();
    const run: Run_ = (cypher, params = {}) => conn.query(cypher, params as never).rows;
    write(run, docs);
    renameSync(tmp, rl); // whole, or not at all

    await sync.updateOne({ _id: 'sync' }, { $set: { rl: fileStamp(rl)!, flushedWrites: state.writes } }, { upsert: true });
    return { ok: true, documents: Object.values(docs).reduce((n, d) => n + d.length, 0) };
  } finally {
    await db.close();
    unlinkSync(lock);
  }
}

/** A lock file only one flush can create; one left by a flush that died over a minute ago is taken over. */
function takeLock(path: string): boolean {
  try {
    writeFileSync(path, String(process.pid), { flag: 'wx' });
    return true;
  } catch {
    const age = Date.now() - (fileStamp(path)?.mtimeMs ?? 0);
    if (age < 60_000) return false;
    rmSync(path, { force: true });
    try { writeFileSync(path, String(process.pid), { flag: 'wx' }); return true; } catch { return false; }
  }
}

async function readAll(db: Adapter): Promise<Record<string, Doc[]>> {
  const out: Record<string, Doc[]> = {};
  for (const name of COLLECTIONS) out[name] = (await db.collection<Doc>(name).find({}).toArray()) as Doc[];
  return out;
}

/** The documents as nodes, then the graph between them. */
function write(run: Run_, docs: Record<string, Doc[]>): void {
  run('CREATE (:Understudy {format: $format, flushedAt: $at})', { format: FORMAT, at: new Date().toISOString() });

  const key = (name: string, d: Doc) => `${name}:${toJson(d._id)}`;
  const props: Record<string, (d: Doc) => Doc> = {
    apps: (d) => ({ slug: d.slug, name: d.name }),
    flows: (d) => ({ slug: d.slug, title: d.title, intent: d.intent, kind: d.kind, variant: d.variant ?? null, destructive: d.destructive, proven: d.proven !== false }),
    pages: (d) => ({ sig: d.sig, urlPattern: d.urlPattern }),
    notes: (d) => ({ kind: d.kind, title: d.title ?? null, text: d.text }),
    findings: (d) => ({ kind: d.kind, severity: d.severity, status: d.status, statement: d.statement, fingerprint: d.fingerprint, occurrences: d.occurrences }),
    runs: (d) => ({ goal: d.goal, mode: d.mode, status: d.status, variant: d.variant ?? null, startedAt: (d.startedAt as Date | undefined)?.toISOString() ?? null }),
    meta: () => ({}),
  };
  for (const name of COLLECTIONS) {
    const nodes = docs[name]!.map((d) => ({ key: key(name, d), collection: name, app: (d.app as string | undefined) ?? null, doc: toJson(d), ...props[name]!(d) }));
    for (let i = 0; i < nodes.length; i += 200) run(`UNWIND $nodes AS n CREATE (x:${LABEL[name]}) SET x = n`, { nodes: nodes.slice(i, i + 200) });
  }

  // Lookups for the edges: documents by what other documents call them.
  const flows = docs.flows as unknown as Flow[];
  const flowKey = (app: string, slug: string, variant?: string) => {
    const f = flows.find((x) => x.app === app && x.slug === slug && x.variant === variant) ?? flows.find((x) => x.app === app && x.slug === slug && !x.variant);
    return f && key('flows', f as unknown as Doc);
  };
  const pageKeys = new Map((docs.pages as unknown as Page[]).map((p) => [`${p.app} ${p.sig}`, key('pages', p as unknown as Doc)]));
  const stubPages = new Map<string, { key: string; app: string; sig: string }>();
  const pageKey = (app: string, sig: string) => {
    const k = pageKeys.get(`${app} ${sig}`);
    if (k) return k;
    const stub = `page:${app} ${sig}`;
    stubPages.set(stub, { key: stub, app, sig });
    return stub;
  };
  const states = new Map<string, { key: string; app: string; name: string }>();
  const stateKey = (app: string, name: string) => {
    const k = `state:${app} ${name}`;
    states.set(k, { key: k, app, name });
    return k;
  };
  const appKeys = new Map((docs.apps as Doc[]).map((a) => [a.slug as string, key('apps', a)]));
  const findingKeys = new Map((docs.findings as unknown as Finding[]).map((f) => [`${f.app} ${f.fingerprint}`, key('findings', f as unknown as Doc)]));

  type Edge = { from: string; to: string; props?: Doc };
  const edges: Record<string, { from: string; to: string; list: Edge[] }> = {
    IN_APP: { from: 'Flow', to: 'App', list: [] },
    REQUIRES: { from: 'Flow', to: 'State', list: [] },
    ESTABLISHES: { from: 'Flow', to: 'State', list: [] },
    CUT_FROM: { from: 'Flow', to: 'Flow', list: [] },
    BUILT_FROM: { from: 'Flow', to: 'Flow', list: [] },
    STARTS_ON: { from: 'Flow', to: 'Page', list: [] },
    ENDS_ON: { from: 'Flow', to: 'Page', list: [] },
    LINKS_TO: { from: 'Page', to: 'Page', list: [] },
    RAN: { from: 'Run', to: 'Flow', list: [] },
    RAISED: { from: 'Run', to: 'Finding', list: [] },
  };
  const add = (type: string, from: string | undefined, to: string | undefined, props?: Doc) => {
    if (from && to) edges[type]!.list.push({ from, to, ...(props ? { props } : {}) });
  };

  for (const f of flows) {
    const k = key('flows', f as unknown as Doc);
    add('IN_APP', k, appKeys.get(f.app));
    for (const s of f.requires ?? []) add('REQUIRES', k, stateKey(f.app, s));
    for (const s of f.establishes ?? []) add('ESTABLISHES', k, stateKey(f.app, s));
    if (f.from) add('CUT_FROM', k, flowKey(f.app, f.from.flow), { steps: f.from.steps });
    // A part is used as this flow's variant has it, if it has one.
    partNames(f.parts ?? []).forEach((part, at) => add('BUILT_FROM', k, (f.variant && flowKey(f.app, `${part}@${f.variant}`, f.variant)) || flowKey(f.app, part), { at }));
    if (f.startState) add('STARTS_ON', k, pageKey(f.app, f.startState));
    if (f.endState) add('ENDS_ON', k, pageKey(f.app, f.endState));
  }
  for (const p of docs.pages as unknown as Page[]) {
    for (const l of mergeLinks(p.links ?? [])) {
      add('LINKS_TO', key('pages', p as unknown as Doc), pageKey(p.app, l.to), { role: l.via.role, name: l.via.name, source: l.source ?? null });
    }
  }
  for (const r of docs.runs as unknown as Run[]) {
    const k = key('runs', r as unknown as Doc);
    for (const slug of r.plan) add('RAN', k, flowKey(r.app, slug, r.variant));
    for (const fp of r.findings ?? []) add('RAISED', k, findingKeys.get(`${r.app} ${fp}`));
  }

  // Nodes that aren't documents: states, and pages only linked to.
  if (states.size) run('UNWIND $nodes AS n CREATE (x:State) SET x = n', { nodes: [...states.values()] });
  if (stubPages.size) run('UNWIND $nodes AS n CREATE (x:Page) SET x = n', { nodes: [...stubPages.values()] });
  for (const [type, e] of Object.entries(edges)) {
    for (let i = 0; i < e.list.length; i += 200) {
      run(`UNWIND $edges AS e MATCH (a:${e.from} {key: e.from}) MATCH (b:${e.to} {key: e.to}) CREATE (a)-[r:${type}]->(b) SET r = coalesce(e.props, {})`,
        { edges: e.list.slice(i, i + 200) });
    }
  }
}

// --- hydrate -----------------------------------------------------------------------

/**
 * A new working copy from the .rl's documents, made beside it and linked into
 * place only if none appeared meanwhile — two processes starting at once both
 * build one, and the second's is thrown away.
 */
export async function hydrate(rl: string, work: string, prefix: string): Promise<{ documents: number; created: boolean }> {
  const tmp = `${work}.${process.pid}.hydrating`;
  rmSync(tmp, { force: true });
  let documents = 0;
  const db = await openSqlite(tmp, prefix);
  try {
    if (existsSync(rl)) {
      const { Database } = await relateLib();
      const rows = Database.open(rl, { readOnly: true }).connect().query('MATCH (n) WHERE n.doc IS NOT NULL RETURN n.collection AS c, n.doc AS doc').rows;
      const byCollection = new Map<string, Doc[]>();
      for (const r of rows) byCollection.set(r.c as string, [...(byCollection.get(r.c as string) ?? []), fromJson(r.doc as string)]);
      for (const [name, list] of byCollection) {
        if (!COLLECTIONS.includes(name)) continue;
        await db.collection<Doc>(name).insertMany(list as never);
        documents += list.length;
      }
    }
    await db.collection<SyncState>('relate_sync').insertOne({ _id: 'sync', writes: 0, flushedWrites: 0, ...(fileStamp(rl) ? { rl: fileStamp(rl)! } : {}) } as never);
  } finally {
    await db.close();
  }
  // Closing the last connection folds its WAL into the file; one left with pages in it would be lost by the link below.
  if ((fileStamp(`${tmp}-wal`)?.size ?? 0) > 0) throw new Error(`hydrating ${work}: SQLite left unsaved pages in ${tmp}-wal`);
  rmSync(`${tmp}-shm`, { force: true });
  rmSync(`${tmp}-wal`, { force: true });
  let created = true;
  try { linkSync(tmp, work); } catch { created = false; }
  rmSync(tmp, { force: true });
  return { documents, created };
}

// --- as a child process ------------------------------------------------------------

if (process.argv[1] && /relate-sync\.(ts|js)$/.test(process.argv[1])) {
  const [mode, rl, work, prefix] = process.argv.slice(2);
  const force = process.argv.includes('--force');
  (async () => {
    if (mode === 'hydrate') {
      const r = await hydrate(rl!, work!, prefix!);
      process.stdout.write(JSON.stringify(r));
      return 0;
    }
    const r = await flush(rl!, work!, prefix!, { force });
    process.stdout.write(JSON.stringify(r));
    return r.ok ? 0 : 'busy' in r ? 3 : 4;
  })().then((code) => process.exit(code), (e: Error) => { process.stderr.write(`${e.message}\n`); process.exit(1); });
}

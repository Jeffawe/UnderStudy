/**
 * What pages looked like: each page's controls (core/outline.ts) kept on the
 * page map whenever a run or a session sees it, so the next visit can say what
 * is different — "a follow-up question appeared on /intake" — instead of an
 * agent re-reading the whole page, or trusting a flow recorded against a page
 * that has since changed.
 *
 * Kept per page fingerprint (`sig`); compared across fingerprints of the same
 * address, because a page that changed usually changed its fingerprint too.
 */

import { collections } from '../store/db.js';
import { pageOf } from '../core/sig.js';
import { diffOutline, type Control, type OutlineDiff } from '../core/outline.js';
import type { UpdateOne } from '../store/adapter.js';
import type { Flow, Page } from '../store/types.js';

type Link = Page['links'][number];
const TRUST = { run: 2, agent: 1 } as const;

/**
 * A page's links, one per destination and control, each with the strongest
 * evidence for it. Writers only ever add (`$addToSet`, the same on every
 * database): a run adds `source: 'run'`. Older memory may hold links an
 * agent's seam answer gave (`source: 'agent'`, no longer written) and links
 * from before either was kept (none). So one link can be stored up to three
 * times; a run walking one of those makes it a walked link, with nothing
 * rewritten.
 */
export function mergeLinks(links: Link[]): Link[] {
  const best = new Map<string, Link>();
  for (const l of links) {
    const key = JSON.stringify([l.to, l.via.role, l.via.name]);
    const had = best.get(key);
    if (!had || (l.source ? TRUST[l.source] : 0) > (had.source ? TRUST[had.source] : 0)) best.set(key, l); // keeps its first place
  }
  return [...best.values()];
}

/** The write that records a page seen at `at` — and what it looked like, when known, so the next visit can say what changed. */
export const pageSeen = (app: string, sig: string, at: Date, outline?: Control[]): UpdateOne<Page> => ({
  updateOne: {
    filter: { app, sig },
    update: { $set: { lastSeen: at, ...(outline ? { outline, outlineAt: at } : {}) }, $setOnInsert: { app, sig, urlPattern: pageOf(sig), links: [], firstSeen: at } },
    upsert: true,
  },
});

/** Keep what a page looks like now. */
export async function rememberOutline(app: string, sig: string, outline: Control[], at = new Date()): Promise<void> {
  const { pages } = await collections();
  await pages.bulkWrite([pageSeen(app, sig, at, outline)]);
}

export interface PageChange extends OutlineDiff {
  /** The page's address pattern. */
  page: string;
  /** When it was last seen looking different from now. */
  since: string;
}

/**
 * What differs on this page from the last time it was seen looking otherwise:
 * the newest kept outline of the same address under another fingerprint.
 * Nothing when it has never been seen, or never seen any other way.
 */
export async function changesSince(app: string, sig: string, outline: Control[]): Promise<PageChange | undefined> {
  const { pages } = await collections();
  const before = await pages.findOne(
    { app, urlPattern: pageOf(sig), sig: { $ne: sig }, outline: { $exists: true } },
    { sort: { outlineAt: -1 }, projection: { outline: 1, outlineAt: 1 } },
  );
  if (!before?.outline) return undefined;
  const d = diffOutline(before.outline, outline, 12);
  if (!d.appeared.length && !d.gone.length && !d.changed.length) return undefined;
  return { page: pageOf(sig), since: (before.outlineAt ?? new Date(0)).toISOString(), ...d };
}

/**
 * The flow's pages that have been seen looking different from what the flow
 * expects, AFTER it last passed — a run of another flow, or a session, got
 * there first. The flow may still work; it is worth checking before trusting.
 *
 * A look another saved flow expects is not a change: `/products/:id` showing
 * a different product, or `/` signed out, is the same page in another state.
 * Counting those warned about pages nothing had touched.
 */
export async function flowPagesChanged(app: string, flow: Pick<Flow, 'steps'>, lastPassed?: string): Promise<PageChange[]> {
  const expected = [...new Set(flow.steps.map((s) => s.expectedSig).filter((s): s is string => Boolean(s)))];
  if (!expected.length) return [];
  const { pages, flows } = await collections();
  // Every page any saved flow expects — read only once some page looks new.
  let byFlows: Promise<Set<string>> | undefined;
  const expectedByFlows = () => (byFlows ??= flows.find({ app }, { projection: { steps: 1 } }).toArray()
    .then((all) => new Set(all.flatMap((f) => (f.steps ?? []).flatMap((s) => (s.expectedSig ? [s.expectedSig] : []))))));
  const after = lastPassed ? new Date(lastPassed) : new Date(0);
  const newest = (page: string, not: string[]) => pages.findOne(
    { app, urlPattern: page, sig: { $nin: not }, outline: { $exists: true }, outlineAt: { $gt: after } },
    { sort: { outlineAt: -1 }, projection: { outline: 1, outlineAt: 1 } },
  );
  const out: PageChange[] = [];
  for (const page of [...new Set(expected.map(pageOf))]) {
    const ours = expected.filter((s) => pageOf(s) === page);
    if (!(await newest(page, ours))) continue;
    const others = [...(await expectedByFlows())].filter((s) => pageOf(s) === page);
    const newer = await newest(page, [...new Set([...ours, ...others])]);
    if (!newer?.outline) continue;
    const known = await pages.findOne({ app, sig: { $in: ours }, outline: { $exists: true } }, { sort: { outlineAt: -1 }, projection: { outline: 1 } });
    const d = known?.outline
      ? diffOutline(known.outline, newer.outline, 8)
      : { appeared: [], gone: [], changed: ['it looks different, and how it looked before was never kept'] };
    if (d.appeared.length || d.gone.length || d.changed.length) out.push({ page, since: newer.outlineAt!.toISOString(), ...d });
  }
  return out;
}

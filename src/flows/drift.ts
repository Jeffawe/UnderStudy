/**
 * Flow drift: did this run take a different path through the app than before?
 *
 *   last week:  /login → /inventory → /cart → /checkout → /complete
 *   today:      /login → /inventory → /cart → /promo-upsell → /checkout → /complete
 *                                             ^^^^^^^^^^^^^ never seen before
 *
 * A text diff over page fingerprints — no model, no screenshots. A normal test
 * suite can't do this: it has no memory of what the flow looked like before.
 *
 * Reported as a finding, not a failure: a new page in checkout might be a bug
 * or a feature someone shipped on purpose, and deciding which is a judgement.
 * Ported from the old drift.ts; this file is pure, runs.ts fetches history.
 */

import { createHash } from 'node:crypto';
import { pageOf } from '../core/sig.js';
import { align } from '../core/align.js';
import type { FindingDraft } from './findings.js';

export interface DriftStep {
  change: 'same' | 'added' | 'removed' | 'changed';
  sig: string;
  /** For 'changed': the sig it replaced. */
  was?: string;
}

export interface Drift {
  /** No earlier passed run to compare with — not drift, just the first time. */
  firstRun: boolean;
  /**
   * Why there was no comparison at all, when there wasn't one. A FAILED run
   * stops early, so its path isn't compared — and it used to be reported as
   * "first run", which read as "the passing run a minute ago never happened".
   */
  notCompared?: string;
  changed: boolean;
  /** Pages no recent run has ever visited. The interesting case. */
  added: string[];
  /** Pages every recent run visited and this one didn't. */
  removed: string[];
  /** Same page, new state (e.g. cart with 2 items instead of 1). Lower signal. */
  stateChanged: string[];
  baseline: string[];
  current: string[];
  diff: DriftStep[];
}

/** The two paths lined up, so an inserted page shows as one. */
const diffSequences = (baseline: string[], current: string[]): DriftStep[] =>
  align(baseline.length, current.length, (i, j) => baseline[i] === current[j]).map(({ i, j }) =>
    j === undefined ? { change: 'removed', sig: baseline[i]! } : { change: i === undefined ? 'added' : 'same', sig: current[j]! });

/**
 * A page that was removed and another state of the SAME page added is one
 * change of state, not "a page vanished and a new one appeared".
 */
function collapseSamePage(diff: DriftStep[]): DriftStep[] {
  const out: DriftStep[] = [];
  for (let i = 0; i < diff.length; i++) {
    const a = diff[i]!;
    const b = diff[i + 1];
    const isPair =
      b &&
      ((a.change === 'removed' && b.change === 'added') || (a.change === 'added' && b.change === 'removed')) &&
      pageOf(a.sig) === pageOf(b.sig);
    if (isPair) {
      const [removed, added] = a.change === 'removed' ? [a, b!] : [b!, a];
      out.push({ change: 'changed', sig: added.sig, was: removed.sig });
      i++;
    } else {
      out.push(a);
    }
  }
  return out;
}

/**
 * Compare a path with recent passed runs of the same flow, newest first.
 * Something only counts as new if NO recent run has seen it, so a flow that
 * legitimately alternates between two paths doesn't drift every time.
 */
export function compareToHistory(current: string[], histories: string[][]): Drift {
  const past = histories.filter((h) => h.length > 0);
  if (!past.length) {
    return {
      firstRun: true, changed: false, added: [], removed: [], stateChanged: [],
      baseline: [], current, diff: current.map((sig) => ({ change: 'same' as const, sig })),
    };
  }

  const baseline = past[0]!;
  const diff = collapseSamePage(diffSequences(baseline, current));
  const everSeen = new Set(past.flat());
  const seenInAll = (sig: string) => past.every((h) => h.includes(sig));

  const added = diff.filter((d) => d.change === 'added' && !everSeen.has(d.sig)).map((d) => d.sig);
  const removed = diff.filter((d) => d.change === 'removed' && seenInAll(d.sig)).map((d) => d.sig);
  const stateChanged = diff.filter((d) => d.change === 'changed' && !everSeen.has(d.sig)).map((d) => d.sig);

  return {
    firstRun: false,
    changed: added.length + removed.length + stateChanged.length > 0,
    added, removed, stateChanged, baseline, current, diff,
  };
}

/** Drift as a finding, fingerprinted on WHAT changed so a recurring drift accumulates. */
export function driftFinding(flow: string, drift: Drift): FindingDraft | null {
  if (!drift.changed) return null;
  const statement =
    `flow "${flow}" took a different path` +
    (drift.added.length ? `; new: ${drift.added.join(', ')}` : '') +
    (drift.removed.length ? `; gone: ${drift.removed.join(', ')}` : '') +
    (drift.stateChanged.length ? `; different state: ${drift.stateChanged.join(', ')}` : '');
  const what = [...drift.added, ...drift.removed, ...drift.stateChanged].sort();
  return {
    kind: 'flow_drift',
    // A page nobody has seen before matters more than a page in another state.
    severity: drift.added.length || drift.removed.length ? 'medium' : 'low',
    statement,
    evidence: { baseline: drift.baseline, current: drift.current, added: drift.added, removed: drift.removed, stateChanged: drift.stateChanged },
    fingerprint: createHash('sha1').update(['drift', flow, ...what].join('|')).digest('hex').slice(0, 20),
  };
}

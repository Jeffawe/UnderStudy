/**
 * Step ids: a short name for each step of a flow (`k3f9`) that stays with it.
 *
 * An index moves whenever a step is added or removed before it, so anything
 * that points at a step by number points at the wrong one after an edit —
 * silently. Ids don't move. A flow that `extends` another says "my steps go
 * after its step k3f9", and an edit can name the step it changes.
 *
 * Re-saving a flow (a repair, a re-recording) makes new steps from scratch, so
 * ids are carried over from the version it replaces: steps that do the same
 * thing, lined up in order, keep the old step's id. Only genuinely new steps
 * get new ones — which is what keeps a flow that extends this one attached.
 */

import { randomBytes } from 'node:crypto';
import type { RawEvent } from './recording.js';

type Identified = Pick<RawEvent, 'id' | 'action' | 'role' | 'name' | 'exact' | 'value' | 'valueRef' | 'css' | 'testId' | 'frameHint' | 'hints'>;

/** Reserved: "before the first step" when something is placed after an id. */
export const START = 'start';

/** A new id, not one of `taken`. */
export function newStepId(taken: Set<string>): string {
  for (;;) {
    const id = randomBytes(3).readUIntBE(0, 3).toString(36).padStart(4, '0').slice(-4);
    if (!taken.has(id) && id !== START) return id;
  }
}

/** What a step does and to which element — not where or when it was seen. Two steps with one key are the same step. */
export const stepKey = (s: Identified): string =>
  JSON.stringify([s.action, s.role ?? '', s.name ?? '', Boolean(s.exact), s.value ?? '', s.valueRef ?? '', s.css ?? '', s.testId ?? '', s.frameHint ?? '', s.hints?.nth ?? '']);

/**
 * Pure: every step with an id. A step that has one keeps it; the rest take the
 * id of the step they match in `previous` (lined up by longest common run, so
 * order counts and one inserted step doesn't shift the others), else a new one.
 * No id is used twice.
 */
export function withIds<T extends Identified>(steps: T[], previous: ReadonlyArray<Identified> = []): T[] {
  const a = previous.map(stepKey);
  const b = steps.map(stepKey);
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  const carried = new Map<number, string>();
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i] === b[j]) { if (previous[i]!.id) carried.set(j, previous[i]!.id!); i++; j++; }
    else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) i++;
    else j++;
  }
  const taken = new Set<string>();
  const out = steps.map((s, j) => {
    const id = s.id ?? carried.get(j);
    if (!id || taken.has(id)) return { ...s, id: undefined };
    taken.add(id);
    return s.id === id ? s : { ...s, id };
  });
  for (const s of out) {
    if (s.id) continue;
    s.id = newStepId(taken);
    taken.add(s.id);
  }
  return out;
}

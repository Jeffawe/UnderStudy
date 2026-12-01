/**
 * Steps an agent writes: checking one it sends (a session's step, a field it
 * sets on a saved step), and applying edits to a saved flow's steps.
 *
 * Edits exist so a repair is one call: change the name a button goes by,
 * remove a step the app no longer has, turn "Family" into `{{bundle}}`.
 * Nothing edited is trusted until it replays — the caller marks the flow
 * unproven, and `understudy_save { flow, edit }` replays it straight away.
 */

import type { Step } from '../store/types.js';
import { redactValue, type RecordedAction } from '../core/recording.js';
import { withIds } from '../core/step-ids.js';

/** Actions an agent may take in a session, or set on a saved step. A person's step (`human`) is a flow's, written in a script. */
export const SESSION_ACTIONS = new Set<RecordedAction>([
  'goto', 'click', 'fill', 'press', 'select', 'check', 'uncheck', 'scroll_container',
  'wait_url', 'wait_text', 'wait_response', 'assert',
]);
/** Step fields an agent may set — the stored step shape, minus what Understudy fills in. */
const STEP_FIELDS = new Set(['action', 'role', 'name', 'exact', 'value', 'valueRef', 'css', 'testId', 'testIdAttr', 'frameHint', 'nth', 'hints']);
/**
 * What recall adds or renames, taken so a recalled step can be sent as it is:
 * `n`, its number, `id`, and `from` (the flow it extends) are dropped;
 * `placeholder` is its word for valueRef.
 */
const FROM_RECALL = new Set(['n', 'id', 'from', 'placeholder']);

/** Check a step the agent sent; return the problems, or the step. */
export function readStep(raw: Record<string, unknown>): { step?: Omit<Step, 'url' | 'resolution'>; problems: string[] } {
  const problems: string[] = [];
  const extra = Object.keys(raw).filter((k) => !STEP_FIELDS.has(k) && !FROM_RECALL.has(k));
  if (extra.length) problems.push(`a step can't have ${extra.join(', ')} (it can have ${[...STEP_FIELDS].join(', ')})`);
  const action = raw.action as RecordedAction;
  if (!SESSION_ACTIONS.has(action)) problems.push(`action must be one of ${[...SESSION_ACTIONS].join(', ')}`);
  for (const k of ['role', 'name', 'value', 'valueRef', 'placeholder', 'css', 'testId', 'testIdAttr', 'frameHint'] as const) {
    if (raw[k] !== undefined && typeof raw[k] !== 'string') problems.push(`${k} must be a string`);
  }
  if (raw.hints !== undefined && (typeof raw.hints !== 'object' || raw.hints === null || Array.isArray(raw.hints))) problems.push('hints must be an object');
  if (action === 'goto' && typeof raw.value !== 'string') problems.push('a goto needs value: the address');
  if (raw.placeholder !== undefined && raw.valueRef !== undefined && raw.placeholder !== raw.valueRef) problems.push('placeholder and valueRef differ — send one');
  // Recall shows `nth` beside the other fields; a stored step keeps it in hints. Either is taken.
  const { n: _number, id: _id, from: _from, placeholder, nth: beside, ...rest } = raw;
  const inHints = (raw.hints as Record<string, unknown> | null | undefined)?.nth;
  const nth = beside ?? inHints;
  if (nth !== undefined && !(Number.isInteger(nth) && (nth as number) >= -1)) problems.push('nth must be a whole number: 0 is the first match, -1 the last');
  if (beside !== undefined && inHints !== undefined && beside !== inHints) problems.push('nth and hints.nth differ — send one');
  if (problems.length) return { problems };
  const read = {
    ...rest,
    ...(placeholder !== undefined ? { valueRef: placeholder } : {}),
    ...(nth !== undefined ? { hints: { ...(rest.hints as object | undefined), nth } } : {}),
  };
  return { step: read as unknown as Omit<Step, 'url' | 'resolution'>, problems };
}

/** Would typing this value into this field keep a password in memory? Then it must be a valueRef. */
export function passwordField(s: Pick<Step, 'action' | 'name' | 'testId' | 'css' | 'value' | 'hints'>): string | undefined {
  if (s.action !== 'fill' || s.value === undefined) return undefined;
  const hint = s.name ?? s.testId ?? s.css ?? 'field';
  const inputType = typeof s.hints?.inputType === 'string' ? s.hints.inputType : undefined;
  return redactValue(hint, s.value, inputType, [s.name, s.css, s.testId].filter(Boolean).join(' ')).valueRef;
}

/** One change to a saved step. */
export interface StepEdit {
  /** The step: its index in the flow as it is now, or its id. */
  at: number | string;
  /** Fields to change. null removes one; `hints` merge key by key (null removes a key). */
  set?: Record<string, unknown>;
  remove?: boolean;
}

/** Fields `set` may change: what a step does and which element it means. */
const SETTABLE = new Set(['action', 'role', 'name', 'exact', 'value', 'valueRef', 'css', 'testId', 'testIdAttr', 'frameHint', 'hints']);
/** Changing any of these makes it a different step to find: what it was last seen doing no longer applies. */
const LOCATING = new Set(['action', 'role', 'name', 'exact', 'css', 'testId', 'testIdAttr', 'frameHint', 'hints']);

/**
 * Pure: a flow's steps after these edits and additions, all addressed by where
 * steps are NOW — so one call can change step 3, remove step 5 and add before
 * step 6 without counting what the others did. `origin[j]` is the index the
 * j-th new step had before (undefined: added). Every problem at once; when
 * there are any, `steps` is the flow unchanged.
 */
export function applyEdits(
  steps: Step[], edits: StepEdit[], inserts: { before: number; step: Step }[] = [],
): { steps: Step[]; origin: (number | undefined)[]; problems: string[] } {
  const problems: string[] = [];
  const changed = new Map<number, Step | null>();
  edits.forEach((e, k) => {
    const at = `edit[${k}]`;
    const i = typeof e.at === 'number' ? e.at : steps.findIndex((s) => s.id === e.at);
    if (typeof e.at === 'number' ? !Number.isInteger(i) || i < 0 || i >= steps.length : i < 0) {
      return problems.push(`${at}.at: no step ${JSON.stringify(e.at)} — an index from 0 to ${steps.length - 1}, or a step's id`);
    }
    if (changed.has(i)) return problems.push(`${at}: step ${i} is edited twice — one edit per step`);
    if (Boolean(e.remove) === Boolean(e.set)) return problems.push(`${at}: give set (fields to change) or remove: true — one of them`);
    if (e.remove) return changed.set(i, null);
    const set = e.set!;
    if (typeof set !== 'object' || Array.isArray(set) || !Object.keys(set).length) return problems.push(`${at}.set must be an object of fields to change`);
    const bad = Object.keys(set).filter((f) => !SETTABLE.has(f));
    if (bad.length) return problems.push(`${at}.set can't change ${bad.join(', ')} (it can change ${[...SETTABLE].join(', ')})`);
    const step: Step = { ...steps[i]! };
    const fields = step as unknown as Record<string, unknown>;
    for (const [f, v] of Object.entries(set)) {
      if (v === null) { delete fields[f]; continue; }
      if (f === 'exact') {
        if (typeof v !== 'boolean') problems.push(`${at}.set.exact must be true or false`);
        else fields[f] = v;
      } else if (f === 'hints') {
        if (typeof v !== 'object' || Array.isArray(v)) { problems.push(`${at}.set.hints must be an object`); continue; }
        const hints: Record<string, unknown> = { ...step.hints };
        for (const [h, hv] of Object.entries(v as Record<string, unknown>)) {
          if (hv === null) delete hints[h];
          else hints[h] = hv;
        }
        if (Object.keys(hints).length) step.hints = hints;
        else delete step.hints;
      } else if (typeof v !== 'string' || (f !== 'value' && !v.trim())) {
        problems.push(`${at}.set.${f} must be a string${f === 'value' ? '' : ', not empty'} (or null to remove it)`);
      } else fields[f] = v;
    }
    if (set.action !== undefined && !SESSION_ACTIONS.has(step.action)) problems.push(`${at}.set.action must be one of ${[...SESSION_ACTIONS].join(', ')}`);
    if (step.value !== undefined && step.valueRef !== undefined) problems.push(`${at}: step ${i} would have both value and valueRef — set the other to null`);
    const nth = step.hints?.nth;
    if (nth !== undefined && !(Number.isInteger(nth) && (nth as number) >= -1)) problems.push(`${at}.set.hints.nth must be a whole number: 0 is the first match, -1 the last`);
    const secret = passwordField(step);
    if (secret) problems.push(`${at}: "${step.name ?? step.testId ?? step.css}" looks like a password field — set valueRef "${secret}" (and value null), never the value`);
    if (Object.keys(set).some((f) => LOCATING.has(f))) {
      delete step.expectedSig;
      step.resolution = 'script-literal';
    }
    changed.set(i, step);
  });
  for (const a of inserts) {
    if (!Number.isInteger(a.before) || a.before < 0 || a.before > steps.length) problems.push(`add: before must be a step index from 0 to ${steps.length}`);
  }
  if (problems.length) return { steps, origin: steps.map((_, i) => i), problems };

  const out: Step[] = [];
  const origin: (number | undefined)[] = [];
  const addAt = (i: number) => {
    for (const a of inserts.filter((x) => x.before === i)) { out.push(a.step); origin.push(undefined); }
  };
  steps.forEach((s, i) => {
    addAt(i);
    const c = changed.get(i);
    if (c === null) return;
    out.push(c ?? s);
    origin.push(i);
  });
  addAt(steps.length);
  if (!out.length) return { steps, origin: steps.map((_, i) => i), problems: ['that would remove every step — save a new flow instead'] };
  return { steps: withIds(out), origin, problems };
}

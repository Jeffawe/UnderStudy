/**
 * Variables in a flow: `{{bundle}}` in a step's `value` or `name`, with the
 * flow's default for it in `flow.vars`.
 *
 * One flow can then pick any bundle, type any member's name, or check for any
 * heading ("Welcome, {{member}}"), instead of one recording per value. The
 * default is the value the flow was proven with, so a save or a plain run
 * still replays exactly what worked; a run passes `values` to try another.
 *
 * Only `value` and `name` take variables: they say WHAT is typed, picked or
 * read. `role`, `css` and `testId` say which element a step means, and a step
 * that could mean any element isn't a step anyone has proven.
 *
 * A variable is never a secret. Passwords stay `valueRef`s, read from the
 * user's env file; a variable's default is stored in the flow.
 */

import type { RawEvent } from './recording.js';

/** `bundle`, `member_2`: a letter first, then letters, digits or _. No dots — `SECRET.password` is a login value. */
export const VAR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const VAR = /\{\{\s*([A-Za-z][A-Za-z0-9_]{0,39})\s*\}\}/g;
/** The step fields a variable may appear in. */
export const VAR_FIELDS = ['value', 'name'] as const;

type Templated = Pick<RawEvent, 'value' | 'name'>;

/** The variables one string uses, in order. */
export const varsInText = (text: string | undefined): string[] =>
  text ? [...text.matchAll(VAR)].map((m) => m[1]!) : [];

/** The variables a list of steps uses, each once, in order of first use. */
export function varsOf(steps: ReadonlyArray<Templated>): string[] {
  const out = new Set<string>();
  for (const s of steps) for (const f of VAR_FIELDS) for (const v of varsInText(s[f])) out.add(v);
  return [...out];
}

/** Fill a string's variables. Throws naming the first one with no value, unless `lenient`. */
export function fillText(text: string, values: Record<string, string>, lenient = false): string {
  return text.replace(VAR, (whole, name: string) => {
    const v = values[name];
    if (v !== undefined) return v;
    if (lenient) return whole;
    throw new Error(`no value for {{${name}}} — the flow has no default for it, and none was passed in values`);
  });
}

/** A step with its variables filled in. The same object when it has none. */
export function bindStep<T extends Templated>(step: T, values: Record<string, string>, lenient = false): T {
  if (!VAR_FIELDS.some((f) => step[f]?.includes('{{'))) return step;
  const out = { ...step };
  for (const f of VAR_FIELDS) if (out[f] !== undefined) out[f] = fillText(out[f]!, values, lenient);
  return out;
}

/** Steps with their defaults filled in — what the flow does when nobody passes a value. Missing ones stay as written. */
export const withDefaults = <T extends Templated>(steps: T[], vars: Record<string, string> | undefined): T[] =>
  vars && Object.keys(vars).length ? steps.map((s) => bindStep(s, vars, true)) : steps;

/**
 * Pure: does `text` fit `template`, and with what values? `"{{bundle}} bundle"`
 * against `"Family bundle"` → `{ bundle: "Family" }`; no fit → null. A
 * variable used twice must take the same value both times.
 */
export function matchTemplate(template: string, text: string): Record<string, string> | null {
  const names = varsInText(template);
  if (!names.length) return template === text ? {} : null;
  const seen = new Set<string>();
  let source = '';
  let last = 0;
  for (const m of template.matchAll(VAR)) {
    source += escapeRegex(template.slice(last, m.index));
    const name = m[1]!;
    source += seen.has(name) ? `\\k<${name}>` : `(?<${name}>.+?)`;
    seen.add(name);
    last = m.index! + m[0].length;
  }
  source += escapeRegex(template.slice(last));
  const hit = new RegExp(`^${source}$`, 's').exec(text);
  return hit ? { ...hit.groups } : null;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The values a run used that differ from the flow's defaults, keys sorted —
 * so two runs with the same picks compare equal, and a run that changed
 * nothing has none. Only the flow's own variables: never a login value.
 */
export function overridesOf(used: string[], defaults: Record<string, string> | undefined, values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [...used].sort()) {
    const v = values[name];
    if (v !== undefined && v !== defaults?.[name]) out[name] = v;
  }
  return out;
}

/**
 * A page's controls, as an agent exploring it needs them: what it can click,
 * fill or pick, what state each is in, and what the page says (headings,
 * status messages) — read from the accessibility tree, so it is what a person
 * would see, not markup. What a DOM dump was used for, in a few hundred tokens.
 *
 * NEVER FIELD VALUES. A text box's contents are whatever someone typed — a
 * name, an address, a code — so they are dropped. Options in a list are the
 * app's own words and are kept.
 *
 * `diffOutline` is what makes exploring cheap: after a step, only what
 * appeared, went, or changed state ("a follow-up question appeared") instead
 * of the whole page again.
 */

import type { Page } from 'playwright';

export interface Control {
  role: string;
  name?: string;
  /** The radio group, group or list it sits in — usually the question it answers. */
  group?: string;
  /** checked, disabled, expanded, selected, pressed… */
  state?: string[];
  /** A list's or select's options, in order; a selected one is marked `*`. */
  options?: string[];
  /** What a heading, status or alert says, when it has no name. */
  text?: string;
}

/** Roles an agent acts on, or reads to know where it is. */
const KEPT = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'switch',
  'slider', 'spinbutton', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem',
  'heading', 'alert', 'status', 'dialog', 'alertdialog',
]);
/** Their text after the colon is someone's input, never kept. */
const INPUT = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox', 'slider']);
/** Containers whose name says what the controls in them are about. */
const GROUPS = new Set(['radiogroup', 'group', 'listbox', 'combobox', 'menu', 'tablist', 'dialog', 'alertdialog']);
/** States worth an agent knowing. `level` etc. are left out. */
const STATES = new Set(['checked', 'disabled', 'expanded', 'selected', 'pressed', 'required', 'invalid', 'mixed']);

/** Cap on what one outline returns — a page with 2,000 links is not explored by reading all of them. */
export const OUTLINE_MAX = 150;

const unquote = (s: string) => (s.startsWith('"') ? s.slice(1, -1).replace(/\\(.)/g, '$1') : s.slice(1, -1).replace(/''/g, "'"));

/** `"Saved: yes"` → `Saved: yes`: a YAML value may come quoted. */
const plainValue = (s: string) => (/^(".*"|'.*')$/.test(s) ? unquote(s) : s);

/**
 * Playwright writes the snapshot as YAML, so a line whose text holds ": " is
 * one single-quoted scalar: `- 'option "Normal: 98.6 - 100.4 F" [selected]'`,
 * or `- 'group "Q: pick one"':` when it has children. Unwrapped here, or every
 * control with a colon in its name would vanish from outlines and diffs.
 */
function unwrapYaml(line: string): string {
  const m = line.match(/^(\s*)- '((?:[^']|'')*)'(:?)(.*)$/);
  return m ? `${m[1]}- ${m[2]!.replace(/''/g, "'")}${m[3]}${m[4]}` : line;
}

/** Pure: Playwright's aria snapshot as controls. Exported for tests. */
export function parseOutline(snapshot: string): Control[] {
  const out: Control[] = [];
  const stack: { indent: number; role: string; name?: string; control?: Control }[] = [];
  for (const line of snapshot.split('\n').map(unwrapYaml)) {
    const m = line.match(/^(\s*)- ([a-z]+)(?: ("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'))?((?: \[[^\]]*\])*)(?::\s*(.*))?$/);
    if (!m) continue;
    const [, pad = '', role = '', rawName, flags = ''] = m;
    const after = m[5] === undefined ? undefined : plainValue(m[5].trim());
    const indent = pad.length;
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
    const name = rawName ? unquote(rawName) : undefined;
    const state = [...flags.matchAll(/\[([a-z]+)(?:=([^\]]*))?\]/g)]
      .filter(([, k, v]) => STATES.has(k!) && v !== 'false')
      .map(([, k, v]) => (v && v !== 'true' ? `${k}=${v}` : k!));

    if (role === 'option') {
      const owner = [...stack].reverse().find((s) => s.control && (s.role === 'combobox' || s.role === 'listbox'))?.control;
      const label = name ?? after?.trim();
      if (owner && label) (owner.options ??= []).push(state.includes('selected') ? `${label}*` : label);
      continue;
    }

    let control: Control | undefined;
    if (KEPT.has(role)) {
      const group = [...stack].reverse().find((s) => GROUPS.has(s.role) && s.name)?.name;
      const text = !INPUT.has(role) && !name && after?.trim() ? after.trim().slice(0, 200) : undefined;
      if (name || text || role === 'button' || role === 'textbox') {
        control = {
          role, ...(name ? { name } : {}), ...(group && group !== name ? { group } : {}),
          ...(state.length ? { state } : {}), ...(text ? { text } : {}),
        };
        out.push(control);
      }
    }
    stack.push({ indent, role, ...(name ? { name } : {}), ...(control ? { control } : {}) });
  }
  return out;
}

/** The page's controls, at most OUTLINE_MAX. */
export async function outlineOf(page: Page, timeoutMs = 3000): Promise<Control[]> {
  const tree = await page.locator('body').ariaSnapshot({ timeout: timeoutMs }).catch(() => '');
  return parseOutline(tree).slice(0, OUTLINE_MAX);
}

/** `radio "No" in "Do you have a bundle?" [checked]` — one line per control. */
export function describeControl(c: Control): string {
  return [
    c.role,
    c.name !== undefined && JSON.stringify(c.name),
    c.text !== undefined && JSON.stringify(c.text),
    c.group && `in ${JSON.stringify(c.group)}`,
    c.state?.length && `[${c.state.join(', ')}]`,
    c.options?.length && `options: ${c.options.map((o) => JSON.stringify(o)).join(', ')}`,
  ].filter(Boolean).join(' ');
}

/** What tells two controls apart, so the same one is matched before and after. */
const keyOf = (c: Control) => [c.role, c.group ?? '', c.name ?? c.text ?? ''].join('\u0000');

export interface OutlineDiff {
  appeared: string[];
  gone: string[];
  /** Same control, new state or options: `checkbox "Terms": now [checked]`. */
  changed: string[];
}

/** Pure: what a step did to the page's controls. Lists are capped; the page outline has the rest. */
export function diffOutline(before: Control[], after: Control[], max = 40): OutlineDiff {
  const count = (list: Control[]) => {
    const m = new Map<string, Control[]>();
    for (const c of list) m.set(keyOf(c), [...(m.get(keyOf(c)) ?? []), c]);
    return m;
  };
  const was = count(before);
  const now = count(after);
  const appeared: string[] = [];
  const gone: string[] = [];
  const changed: string[] = [];
  for (const [key, list] of now) {
    const old = was.get(key) ?? [];
    list.forEach((c, i) => {
      const o = old[i];
      if (!o) appeared.push(describeControl(c));
      else {
        const s = (c.state ?? []).join(', ');
        const os = (o.state ?? []).join(', ');
        const opts = (c.options ?? []).join('|');
        if (s !== os || opts !== (o.options ?? []).join('|')) {
          changed.push(`${describeControl({ ...c, state: [], options: [] }).trim()}: now ${s ? `[${s}]` : 'no state'}${opts !== (o.options ?? []).join('|') ? `, options: ${(c.options ?? []).join(', ')}` : ''}`);
        }
      }
    });
  }
  for (const [key, list] of was) {
    const left = now.get(key) ?? [];
    list.slice(left.length).forEach((c) => gone.push(describeControl(c)));
  }
  return { appeared: appeared.slice(0, max), gone: gone.slice(0, max), changed: changed.slice(0, max) };
}

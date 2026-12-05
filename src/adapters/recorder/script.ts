/**
 * Script source — turn an existing Playwright script into a RawRecording.
 *
 * Handles both `playwright codegen` output and hand-written `.spec.ts` suites,
 * because they are the same thing: codegen just produces an unusually regular
 * subset. This is what makes the input side open — a team with an existing
 * suite can import it without recording anything by hand.
 *
 * WHY A REAL AST, NOT REGEX:
 * codegen output is regular enough to regex, but hand-written tests are not —
 * chains split across lines, strings contain parentheses, comments contain
 * code-shaped text, and TypeScript syntax sits in the middle of it. The
 * TypeScript compiler is already a dependency and parses all of that correctly.
 *
 * WHY STATIC PARSING RATHER THAN EXECUTION:
 * running someone's suite needs their fixtures, auth, environment and a live
 * app. Reading it needs none of those. The tradeoff is that a static read
 * cannot know runtime values or which page it is on — see `url` below.
 *
 * A DELIBERATE WIN: a non-literal argument becomes a `valueRef` rather than a
 * value. `page.getByRole('textbox', {name: 'Email'}).fill(MEMBER.email)`
 * records `valueRef: 'MEMBER.email'` — which is exactly the parameterised shape
 * the IR wants, arrived at for free.
 */

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type ts from 'typescript';
import { driverModule } from '../../store/drivers.js';
import { VAR_NAME, varsOf } from '../../core/vars.js';
import {
  buildRecording,
  redactValue,
  type RawEvent,
  type RawRecording,
  type RecordedAction,
  type NameLookup,
  LOOKUP_METHOD,
} from '../../core/recording.js';

/**
 * TypeScript's parser, loaded the first time a script is read. The package is
 * 23 MB and nothing else needs it, so it isn't installed with Understudy: it is
 * fetched once into ~/.understudy/drivers (or found beside Understudy when
 * installed there). Only its parser is used, never its type checker.
 */
let TS!: typeof ts;
async function loadTypescript(): Promise<void> {
  if (TS) return;
  const m = await driverModule<{ default?: typeof ts } & typeof ts>('typescript', 'reading a Playwright script', 'Reading a Playwright script needs typescript');
  TS = m.default ?? m;
}

/** Playwright locator factories we understand, and what each contributes. */
type LocatorBit = {
  role?: string;
  name?: TextMatch;
  exact?: boolean;
  css?: string;
  testId?: string;
  frameHint?: string;
  nth?: number;
  /** `.filter({hasText})` — narrows the bit it follows. */
  hasText?: TextMatch;
  /** A filter form the IR can't express, reported rather than dropped. */
  unsupported?: string;
  /**
   * Which Playwright lookup found the name, when it wasn't plain text.
   * `getByPlaceholder('Email')` and `getByText('Email')` find different
   * elements — an input has no text — so replay must use the same lookup.
   */
  by?: NameLookup;
};

/** `getByLabel` → 'label': the lookup a method is, as stored in `hints.by` (none for getByText). */
const NAME_LOOKUPS = Object.fromEntries(Object.entries(LOOKUP_METHOD).map(([by, method]) => [method, by as NameLookup]));

/**
 * Playwright's assertions and waits that a recording keeps, and what each
 * becomes. They are the point of an end-to-end test — without them a flow only
 * checks that what it clicks exists — so they used to be dropped in silence,
 * which was the worst outcome. One the IR can't express is now reported.
 *
 *   expect(page).toHaveURL(x) / page.waitForURL(x)   → wait_url
 *   expect(page).toHaveTitle(x)                       → assert title
 *   expect(locator).toBeVisible()                     → assert visible
 *   expect(locator).toBeHidden() / not.toBeVisible()  → assert hidden
 *   expect(locator).toHaveText(x)                     → assert text (whole text)
 *   expect(locator).toContainText(x)                  → assert contains
 *   expect(locator).toHaveValue(x)                    → assert value
 *   expect(locator).toBeChecked() / not.toBeChecked() → assert checked / unchecked
 *   page.waitForSelector(css)                         → assert visible
 *   expect(locator).toBeEnabled() / toBeDisabled()    → assert enabled / disabled
 *   expect(locator).toBeEditable() / toBeFocused()    → assert editable / focused
 *
 * `{ timeout: n }` on any of them, or on a wait, becomes `hints.timeoutMs`:
 * that one step may wait longer — the honest form of a sleep before it.
 *
 * AssertKind is what an `assert` step checks, in `hints.assert`.
 */
export type AssertKind = 'visible' | 'hidden' | 'text' | 'contains' | 'value' | 'checked' | 'unchecked' | 'title'
  // Page-ready checks: a control that is there but not usable yet ("Sign in"
  // stays disabled until the app has loaded) is what made scripts sleep.
  | 'enabled' | 'disabled' | 'editable' | 'focused';

/** Waits that need nothing kept: replay already settles the page after every step. */
const SETTLING_WAITS = new Set(['waitForLoadState', 'waitForNavigation']);

/** Terminal calls that are actions rather than refinements. */
const ACTIONS: Record<string, RecordedAction> = {
  click: 'click',
  dblclick: 'click',
  fill: 'fill',
  type: 'fill',
  press: 'press',
  check: 'check',
  uncheck: 'uncheck',
  selectOption: 'select',
  setInputFiles: 'upload',
  goto: 'goto',
  // Playwright's own name for "scroll whatever container holds this until it
  // is visible". Chosen as the capture form over a raw
  // `evaluate(el => el.scrollTop = el.scrollHeight)` deliberately: it is
  // element-addressed, so it fits the role/name/css model the rest of the IR
  // uses, and importing it needs no evaluation of arbitrary page script.
  scrollIntoViewIfNeeded: 'scroll_container',
};

/**
 * Calls that mean "take a picture here".
 *
 * `toHaveScreenshot` is Playwright's own; the rest are the wrapper names teams
 * put around it — a suite almost always has one, because the raw assertion
 * needs the same masking and options at every call site. Add yours here.
 */
const SNAPSHOT_CALLS = new Set(['toHaveScreenshot', 'checkpoint', 'visualCheckpoint', 'snapshot']);

/**
 * Calls that DO something to the page but that the IR cannot express.
 *
 * These exist to be warned about, not to be mapped. An unmapped call used to
 * fall through the walk in silence, which is the worst possible outcome: the
 * import "succeeds", the step count looks plausible, and the recording is
 * quietly missing a step the flow depends on. That is exactly how one spec's
 * `page.evaluate` scroll — the thing that unlocked its submit button —
 * disappeared between a spec that passes and a recording that cannot.
 *
 * A missing step must cost a warning, every time.
 */
const UNEXPRESSIBLE = new Set([
  'evaluate', 'evaluateHandle', '$eval', '$$eval',
  'dispatchEvent', 'hover', 'dragTo', 'focus', 'blur', 'tap',
  'setChecked', 'clear', 'selectText', 'waitForTimeout', 'waitForFunction',
  'addStyleTag', 'addScriptTag', 'route', 'unroute',
]);

/**
 * Calls kept as a code step (action 'code'): the statement is run as written.
 * Those above, and those that used to vanish without a word — a handler for a
 * dialog, going back, reloading, the keyboard, a call to the server.
 */
const CODE_CALLS = new Set([
  ...UNEXPRESSIBLE, 'on', 'once', 'off', 'addLocatorHandler', 'removeLocatorHandler', 'goBack', 'goForward', 'reload', 'addInitScript', 'exposeFunction',
  'setExtraHTTPHeaders', 'addCookies', 'clearCookies', 'setViewportSize', 'routeFromHAR', 'grantPermissions', 'setOffline',
]);

/** Statements that decide as they run how often their page calls happen: kept whole, as code. */
const CONTROL_FLOW = (n: ts.Node) =>
  TS.isIfStatement(n) || TS.isForStatement(n) || TS.isForOfStatement(n) || TS.isForInStatement(n)
  || TS.isWhileStatement(n) || TS.isDoStatement(n) || TS.isTryStatement(n) || TS.isSwitchStatement(n);

/** What a test's code has in scope that a code step has too (core/replay.ts, runCode). */
const IN_SCOPE = new Set(['page', 'context', 'request', 'expect']);

/** The tests a file defines: `test('…', async () => …)`, `it(…)`, `test.only(…)`. One file is one flow. */
function testsIn(file: ts.SourceFile): string[] {
  const names: string[] = [];
  const visit = (n: ts.Node) => {
    if (TS.isCallExpression(n) && n.arguments.length >= 2) {
      const callee = n.expression.getText();
      const last = n.arguments[n.arguments.length - 1]!;
      if (/^(test|it)(\.only)?$/.test(callee) && (TS.isArrowFunction(last) || TS.isFunctionExpression(last))) {
        names.push(text(n.arguments[0]!) ?? '(unnamed)');
      }
    }
    TS.forEachChild(n, visit);
  };
  visit(file);
  return names;
}

/** Every name declared anywhere in `node`: variables, parameters, functions, destructured bindings. */
function declaredIn(node: ts.Node): Set<string> {
  const names = new Set<string>();
  const visit = (n: ts.Node) => {
    if ((TS.isVariableDeclaration(n) || TS.isParameter(n) || TS.isBindingElement(n) || TS.isFunctionDeclaration(n)) && n.name && TS.isIdentifier(n.name)) names.add(n.name.text);
    TS.forEachChild(n, visit);
  };
  visit(node);
  return names;
}

/** Names a statement reads, but not as a property (`x.name`) or a key (`{ name: … }`). */
function namesUsed(node: ts.Node): Set<string> {
  const names = new Set<string>();
  const visit = (n: ts.Node) => {
    if (TS.isIdentifier(n)) {
      const p = n.parent;
      const isProp = p && ((TS.isPropertyAccessExpression(p) && p.name === n) || (TS.isPropertyAssignment(p) && p.name === n));
      if (!isProp) names.add(n.text);
    }
    TS.forEachChild(n, visit);
  };
  visit(node);
  return names;
}

/**
 * Recognise the one `evaluate` shape worth reading rather than warning about:
 * scrolling a nested pane to an edge.
 *
 * Deliberately narrow. This matches on SOURCE TEXT, which is a heuristic and
 * not a parse, so it only claims a call when both halves are unambiguous — a
 * `querySelector` with a literal argument, and an assignment to `scrollTop`.
 * Anything else falls through to the warning, because guessing at arbitrary
 * page script is how you get a recording that lies.
 *
 * Worth special-casing because a scroll gate is not exotic: any "review your
 * answers before submitting" screen has one, and without this the whole tail of
 * such a flow is uncapturable.
 */
function scrollContainerFrom(node: ts.CallExpression): { css: string; edge: 'bottom' | 'top' } | undefined {
  const body = node.arguments.map((a) => a.getText()).join(' ');
  if (!/\.scrollTop\s*=/.test(body)) return undefined;

  const css = body.match(/querySelector(?:All)?\(\s*['"`]([^'"`]+)['"`]\s*\)/)?.[1];
  if (!css) return undefined;

  // `= el.scrollHeight` means bottom; `= 0` means top. Anything else is a
  // partial scroll the IR has no way to say, so leave it to the warning.
  if (/\.scrollTop\s*=\s*[^;]*scrollHeight/.test(body)) return { css, edge: 'bottom' };
  if (/\.scrollTop\s*=\s*0\b/.test(body)) return { css, edge: 'top' };
  return undefined;
}

export interface ParsedScript {
  recording: RawRecording;
  /** Calls that looked like Playwright actions but could not be mapped. */
  warnings: string[];
  /**
   * Assertions and waits that were NOT kept. Not fatal — the flow still
   * replays — but the flow checks less than the script did, and the caller
   * must be told so rather than find out by opening the recording.
   */
  dropped: string[];
}

const text = (node: ts.Node): string | undefined =>
  TS.isStringLiteralLike(node) ? node.text : undefined;

/**
 * `` `${bundle} bundle` `` → `{{bundle}} bundle`: a flow variable (core/vars.ts),
 * when every `${…}` is a plain name. Its default comes from the script's own
 * `const bundle = 'Family'` (see literalConsts). Anything cleverer is not read.
 */
function templateText(node: ts.Node): string | undefined {
  if (!TS.isTemplateExpression(node)) return undefined;
  let out = node.head.text;
  for (const span of node.templateSpans) {
    if (!TS.isIdentifier(span.expression) || !VAR_NAME.test(span.expression.text)) return undefined;
    out += `{{${span.expression.text}}}${span.literal.text}`;
  }
  return out;
}

/** `const bundle = 'Family'` anywhere in the script: names with a literal value, the defaults of its variables. */
function literalConsts(file: ts.SourceFile): Map<string, string> {
  const out = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if (TS.isVariableDeclaration(node) && TS.isIdentifier(node.name) && node.initializer && TS.isStringLiteralLike(node.initializer)
      && TS.isVariableDeclarationList(node.parent) && (node.parent.flags & TS.NodeFlags.Const)) {
      out.set(node.name.text, node.initializer.text);
    }
    TS.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

/**
 * `const MEMBER_PASSWORD = process.env.MEMBER_PASSWORD ?? ''` → MEMBER_PASSWORD
 * reads env MEMBER_PASSWORD. What `emit` writes, so a test it printed saves
 * back reading the same variable, not one named after the const.
 */
function envConsts(file: ts.SourceFile): Map<string, string> {
  const out = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if (TS.isVariableDeclaration(node) && TS.isIdentifier(node.name) && node.initializer
      && TS.isVariableDeclarationList(node.parent) && (node.parent.flags & TS.NodeFlags.Const)) {
      const env = envVariable(node.initializer);
      if (env) out.set(node.name.text, env);
    }
    TS.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

/** Join a possibly-relative spec URL onto the app's base URL. */
function absolute(url: string, base: string): string {
  try {
    return new URL(url, base).toString();
  } catch {
    // An unparseable base is not worth failing the whole import over; the
    // literal at least records what the spec said.
    return url;
  }
}

/**
 * Resolve a file path a spec passes to setInputFiles.
 *
 * Specs write these relative to the repo they run in ('tests/fixtures/x.png'),
 * because that is where Playwright's cwd is. Understudy replays from its own
 * directory, so storing the literal produced ENOENT on every upload step. Walk
 * up from the spec file until the path resolves — that finds the repo root
 * without needing to know how the other project is laid out.
 */
function resolveFixture(value: string, specPath: string): string {
  if (isAbsolute(value)) return value;
  let dir = dirname(specPath);
  for (let up = 0; up < 6; up++) {
    const candidate = join(dir, value);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Not found anywhere: keep the literal so the failure names what the spec
  // asked for rather than a path this function invented.
  return value;
}

/**
 * A text constraint, which Playwright lets you write either way.
 *
 * `{ name: 'Sign in' }` and `{ name: /^Sign in$/ }` mean different things — the
 * first is a substring match, the second is anchored — so the regex-ness has to
 * survive into the IR rather than being flattened to its source text.
 */
/**
 * `role=button[name="Book"]` (Playwright's role selector, which Playwright MCP
 * prints when it was given a selector rather than an element ref) → the same
 * role and name `getByRole` would have. Stored as CSS it had no name — so a
 * commit button written this way wasn't seen as one, and saving pressed it.
 * `[name="…"s]` is an exact match; `i` or nothing is Playwright's default.
 */
export function roleSelector(selector: string): { role: string; name?: TextMatch; exact?: boolean } | undefined {
  const m = selector.trim().match(/^(?:internal:)?role=([a-z]+)(?:\[name=(["'])((?:\\.|(?!\2).)*)\2([is])?\])?$/);
  if (!m) return undefined;
  const [, role, , rawName, flag] = m;
  if (rawName === undefined) return { role: role! };
  const name = rawName.replace(/\\(.)/g, '$1');
  return { role: role!, name: { source: name, regex: false, flags: '' }, ...(flag === 's' ? { exact: true } : {}) };
}

export interface TextMatch {
  source: string;
  regex: boolean;
  flags: string;
}

function textMatch(node: ts.Node | undefined): TextMatch | undefined {
  if (!node) return undefined;
  if (TS.isStringLiteralLike(node)) return { source: node.text, regex: false, flags: '' };
  const templated = templateText(node);
  if (templated !== undefined) return { source: templated, regex: false, flags: '' };
  if (TS.isRegularExpressionLiteral(node)) {
    // getText() is the literal as written, e.g. `/^No$/i`.
    const raw = node.getText();
    const close = raw.lastIndexOf('/');
    return { source: raw.slice(1, close), regex: true, flags: raw.slice(close + 1) };
  }
  return undefined;
}

/**
 * Read `{ name: 'Login', exact: true }`.
 * Only literal properties are useful; a computed name can't be known statically.
 */
function readOptions(node: ts.Node | undefined): { name?: TextMatch; exact?: boolean } {
  if (!node || !TS.isObjectLiteralExpression(node)) return {};
  const out: { name?: TextMatch; exact?: boolean } = {};
  for (const prop of node.properties) {
    if (!TS.isPropertyAssignment(prop) || !TS.isIdentifier(prop.name)) continue;
    if (prop.name.text === 'name') {
      const match = textMatch(prop.initializer);
      if (match !== undefined) out.name = match;
    }
    if (prop.name.text === 'exact') {
      out.exact = prop.initializer.kind === TS.SyntaxKind.TrueKeyword;
    }
  }
  return out;
}

/**
 * Read `.filter({ hasText: ... })`.
 *
 * THIS IS ADDRESSING, NOT DECORATION. `filter` used to be treated as a
 * refinement "that doesn't change which element we're addressing", which is
 * exactly backwards: `page.locator('label').filter({hasText: 'I accept'})`
 * narrows every label on the page down to one. Dropping it turned a precise
 * locator into `css=label` — and silently, with no warning, so the recording
 * looked clean and would have clicked whatever label happened to be first.
 *
 * `has` / `hasNot` take a Locator rather than text and cannot be represented in
 * the IR, so they are reported instead of quietly ignored.
 */
function readFilter(node: ts.Node | undefined): { hasText?: TextMatch; unsupported?: string } {
  if (!node || !TS.isObjectLiteralExpression(node)) return {};
  for (const prop of node.properties) {
    if (!TS.isPropertyAssignment(prop) || !TS.isIdentifier(prop.name)) continue;
    const key = prop.name.text;
    if (key === 'hasText') {
      const match = textMatch(prop.initializer);
      if (match) return { hasText: match };
      return { unsupported: 'filter({hasText}) with a non-literal value' };
    }
    if (key === 'has' || key === 'hasNot' || key === 'hasNotText') {
      return { unsupported: `filter({${key}})` };
    }
  }
  return {};
}

/** What one link in a locator chain contributes to addressing the element. */
function locatorBit(method: string, args: readonly ts.Expression[]): LocatorBit | undefined {
  const first = args[0];
  switch (method) {
    case 'getByRole': {
      const role = first ? text(first) : undefined;
      const { name, exact } = readOptions(args[1]);
      return role ? { role, ...(name !== undefined ? { name } : {}), ...(exact ? { exact } : {}) } : undefined;
    }
    // The lookup is KEPT, not flattened to text: `getByPlaceholder('Email')`
    // replayed as `getByText('Email')` can never match an input, which has no
    // text. See LocatorBit.by.
    case 'getByPlaceholder':
    case 'getByLabel':
    case 'getByText':
    case 'getByTitle':
    case 'getByAltText': {
      const name = textMatch(first);
      const { exact } = readOptions(args[1]);
      const by = NAME_LOOKUPS[method];
      return name !== undefined ? { name, ...(exact ? { exact } : {}), ...(by ? { by } : {}) } : undefined;
    }
    case 'getByTestId': {
      const id = first ? text(first) : undefined;
      return id !== undefined ? { testId: id } : undefined;
    }
    case 'locator': {
      const css = first ? text(first) : undefined;
      if (css === undefined) return undefined;
      return roleSelector(css) ?? { css };
    }
    case 'frameLocator': {
      const frame = first ? text(first) : undefined;
      // Suffix match, never exact — iframe ids are frequently generated.
      return frame !== undefined ? { frameHint: frame.replace(/^#/, '') } : undefined;
    }
    case 'first':
      return { nth: 0 };
    case 'last':
      return { nth: -1 };
    case 'nth': {
      const n = first && TS.isNumericLiteral(first) ? Number(first.text) : undefined;
      return n !== undefined ? { nth: n } : undefined;
    }
    // NOT a no-op — see readFilter. This is what narrows `locator('label')`
    // from every label on the page down to the one that says "I accept".
    case 'filter': {
      const { hasText, unsupported } = readFilter(first);
      return {
        ...(hasText ? { hasText } : {}),
        ...(unsupported ? { unsupported } : {}),
      };
    }
    // These genuinely don't narrow by anything the IR can express.
    case 'and':
    case 'or':
      return {};
    default:
      return undefined;
  }
}

/**
 * Read an action's argument as either a literal value or a reference.
 *
 * `fill('standard_user')`             → value
 * `fill(MEMBER.email)`                → valueRef 'MEMBER.email'  ← already the IR shape
 * `fill(process.env.SHOP_PASSWORD!)`  → valueRef 'ENV.SHOP_PASSWORD'
 */
function readArgument(arg: ts.Expression | undefined, consts: ReadonlyMap<string, string> = new Map(), envOf: ReadonlyMap<string, string> = new Map()): { value?: string; valueRef?: string } {
  if (!arg) return {};
  const literal = text(arg) ?? templateText(arg);
  if (literal !== undefined) return { value: literal };
  // `fill(member)` with `const member = 'Ada'` in the script: a variable, defaulting to that.
  if (TS.isIdentifier(arg) && consts.has(arg.text) && VAR_NAME.test(arg.text)) return { value: `{{${arg.text}}}` };
  if (TS.isIdentifier(arg) && envOf.has(arg.text)) return { valueRef: `ENV.${envOf.get(arg.text)}` };

  // A script reading its own environment — what an agent's script usually
  // does for a password. Every spelling of it becomes ENV.<NAME>, whose value
  // is then found under that same variable at replay (store/settings.ts).
  const env = envVariable(arg);
  if (env) return { valueRef: `ENV.${env}` };

  if (TS.isPropertyAccessExpression(arg) || TS.isIdentifier(arg)) {
    return { valueRef: arg.getText() };
  }
  if (TS.isTemplateExpression(arg)) return { valueRef: arg.getText() };
  return { valueRef: arg.getText().slice(0, 80) };
}

/**
 * Actions whose FIRST argument is the value (`fill('x')`, `press('Enter')`).
 * Every other action's first argument is its options object.
 */
const VALUE_FIRST = new Set(['fill', 'type', 'press', 'selectOption', 'setInputFiles']);

/**
 * Options that change nothing replay needs to know: it has its own timeouts
 * and settles the page after every step.
 */
const IGNORABLE_OPTIONS = new Set(['timeout', 'noWaitAfter', 'delay', 'trial', 'strict']);

/**
 * Read an action's options — `click({ force: true })`, `fill(x, { force: true })`.
 *
 * THIS USED TO BE READ AS A VALUE. `check({ force: true })` became
 * `valueRef: '{ force: true }'`, so replay never forced the click (it can't
 * reach a checkbox hidden under its styled label without it) and every run
 * demanded a login value called "{ force: true }". `force` is kept; an option
 * the IR can't express (a right click, a modifier key) is reported.
 */
function readActionOptions(arg: ts.Expression | undefined, method: string): { force?: true; unsupported: string[] } {
  if (!arg) return { unsupported: [] };
  if (!TS.isObjectLiteralExpression(arg)) return { unsupported: [`${method}() options that aren't written inline`] };
  const out: { force?: true; unsupported: string[] } = { unsupported: [] };
  for (const prop of arg.properties) {
    const key = prop.name && (TS.isIdentifier(prop.name) || TS.isStringLiteral(prop.name)) ? prop.name.text : undefined;
    if (!key || !TS.isPropertyAssignment(prop)) {
      out.unsupported.push(`${method}() options that aren't plain properties`);
      continue;
    }
    if (key === 'force') {
      if (prop.initializer.kind === TS.SyntaxKind.TrueKeyword) out.force = true;
      else if (prop.initializer.kind !== TS.SyntaxKind.FalseKeyword) out.unsupported.push(`${method}({ force }) with a non-literal value`);
    } else if (!IGNORABLE_OPTIONS.has(key)) {
      out.unsupported.push(`${method}({ ${key} })`);
    }
  }
  return out;
}

/**
 * `selectOption({ label: 'Large' })` / `({ value: 'l' })` → 'Large' / 'l'.
 * Replay's selectOption(string) matches an option's value or its label.
 */
function selectedOption(arg: ts.Expression | undefined): string | undefined {
  if (!arg || !TS.isObjectLiteralExpression(arg) || arg.properties.length !== 1) return undefined;
  const prop = arg.properties[0]!;
  if (!TS.isPropertyAssignment(prop) || !TS.isIdentifier(prop.name)) return undefined;
  if (prop.name.text !== 'label' && prop.name.text !== 'value') return undefined;
  return text(prop.initializer) ?? templateText(prop.initializer);
}

/** `process.env.X`, `process.env.X!`, `process.env['X']`, `process.env.X ?? ''` → 'X'. */
function envVariable(arg: ts.Expression): string | undefined {
  let e: ts.Expression = arg;
  while (true) {
    if (TS.isNonNullExpression(e) || TS.isParenthesizedExpression(e) || TS.isAsExpression(e)) e = e.expression;
    else if (TS.isBinaryExpression(e) && (e.operatorToken.kind === TS.SyntaxKind.QuestionQuestionToken || e.operatorToken.kind === TS.SyntaxKind.BarBarToken)) e = e.left;
    else break;
  }
  const isProcessEnv = (x: ts.Expression) => TS.isPropertyAccessExpression(x) && x.name.text === 'env' && TS.isIdentifier(x.expression) && x.expression.text === 'process';
  if (TS.isPropertyAccessExpression(e) && isProcessEnv(e.expression)) return e.name.text;
  if (TS.isElementAccessExpression(e) && isProcessEnv(e.expression) && TS.isStringLiteralLike(e.argumentExpression)) return e.argumentExpression.text;
  return undefined;
}

/** Does this bit say WHICH element, rather than only narrowing one? */
const addresses = (b: LocatorBit) =>
  b.role !== undefined || b.name !== undefined || b.css !== undefined || b.testId !== undefined;

/** A locator chain, read back to its root. */
interface Target {
  /** The chain starts at something page-like: `page`, `frame`, `this.page`. */
  rooted: boolean;
  /** The chain IS the page — `expect(page)`, not `expect(page.getByX())`. */
  bare: boolean;
  /** The element, with nth / frame / text filter applied. */
  merged: LocatorBit;
  scope?: string[];
  /** A chain step that wasn't understood, kept as a hint. */
  unknown?: string;
  unsupported?: string;
}

/**
 * Unwind `page.getByRole('navigation').getByText('Login').nth(1)` into one
 * element. Shared by actions and assertions, which address the same way.
 */
function readTarget(expr: ts.Expression): Target {
  const bits: LocatorBit[] = [];
  let cursor = expr;
  let unknown: string | undefined;
  while (TS.isCallExpression(cursor) && TS.isPropertyAccessExpression(cursor.expression)) {
    const bit = locatorBit(cursor.expression.name.text, cursor.arguments);
    if (!bit) unknown ??= cursor.expression.name.text;
    else bits.unshift(bit);
    cursor = cursor.expression.expression;
  }

  // The root must be something page-like. `page`, `frame`, a page object's
  // `this.page` — but NOT `expect(...)`, which is an assertion.
  const rootText = cursor.getText();
  const rooted = /(^|\.)page$|^frame$|^context$/.test(rootText);

  // A CHAIN IS SCOPE + TARGET, NOT ONE MERGED ELEMENT.
  //
  // `page.getByRole('navigation').getByText('Login')` addresses the text
  // "Login" *inside* the navigation landmark. Flattening the chain produced
  // role=navigation name="Login" — an element that does not exist, and a
  // locator that would never resolve on replay.
  //
  // So the TARGET is the last link that actually addresses something, and
  // everything before it is scope, kept as a hint rather than folded into the
  // element's own identity.
  let targetIndex = -1;
  for (let i = bits.length - 1; i >= 0; i--) {
    if (addresses(bits[i]!)) {
      targetIndex = i;
      break;
    }
  }
  const target: LocatorBit = targetIndex >= 0 ? bits[targetIndex]! : {};
  const scopeBits = targetIndex > 0 ? bits.slice(0, targetIndex).filter(addresses) : [];

  // nth, frameHint and hasText are positional/structural: they apply to the
  // target wherever in the chain they were written. hasText takes the LAST
  // one, matching nth — in practice a filter directly follows the locator it
  // narrows.
  const nth = [...bits].reverse().find((b) => b.nth !== undefined)?.nth;
  const frameHint = bits.find((b) => b.frameHint !== undefined)?.frameHint;
  const hasText = [...bits].reverse().find((b) => b.hasText !== undefined)?.hasText;
  const unsupported = bits.find((b) => b.unsupported !== undefined)?.unsupported;

  return {
    rooted,
    bare: bits.length === 0 && !unknown,
    merged: {
      ...target,
      ...(nth !== undefined ? { nth } : {}),
      ...(frameHint !== undefined ? { frameHint } : {}),
      ...(hasText !== undefined ? { hasText } : {}),
    },
    ...(scopeBits.length
      ? { scope: scopeBits.map((b) => (b.role ? `role=${b.role}` : b.css ? `css=${b.css}` : `name=${b.name?.source}`)) }
      : {}),
    ...(unknown ? { unknown } : {}),
    ...(unsupported ? { unsupported } : {}),
  };
}

/** The element's identity fields of an event. */
function who(m: LocatorBit): Partial<RawEvent> {
  return {
    ...(m.role ? { role: m.role } : {}),
    // `name` stays a plain string because sig(), selector dedupe and the
    // embeddings all key on it. When the source was a regex, the string is its
    // SOURCE and hints carry the regex-ness so replay can rebuild the real
    // matcher — `exact` would be wrong here, a source like `Version 2\.5`
    // never equals an accessible name.
    ...(m.name !== undefined ? { name: m.name.source } : {}),
    ...(m.exact ? { exact: m.exact } : {}),
  };
}

/** The element's fallback addressing fields of an event. */
function where(m: LocatorBit): Partial<RawEvent> {
  return {
    ...(m.css ? { css: m.css } : {}),
    ...(m.testId ? { testId: m.testId } : {}),
    ...(m.frameHint ? { frameHint: m.frameHint } : {}),
  };
}

/** The hints an addressed event carries, plus any the caller adds. */
function hintsOf(t: Target, extra: Record<string, unknown> = {}): { hints?: Record<string, unknown> } {
  const m = t.merged;
  const hints: Record<string, unknown> = {
    ...(m.nth !== undefined ? { nth: m.nth } : {}),
    ...(t.scope ? { scope: t.scope } : {}),
    ...(t.unknown ? { unparsedChainStep: t.unknown } : {}),
    ...(m.hasText
      ? { hasText: m.hasText.source, ...(m.hasText.regex ? { hasTextRegex: true, hasTextFlags: m.hasText.flags } : {}) }
      : {}),
    ...(m.name?.regex ? { nameRegex: true, nameFlags: m.name.flags } : {}),
    ...(m.by ? { by: m.by } : {}),
    ...extra,
  };
  return Object.keys(hints).length ? { hints } : {};
}

/**
 * `expect(x).toBeVisible()`, `expect.soft(x).not.toBeChecked()` → its parts.
 * `poll` is reported as its own kind: it takes a function, not a locator.
 */
function expectCall(node: ts.CallExpression): { matcher: string; negated: boolean; subject?: ts.Expression; flavour: string } | undefined {
  if (!TS.isPropertyAccessExpression(node.expression)) return undefined;
  const matcher = node.expression.name.text;
  let recv = node.expression.expression;
  let negated = false;
  if (TS.isPropertyAccessExpression(recv) && recv.name.text === 'not') {
    negated = true;
    recv = recv.expression;
  }
  if (!TS.isCallExpression(recv)) return undefined;
  const callee = recv.expression;
  const flavour = TS.isIdentifier(callee) && callee.text === 'expect'
    ? 'expect'
    : TS.isPropertyAccessExpression(callee) && TS.isIdentifier(callee.expression) && callee.expression.text === 'expect'
      ? `expect.${callee.name.text}`
      : undefined;
  if (!flavour) return undefined;
  return { matcher, negated, flavour, ...(recv.arguments[0] ? { subject: recv.arguments[0] } : {}) };
}

/** Waits that sit in `Promise.all([...])` beside the action that triggers them. */
const WAIT_METHODS = new Set(['waitForURL', 'waitForSelector', 'waitForLoadState', 'waitForNavigation', 'waitForResponse', 'waitForRequest', 'waitForEvent']);

/** Steps that check rather than act — the same set replay treats as waits. */
const WAIT_ACTIONS = new Set(['wait_url', 'wait_text', 'wait_response', 'assert', 'snapshot']);

const isWaitCall = (e: ts.Expression): boolean => {
  const x = TS.isAwaitExpression(e) ? e.expression : e;
  return TS.isCallExpression(x) && TS.isPropertyAccessExpression(x.expression) && WAIT_METHODS.has(x.expression.name.text);
};

export async function parseScript(
  filePath: string,
  appSlug: string,
  fallbackUrl?: string,
): Promise<ParsedScript> {
  return parseScriptSource(await readFile(filePath, 'utf8'), filePath, appSlug, fallbackUrl);
}

/**
 * Read Playwright code handed over as text — the lines Playwright MCP printed
 * as an agent explored, pasted together, no test wrapper needed. `filePath`
 * names where it came from, and is where upload paths are looked up from.
 */
export async function parseScriptSource(
  source: string,
  filePath: string,
  appSlug: string,
  fallbackUrl?: string,
): Promise<ParsedScript> {
  await loadTypescript();
  const sourceFile = TS.createSourceFile(
    basename(filePath),
    source,
    TS.ScriptTarget.Latest,
    /* setParentNodes */ true,
    filePath.endsWith('.js') ? TS.ScriptKind.JS : TS.ScriptKind.TS,
  );

  const events: RawEvent[] = [];
  const warnings: string[] = [];
  const dropped: string[] = [];
  const consts = literalConsts(sourceFile);
  const fromEnv = envConsts(sourceFile);
  const tests = testsIn(sourceFile);
  if (tests.length > 1) {
    throw new Error(`${basename(filePath)} has ${tests.length} tests (${tests.slice(0, 4).map((t) => `"${t}"`).join(', ')}${tests.length > 4 ? ', …' : ''}) — one flow is one test: save each from its own file, or its own code`);
  }
  const declaredInFile = declaredIn(sourceFile);

  // A static read cannot know which page it is on, so the last goto (or literal
  // URL wait) stands in. Anything before the first goto is attributed to the
  // fallback URL. It is a guess: the first replay that passes replaces it with
  // the page each step actually ran on (flows/save.ts, stepsFrom).
  let currentUrl = fallbackUrl ?? '';
  let startUrl = fallbackUrl ?? '';

  const snippet = (node: ts.Node) => node.getText().replace(/\s+/g, ' ').slice(0, 80);
  const drop = (why: string, node: ts.Node) => dropped.push(`${why}: ${snippet(node)}`);
  /**
   * A WAIT that can't be kept refuses the save. Dropping a check only makes the
   * flow check less; dropping a wait makes the next step run too early, and a
   * login that hasn't finished yet then fails somewhere that says nothing about it.
   */
  const refuse = (why: string, node: ts.Node) => warnings.push(`${why}: ${snippet(node)}`);

  /**
   * A statement kept as code: run as written, with `page`, `context`,
   * `request` and `expect`. A literal const it reads from outside comes with
   * it; anything else from outside can't, and refuses the save.
   */
  const pushCode = (node: ts.Node) => {
    const inside = declaredIn(node);
    const outside = [...namesUsed(node)].filter((n) => !inside.has(n) && !IN_SCOPE.has(n) && declaredInFile.has(n));
    const prelude: string[] = [];
    for (const n of outside) {
      if (consts.has(n)) prelude.push(`const ${n} = ${JSON.stringify(consts.get(n))};`);
      else if (fromEnv.has(n)) prelude.push(`const ${n} = process.env[${JSON.stringify(fromEnv.get(n))}] ?? '';`);
      else return refuse(`kept as code, but it reads "${n}", which is set outside it — set it inside, or inline it`, node);
    }
    events.push({
      seq: events.length, ts: events.length, action: 'code', value: [...prelude, node.getText()].join('\n'),
      url: currentUrl, resolution: 'script-literal',
    });
  };
  /** Does this statement call something no other step can say? */
  const needsCode = (node: ts.Node): boolean => {
    if (CONTROL_FLOW(node)) return /\b(page|context|request)\b/.test(node.getText());
    if (!TS.isExpressionStatement(node) && !TS.isVariableStatement(node)) return false;
    let found = false;
    const visit = (n: ts.Node) => {
      if (found) return;
      if (TS.isCallExpression(n) && TS.isPropertyAccessExpression(n.expression)) {
        const method = n.expression.name.text;
        const root = n.expression.getText().split('.')[0];
        // The one evaluate shape that is a step of its own: scrolling a pane.
        if (CODE_CALLS.has(method) && !(method.startsWith('evaluate') && scrollContainerFrom(n))) found = true;
        else if (root === 'request' || /^page\.(keyboard|mouse)\./.test(n.expression.getText())) found = true;
      }
      // A function it defines (a test's body, a callback) holds statements of its own, read one by one.
      if (TS.isArrowFunction(n) || TS.isFunctionExpression(n)) return;
      TS.forEachChild(n, visit);
    };
    visit(node);
    return found;
  };

  /** A URL wait, from `waitForURL(x)` or `expect(page).toHaveURL(x)`. */
  const pushWaitUrl = (arg: ts.Expression | undefined, node: ts.Node, more: Record<string, unknown> = {}) => {
    const match = textMatch(arg);
    if (!match) return refuse('URL wait with a non-literal URL — write it as a string, glob or /regex/', node);
    events.push({
      seq: events.length,
      ts: events.length,
      action: 'wait_url',
      value: match.source,
      url: currentUrl,
      resolution: 'script-literal',
      ...(match.regex || Object.keys(more).length ? { hints: { ...(match.regex ? { urlRegex: true, urlFlags: match.flags } : {}), ...more } } : {}),
    });
    // A wait for a plain address says which page the steps after it are on —
    // the best a static read can do. A regex or a glob names no single page.
    // Only an address that is one: a bare word like 'dashboard' is a substring
    // replay looks for, not a path to resolve.
    const plain = !match.regex && !match.source.includes('*');
    if (plain && /^https?:\/\//.test(match.source)) currentUrl = match.source;
    else if (plain && match.source.startsWith('/') && fallbackUrl) currentUrl = absolute(match.source, fallbackUrl);
  };

  /** A `wait_response` step from what waitForResponse() was given. */
  const pushWaitResponse = (arg: ts.Expression | undefined, node: ts.Node, more: Record<string, unknown> = {}) => {
    const { check, why } = responseWaitFrom(arg);
    if (!check) return refuse(why ?? 'waitForResponse() it could not read', node);
    const { url, ...found } = check;
    const rest = { ...found, ...more };
    events.push({
      seq: events.length, ts: events.length, action: 'wait_response', value: url,
      url: currentUrl, resolution: 'script-literal', ...(Object.keys(rest).length ? { hints: rest } : {}),
    });
  };

  // `const answer = page.waitForResponse(...)`, the click, then `await answer`:
  // Playwright's way of not missing a fast response. The wait belongs where it
  // is AWAITED — after the click — not where it was set up. Where it was set up
  // is kept too: set up before two clicks, it counts answers to the first.
  const deferred = new Map<string, { call: ts.CallExpression; at: number }>();
  /** How many actions ran since event `at`: the wait counts answers from the first of them. */
  const actionsSince = (at: number) => events.slice(at).filter((e) => !WAIT_ACTIONS.has(e.action)).length;
  const sinceHint = (at: number) => (actionsSince(at) > 1 ? { fromActionsBack: actionsSince(at) } : {});

  /** An `assert` step on an element (or, for `title`, the page). */
  const pushAssert = (t: Target, kind: AssertKind, arg: ts.Expression | undefined, node: ts.Node, more: Record<string, unknown> = {}) => {
    const needsValue = kind === 'text' || kind === 'contains' || kind === 'value' || kind === 'title';
    let valued: { value?: string; valueRef?: string } = {};
    const extra: Record<string, unknown> = { assert: kind, ...more };
    if (needsValue) {
      const match = textMatch(arg);
      if (match) {
        valued = { value: match.source };
        if (match.regex) Object.assign(extra, { valueRegex: true, valueFlags: match.flags });
        // A literal password in an assertion is still a literal password.
        if (kind === 'value' && !match.regex) {
          const hint = t.merged.name?.source || t.merged.testId || t.merged.css || 'field';
          valued = redactValue(hint, match.source, undefined, [t.merged.name?.source, t.merged.css, t.merged.testId].filter(Boolean).join(' '));
        }
      } else if (arg && !TS.isArrayLiteralExpression(arg)) {
        valued = readArgument(arg, consts, fromEnv);
      } else {
        return drop(`${kind} check with no single expected value, not kept`, node);
      }
    }
    events.push({
      seq: events.length,
      ts: events.length,
      action: 'assert',
      ...who(t.merged),
      ...valued,
      ...where(t.merged),
      url: currentUrl,
      resolution: 'script-literal',
      ...hintsOf(t, extra),
    });
  };

  /** `expect(...)` — kept if the IR can say it, otherwise reported. */
  const visitExpect = (node: ts.CallExpression, ex: NonNullable<ReturnType<typeof expectCall>>) => {
    if (SNAPSHOT_CALLS.has(ex.matcher)) return; // a visual checkpoint, handled above
    if (ex.flavour !== 'expect' && ex.flavour !== 'expect.soft') return drop(`${ex.flavour}() is not kept`, node);
    if (!ex.subject) return drop('expect() with nothing to check, not kept', node);

    const t = readTarget(ex.subject);
    if (!t.rooted) {
      return drop('assertion on a value or a locator held in a variable, not kept — write the locator inline, e.g. expect(page.getByRole(...))', node);
    }
    const arg = node.arguments[0];
    const { matcher, negated } = ex;
    // `{ timeout }` comes after the expected value, or first when there is none.
    const valued = ['toHaveURL', 'toHaveTitle', 'toHaveText', 'toContainText', 'toHaveValue'].includes(matcher);
    const more = timeoutHint(node.arguments[valued ? 1 : 0]);

    if (t.bare) {
      if (matcher === 'toHaveURL' && !negated) return pushWaitUrl(arg, node, more);
      if (matcher === 'toHaveTitle' && !negated) return pushAssert(t, 'title', arg, node, more);
      return drop(`page assertion ${negated ? 'not.' : ''}${matcher}() is not kept`, node);
    }
    if (!addresses(t.merged)) return drop('assertion on an element with no usable locator, not kept', node);
    if (t.unsupported) warnings.push(`${t.unsupported} could not be represented: ${snippet(node)}`);

    const kind: AssertKind | undefined =
      matcher === 'toBeVisible' ? (negated ? 'hidden' : 'visible')
      : matcher === 'toBeHidden' ? (negated ? 'visible' : 'hidden')
      : matcher === 'toBeChecked' ? (negated ? 'unchecked' : 'checked')
      : matcher === 'toBeEnabled' ? (negated ? 'disabled' : 'enabled')
      : matcher === 'toBeDisabled' ? (negated ? 'enabled' : 'disabled')
      : negated ? undefined
      : matcher === 'toBeEditable' ? 'editable'
      : matcher === 'toBeFocused' ? 'focused'
      : matcher === 'toHaveText' ? 'text'
      : matcher === 'toContainText' ? 'contains'
      : matcher === 'toHaveValue' ? 'value'
      : undefined;
    if (!kind) return drop(`assertion ${negated ? 'not.' : ''}${matcher}() is not kept`, node);
    pushAssert(t, kind, arg, node, more);
  };

  const visit = (node: ts.Node): void => {
    // CODE THAT ISN'T ONE STEP PER LINE. A loop or a branch runs its page calls
    // as many times as it decides while running, and a mock, a call to the
    // server or a dialog handler is no page action at all. Read as steps, each
    // became a different test (a loop's body once, a branch always taken, a
    // handler gone). Kept whole and run as written instead.
    if (needsCode(node)) { pushCode(node); return; }
    if (TS.isVariableDeclaration(node) && TS.isIdentifier(node.name) && node.initializer && TS.isCallExpression(node.initializer)
      && TS.isPropertyAccessExpression(node.initializer.expression) && node.initializer.expression.name.text === 'waitForResponse') {
      deferred.set(node.name.text, { call: node.initializer, at: events.length });
      return;
    }
    // `expect((await (await response5).json())?.items?.[0]?.id).toBe(3)` — how
    // `emit` checks a field of the answer: the wait, with the check on it.
    if (TS.isExpressionStatement(node)) {
      const m = node.getText().match(/^expect\(\(await \(await (\w+)\)\.json\(\)\)((?:\?\.(?:\w+|\[\d+\]))+)\)\.(toBe|toBeGreaterThan|toBeDefined)\(([^)]*)\);?$/);
      const kept = m && deferred.get(m[1]!);
      if (m && kept) {
        deferred.delete(m[1]!);
        const field = m[2]!.split('?.').filter(Boolean).map((k) => k.replace(/^\[(\d+)\]$/, '$1')).join('.');
        let expected: unknown;
        try { expected = m[4] ? JSON.parse(m[4]) : undefined; } catch { expected = undefined; }
        const check = m[3] === 'toBe' ? { equals: expected } : m[3] === 'toBeGreaterThan' ? { above: Number(m[4]) } : {};
        pushWaitResponse(kept.call.arguments[0], kept.call, { field, ...check, ...timeoutHint(kept.call.arguments[1]), ...sinceHint(kept.at) });
        return;
      }
    }
    if (TS.isAwaitExpression(node) && TS.isIdentifier(node.expression) && deferred.has(node.expression.text)) {
      const { call, at } = deferred.get(node.expression.text)!;
      deferred.delete(node.expression.text);
      pushWaitResponse(call.arguments[0], call, { ...timeoutHint(call.arguments[1]), ...sinceHint(at) });
      return;
    }

    // `Promise.all([page.waitForURL(x), page.click(y)])` — the wait is written
    // first but happens after the click it waits on. Replay is sequential, so
    // the actions go first and the waits after them.
    if (
      TS.isArrayLiteralExpression(node) &&
      TS.isCallExpression(node.parent) &&
      /^Promise\.(all|allSettled|race)$/.test(node.parent.expression.getText()) &&
      node.elements.some(isWaitCall)
    ) {
      for (const e of node.elements) if (!isWaitCall(e)) visit(e);
      for (const e of node.elements) if (isWaitCall(e)) visit(e);
      return;
    }

    // VISUAL CHECKPOINTS, WHICH ARE NOT PAGE METHODS.
    //
    // `expect(page).toHaveScreenshot('x.png')` is a chain off expect(), and a
    // helper like `checkpoint(page, testInfo, '01-bmi')` is a bare call — so
    // neither reaches the page-rooted walker below, and both were silently
    // dropped. They are the most valuable thing in the file for this purpose:
    // somebody decided, by hand, exactly where a picture is worth taking.
    if (TS.isCallExpression(node)) {
      const callee = TS.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : TS.isIdentifier(node.expression)
          ? node.expression.text
          : undefined;

      // A PERSON'S STEP: `human('Approve the visit in the provider portal',
      // { untilText: 'Visit accepted' })`. Not Playwright — a marker an agent
      // writes where it had to ask someone. Read, never run.
      if (callee === 'human' && TS.isIdentifier(node.expression)) {
        const instruction = node.arguments[0] ? text(node.arguments[0]) : undefined;
        if (!instruction) {
          warnings.push(`human() needs what the person must do, as a literal string: ${snippet(node)}`);
        } else {
          const until = readUntil(node.arguments[1]);
          for (const u of until.unsupported) warnings.push(`human({ ${u} }) cannot be represented: ${snippet(node)}`);
          events.push({
            seq: events.length,
            ts: events.length,
            action: 'human',
            value: instruction,
            url: currentUrl,
            resolution: 'script-literal',
            ...(until.url || until.text || until.response
              ? { hints: { ...(until.url ? { untilUrl: until.url } : {}), ...(until.text ? { untilText: until.text } : {}), ...(until.response ? { untilResponse: until.response } : {}) } }
              : {}),
          });
          if (until.url?.startsWith('/') && fallbackUrl && !until.url.includes('*')) currentUrl = absolute(until.url, fallbackUrl);
        }
        return;
      }

      if (callee && SNAPSHOT_CALLS.has(callee)) {
        // The label is the first string literal in the arguments, wherever it
        // sits — `toHaveScreenshot('x.png')` has it first, `checkpoint(page,
        // testInfo, 'x')` third.
        const raw = node.arguments.map(text).find((t) => t !== undefined);
        const label = raw?.replace(/\.png$/i, '');
        if (label) {
          events.push({
            seq: events.length,
            ts: events.length,
            action: 'snapshot',
            value: label,
            url: currentUrl,
            resolution: 'script-literal',
          });
        } else {
          warnings.push(`visual checkpoint with no literal name: ${snippet(node)}`);
        }
      }

      // ASSERTIONS. These used to vanish without a word, leaving a flow that
      // only proved its buttons exist. Which are kept: see AssertKind.
      const ex = expectCall(node);
      if (ex) {
        visitExpect(node, ex);
        // The subject's own chain is addressing, not actions — don't walk it.
        return;
      }
    }

    if (TS.isCallExpression(node) && TS.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const action = ACTIONS[method];

      // An unmappable call is REPORTED, never dropped. See UNEXPRESSIBLE.
      if (!action && UNEXPRESSIBLE.has(method)) {
        const scroll = method.startsWith('evaluate') ? scrollContainerFrom(node) : undefined;
        if (scroll) {
          events.push({
            seq: events.length,
            ts: events.length,
            action: 'scroll_container',
            css: scroll.css,
            value: scroll.edge,
            url: currentUrl,
            // The pane was addressed by CSS in the spec and nothing resolved a
            // role or name for it, which is precisely what 'unresolved' means.
            resolution: 'unresolved',
          });
        } else {
          warnings.push(`${method}() cannot be expressed by the IR, step DROPPED: ${snippet(node)}`);
        }
      }

      // WAITS on the page.
      if (!action && WAIT_METHODS.has(method) && readTarget(node.expression.expression).rooted) {
        const arg = node.arguments[0];
        if (method === 'waitForURL') pushWaitUrl(arg, node, timeoutHint(node.arguments[1]));
        else if (method === 'waitForSelector') {
          const css = arg ? text(arg) : undefined;
          if (css === undefined) refuse('waitForSelector with a non-literal selector', node);
          else {
            const state = readState(node.arguments[1]);
            const kind: AssertKind = state === 'hidden' || state === 'detached' ? 'hidden' : 'visible';
            pushAssert({ rooted: true, bare: false, merged: { css } }, kind, undefined, node, timeoutHint(node.arguments[1]));
          }
        } else if (method === 'waitForResponse') {
          pushWaitResponse(node.arguments[0], node, timeoutHint(node.arguments[1]));
        } else if (!SETTLING_WAITS.has(method)) {
          refuse(`${method}() can't be replayed — wait for what it leads to (waitForResponse, waitForURL, or a locator's waitFor())`, node);
        } else if (method === 'waitForLoadState' && arg && text(arg) === 'networkidle') {
          // Replay settles after every step, but not on a quiet network. Not
          // refused: most scripts use it as a habit, not because it's needed.
          drop("waitForLoadState('networkidle') is not kept — replay doesn't wait for a quiet network; if a step needs a response first, waitForResponse it", node);
        }
        // waitForLoadState / waitForNavigation: replay settles after every step anyway.
      }

      // `page.getByRole('heading', …).waitFor()` — a wait for an element. Kept
      // as a check that it's there, which replay retries until it is.
      if (!action && method === 'waitFor') {
        const t = readTarget(node.expression.expression);
        if (!t.rooted) refuse('waitFor() on a locator held in a variable — write the locator inline, e.g. page.getByRole(...).waitFor()', node);
        else if (t.bare || !addresses(t.merged)) refuse('waitFor() on something with no usable locator', node);
        else {
          const state = readState(node.arguments[0]);
          pushAssert(t, state === 'hidden' || state === 'detached' ? 'hidden' : 'visible', undefined, node, timeoutHint(node.arguments[0]));
        }
      }

      if (action) {
        const t = readTarget(node.expression.expression);
        if (t.rooted) {
          const merged = t.merged;
          if (t.unsupported) {
            warnings.push(`${t.unsupported} could not be represented: ${snippet(node)}`);
          }

          if (action === 'goto') {
            const urlArg = node.arguments[0];
            const literal = urlArg ? text(urlArg) : undefined;
            // RESOLVE AGAINST THE BASE URL. Playwright specs are written with
            // relative paths on purpose — `page.goto('/overview')` plus a
            // `baseURL` in the config — so the literal alone is not navigable.
            // Storing it raw produced "Cannot navigate to invalid URL" on the
            // very first step of every imported spec.
            const url = literal && fallbackUrl ? absolute(literal, fallbackUrl) : literal;
            if (url) {
              currentUrl = url;
              if (!startUrl) startUrl = url;
              events.push({
                seq: events.length,
                ts: events.length,
                action: 'goto',
                value: url,
                url,
                resolution: 'script-literal',
              });
            } else {
              warnings.push(`goto with a non-literal URL: ${snippet(node)}`);
            }
          } else if (!addresses(merged)) {
            warnings.push(`unaddressable ${action}: ${snippet(node)}`);
          } else {
            const takesValue = VALUE_FIRST.has(method);
            const options = readActionOptions(node.arguments[takesValue ? 1 : 0], method);
            for (const o of options.unsupported) warnings.push(`${o} cannot be represented, ignored: ${snippet(node)}`);

            let raw: { value?: string; valueRef?: string } = {};
            if (takesValue) {
              const first = node.arguments[0];
              const option = method === 'selectOption' ? selectedOption(first) : undefined;
              if (option !== undefined) raw = { value: option };
              else if (first && (TS.isObjectLiteralExpression(first) || TS.isArrayLiteralExpression(first))) {
                warnings.push(`${method}() with ${TS.isArrayLiteralExpression(first) ? 'several values' : 'an options object'} cannot be represented: ${snippet(node)}`);
              } else raw = readArgument(first, consts, fromEnv);
            }
            const fieldHint = merged.name?.source || merged.testId || merged.css || 'field';
            const secretSignal = [merged.name?.source, merged.css, merged.testId].filter(Boolean).join(' ');

            // A literal password in a committed test still must not reach the
            // corpus. A valueRef is already a reference and passes through.
            // An upload's argument is a PATH, not a value to redact — and it
            // needs resolving against the spec's own repo before it can be read.
            // A press's argument is a KEY: `press('Enter')` in the password box
            // is how a login is submitted, and redacting it made replay press
            // the password instead.
            const valued =
              action === 'upload' && raw.value !== undefined
                ? { value: resolveFixture(raw.value, filePath) }
                : action === 'press'
                  ? raw
                : raw.value !== undefined
                  ? redactValue(fieldHint, raw.value, undefined, secretSignal)
                  : raw;

            events.push({
              seq: events.length,
              ts: events.length,
              action,
              ...who(merged),
              ...valued,
              ...where(merged),
              url: currentUrl,
              resolution: 'script-literal',
              ...hintsOf(t, options.force ? { force: true } : {}),
            });
          }
        }
      }
    }
    TS.forEachChild(node, visit);
  };

  visit(sourceFile);
  for (const [name, { call }] of deferred) refuse(`waitForResponse() kept in "${name}" but never awaited`, call);
  // A variable is filled in a step's own name or value only — not in a locator it's scoped by.
  for (const e of events) {
    if (e.hints && JSON.stringify(e.hints).includes('{{')) warnings.push(`a \${…} in a filter or an outer locator can't be a variable — only in the element's own name, or a value: ${e.action} ${e.name ?? ''}`.trim());
  }
  // Defaults for its variables: the script's own literal consts. One with none is asked for when saved.
  const used = varsOf(events).filter((v) => consts.has(v));

  return {
    recording: buildRecording(
      { source: 'script', origin: filePath, appSlug, startUrl, ...(used.length ? { vars: Object.fromEntries(used.map((v) => [v, consts.get(v)!])) } : {}) },
      events.map((e, i) => ({ ...e, seq: i })),
    ),
    warnings,
    dropped,
  };
}

/**
 * What `waitForResponse(x)` waits for. A string or glob is the address; a
 * predicate is read for the three things it usually tests —
 * `r.url().includes('/api/visits') && r.status() === 201 && r.request().method() === 'POST'`.
 * Read from source text, so anything cleverer is reported rather than guessed.
 */
function responseWaitFrom(arg: ts.Expression | undefined): { check?: Record<string, unknown> & { url: string }; why?: string } {
  if (!arg) return { why: 'waitForResponse() with nothing to wait for' };
  const literal = text(arg);
  if (literal) return { check: { url: literal } };
  if (TS.isRegularExpressionLiteral(arg)) {
    const match = textMatch(arg);
    if (match?.regex) return { check: { url: match.source, urlRegex: true, urlFlags: match.flags } };
  }
  if (!TS.isArrowFunction(arg) && !TS.isFunctionExpression(arg)) return { why: 'waitForResponse() with a predicate held in a variable' };
  const body = arg.body.getText();
  const url = body.match(/\.url\(\)\s*(?:\.(?:includes|endsWith|startsWith)\(\s*|===?\s*)['"`]([^'"`]+)['"`]/)?.[1];
  // `/\/api\/visits/i.test(r.url())` — the shape `emit` writes for a regex or a glob.
  const regex = url ? undefined : body.match(/(?:^|[^\w$])\/((?:[^/\\\n]|\\.)+)\/([a-z]*)\.test\(\s*\w+\.url\(\)\s*\)/);
  if (!url && !regex) return { why: 'waitForResponse() predicate with no literal address in it (r.url().includes(\'…\'))' };
  const status = body.match(/\.status\(\)\s*===?\s*(\d{3})/)?.[1];
  const method = body.match(/\.method\(\)\s*===?\s*['"`]([A-Za-z]+)['"`]/)?.[1];
  return {
    check: {
      url: url ?? regex![1]!, ...(regex ? { urlRegex: true, urlFlags: regex[2] } : {}),
      ...(status ? { status: Number(status) } : {}), ...(method ? { method: method.toUpperCase() } : {}),
    },
  };
}

/** `{ untilUrl: '/done', untilText: 'Accepted' }`, literals only. */
function readUntil(node: ts.Node | undefined): { url?: string; text?: string; response?: unknown; unsupported: string[] } {
  const out: { url?: string; text?: string; response?: unknown; unsupported: string[] } = { unsupported: [] };
  if (!node) return out;
  if (!TS.isObjectLiteralExpression(node)) return { unsupported: ['options not written inline'] };
  for (const prop of node.properties) {
    const key = prop.name && TS.isIdentifier(prop.name) ? prop.name.text : '?';
    const value = TS.isPropertyAssignment(prop) ? text(prop.initializer) : undefined;
    if (key === 'untilUrl' && value) out.url = value;
    else if (key === 'untilText' && value) out.text = value;
    else if (key === 'untilResponse' && value) out.response = value;
    else if (key === 'untilResponse' && TS.isPropertyAssignment(prop) && TS.isObjectLiteralExpression(prop.initializer)) {
      // { url, method, status, field, equals | above } — literal values only.
      const o: Record<string, unknown> = {};
      for (const q of prop.initializer.properties) {
        if (!TS.isPropertyAssignment(q) || !TS.isIdentifier(q.name)) continue;
        const v = q.initializer;
        o[q.name.text] = TS.isNumericLiteral(v) ? Number(v.text)
          : v.kind === TS.SyntaxKind.TrueKeyword ? true : v.kind === TS.SyntaxKind.FalseKeyword ? false : text(v);
      }
      if (typeof o.url === 'string') out.response = o;
      else out.unsupported.push('untilResponse without a literal url');
    } else out.unsupported.push(key);
  }
  return out;
}

/**
 * `{ timeout: 15000 }` in a call's options → `{ timeoutMs: 15000 }`, the hint
 * replay reads to let this one step wait longer than the rest.
 */
function timeoutHint(node: ts.Node | undefined): { timeoutMs?: number } {
  if (!node || !TS.isObjectLiteralExpression(node)) return {};
  for (const prop of node.properties) {
    if (TS.isPropertyAssignment(prop) && TS.isIdentifier(prop.name) && prop.name.text === 'timeout' && TS.isNumericLiteral(prop.initializer)) {
      const ms = Number(prop.initializer.text.replace(/_/g, ''));
      if (ms > 0) return { timeoutMs: ms };
    }
  }
  return {};
}

/** `{ state: 'hidden' }` → 'hidden'. */
function readState(node: ts.Node | undefined): string | undefined {
  if (!node || !TS.isObjectLiteralExpression(node)) return undefined;
  for (const prop of node.properties) {
    if (TS.isPropertyAssignment(prop) && TS.isIdentifier(prop.name) && prop.name.text === 'state') return text(prop.initializer);
  }
  return undefined;
}

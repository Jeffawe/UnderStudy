/**
 * Replay — re-run a RawRecording headless, and watch everything.
 *
 * Three jobs, and only the first is obvious:
 *
 *  1. VERIFY. A recording that will not reproduce must never become memory.
 *     Bad memory is worse than no memory, because the agent acts on it
 *     confidently.
 *
 *  2. ENRICH. Per-step page fingerprint, console errors, network responses with
 *     bodies. All of it captured unconditionally and with no model involved,
 *     which is what makes findings detection free and what gives flow-drift its
 *     baseline.
 *
 *  3. CONFIRM ADDRESSING. Names are computed in-page at capture, but a name
 *     that resolved then may not resolve now. Replay is where a locator is
 *     proven to still find exactly one element.
 *
 * THE STEP WALKER HERE IS THE EXECUTOR'S STEP WALKER. Running a recording and
 * running a bound plan are the same operation — resolve a locator, act, compute
 * sig(), compare, capture. This is not scaffolding for the recorder; it is the
 * first half of the thing that runs tests.
 */

import { bindStep } from './vars.js';
import { parseOutline, OUTLINE_MAX, type Control } from './outline.js';
import { type Frame, type Locator, type Page, type Response } from 'playwright';
import { openLease } from './browser.js';
import { computeSig, urlPattern, waitForAriaStable } from './sig.js';
import { describeResponse, forced, humanUntil, responseCheckOf, testIdSelector, LOOKUP_METHOD, type HumanUntil, type ResponseCheck, type RawEvent, type RawRecording, literalValue } from './recording.js';
import type { StorageState } from './auth-cache.js';

export interface StepOutcome {
  seq: number;
  action: string;
  ok: boolean;
  /** Why it failed, in one line. */
  error?: string;
  /** The page's controls after the step (no field values) — kept on the page map, compared next time. */
  outline?: Control[];
  /** Page fingerprint AFTER the step. Concatenated into sigSequence. */
  sig?: string;
  /**
   * Pages the step went through on its way to `sig` (`/offer`, then on to
   * `/checkout` by itself): addresses only, as nothing settled on them.
   */
  passedThrough?: string[];
  durationMs: number;
  /** How many elements the locator matched. 1 is healthy; >1 is ambiguous. */
  matched?: number;
  /** Set when a filled value did not survive being written. */
  roundTripMismatch?: { expected: string; actual: string };
  /**
   * Set when the page after this step is NOT the page the step recorded.
   *
   * NOT automatically a failure: an app can legitimately gain a banner or a
   * cookie prompt. It becomes a finding, and triage says what it means.
   */
  unexpectedPage?: { expected: string; observed: string };
  /** Lessons whose trigger matched this step, and therefore fired. */
  lessonsApplied?: Array<{ lessonId: string; kind: string; title: string }>;
  /** Set when it failed and a person did it by hand in the open browser (`onStuck`). */
  viaHandoff?: boolean;
  /** A `human` step: how it was finished — a person said so, or the page showed it. */
  viaHuman?: 'answered' | 'page';
  /**
   * Set when role+name matched several elements and something more specific
   * had to disambiguate — a name that is not unique is a latent flake even
   * when the step passes.
   */
  ambiguousByName?: { matched: number; disambiguatedBy: string };
  /**
   * Set when role+name matched NOTHING and a captured fallback (test id or
   * css) found the element instead. This is the other half of "raw CSS is the
   * last resort" — a role means nothing when the app renders the control as a
   * bare div/span with no ARIA semantics, which getByRole can never match no
   * matter how accurately the name was captured.
   */
  roleHadNoMatch?: { fellBackTo: string };
  /** A failed assertion: what it actually found, e.g. the visible text near where the expected text should be. */
  saw?: string;
  /**
   * The page this step ran on (its address just before acting). What a step's
   * `url` should have been all along — a script read statically can only guess.
   */
  at?: string;
  /**
   * Found but deliberately NOT done: the step a `stopBefore` replay stopped at.
   * Its control was there, visible and enabled; it was never clicked.
   */
  held?: true;
}

/** An assertion that failed, carrying what it actually saw. */
class AssertionFailed extends Error {
  constructor(message: string, readonly saw?: string) {
    super(message);
  }
}

/**
 * The part of a page's text worth showing next to an expected string that
 * wasn't there: a window around the longest run of the expected words that IS
 * there ("Total Transactions 9" for an expected "Total Transactions 10"), or
 * the start of the text if none is. Pure; exported for tests.
 */
export function excerpt(actual: string, expected: string | undefined, width = 160): string {
  const text = actual.replace(/\s+/g, ' ').trim();
  if (text.length <= width) return text;
  const words = (expected ?? '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lower = text.toLowerCase();
  for (let k = words.length; k >= 1; k--) {
    for (let start = 0; start + k <= words.length; start++) {
      const phrase = words.slice(start, start + k).join(' ').toLowerCase();
      if (phrase.length < 3) continue;
      const at = lower.indexOf(phrase);
      if (at < 0) continue;
      const from = Math.max(0, Math.min(at - Math.floor(width / 3), text.length - width));
      return `${from > 0 ? '…' : ''}${text.slice(from, from + width)}${from + width < text.length ? '…' : ''}`;
    }
  }
  return `${text.slice(0, width)}…`;
}

export interface CapturedSignal {
  kind: 'console' | 'pageerror' | 'requestfailed' | 'http';
  /** console only: console.error or console.warn. Warnings are kept as evidence but aren't findings. */
  level?: 'error' | 'warning';
  /** Step this happened during — the correlation that makes signals useful. */
  duringStep: number;
  text: string;
  url?: string;
  status?: number;
  body?: string;
}

export interface ReplayResult {
  hash: string;
  ok: boolean;
  steps: StepOutcome[];
  /** The observed path of page fingerprints — the flow-drift baseline. */
  sigSequence: string[];
  signals: CapturedSignal[];
  durationMs: number;
  /** Set when the replay stopped, as asked, before this step (see `stopBefore`). */
  stoppedBefore?: number;
  /** With `endChecks`: what the last page showed, as steps that would check it. */
  endChecks?: EndCheck[];
}

/** A check of how the flow ended, offered for someone to approve — never added by itself. */
export interface EndCheck {
  action: 'assert' | 'wait_text';
  role?: string;
  name?: string;
  value?: string;
  hints?: Record<string, unknown>;
}

export interface ReplayOptions {
  /** The app's handlers: controls to click whenever they appear, and what to do with dialogs. */
  handlers?: { dismiss?: { role: string; name: string }[]; dialogs?: 'accept' | 'dismiss' };
  /**
   * Values for `valueRef` steps, e.g. `{ 'SECRET.password': 'hunter2' }`, and
   * for the `{{variables}}` in steps (`{ bundle: 'Family' }`, see vars.ts).
   *
   * Recordings deliberately never store credentials, so a recording containing
   * a password CANNOT replay without them. An unresolved ref fails the step
   * loudly rather than filling an empty string.
   */
  values?: Record<string, string>;
  /**
   * Start from a saved browser session rather than a cold one. Handed in, never
   * read from disk here. A session may only satisfy what was NOT recorded:
   * callers decide, replay cannot tell the difference.
   */
  storageState?: StorageState;
  /**
   * A step failed and the browser is visible: ask a person to do it by hand in
   * `page`, then carry on from wherever they left it ('done'), or stop.
   * Omitted means the run fails at that step.
   */
  onStuck?: (stuck: StuckStep, page: Page) => Promise<'done' | 'abort'>;
  headless?: boolean;
  /** Per-step timeout. */
  timeoutMs?: number;
  /**
   * Stop before this step (by `seq`): find its control and check it is visible
   * and enabled, then end the replay without doing it.
   *
   * This is how a flow that ends in a real purchase gets proven. Everything up
   * to the commit is replayed for real; the commit itself is only looked at.
   * A run that stops here is `ok` when every step before it passed and the
   * control was ready — and says so in `stoppedBefore`.
   */
  stopBefore?: number;
  /**
   * Ask a person to do a `human` step, and wait for them (up to 15 minutes).
   *
   * Aborted (`signal`) when the page shows the step is done before anyone
   * answers — the run then carries on without them, and whoever asked should
   * stop waiting. Omitted means a human step fails: nobody is there to ask.
   */
  onHuman?: (request: HumanRequest, signal: AbortSignal, page: Page) => Promise<HumanAnswer>;
  /** After a full pass, read the last page into `endChecks` — what "ended right" could mean. */
  endChecks?: boolean;
  /**
   * Lessons that apply to a step, looked up before it runs. A callback, so
   * replay doesn't know about the database. Omitted means lessons are not
   * consulted — right for proving a new recording, wrong for a real run.
   */
  lessonsFor?: (context: LessonContext) => Promise<Array<{ lessonId: string; kind: string; title: string; body: string }>>;
}

/** What a step looks like to a lesson's trigger. */
export interface LessonContext {
  url_pattern?: string;
  action?: string;
  role?: string;
  name?: string;
}

/** A step that failed, put to a person who can see the browser. */
export interface StuckStep {
  seq: number;
  action: string;
  target?: string;
  error: string;
  url: string;
}

/** What a person is asked to do at a `human` step. */
export interface HumanRequest {
  seq: number;
  /** What to do, in words to read to them. */
  instruction: string;
  /** The page the run is on. */
  url: string;
  until?: HumanUntil;
}

/** done: they did it (the page is still checked, if the step says how). */
export type HumanAnswer = { action: 'done' } | { action: 'abort'; reason?: string };

/** Lesson kinds that mean "this page resolves late" — settle before acting. */
const SETTLE_KINDS = new Set(['wait', 'timing']);

/** Bodies above this are truncated — a findings fingerprint needs the shape, not the payload. */
const MAX_BODY = 4000;

/**
 * Build a locator from an IR step, best addressing first.
 *
 * Order matters and mirrors fragility: a test id is stable by contract,
 * role+name is stable by meaning, raw CSS is the last resort because it breaks
 * on any markup change. `hints.nth` is applied last — it is positional, which
 * is exactly the brittleness this project exists to reduce, so it is only ever
 * a narrowing of something already selected.
 */
function locatorFor(root: Page | Frame, event: RawEvent): Locator | undefined {
  let locator: Locator | undefined;

  // APPLY THE SCOPE. The parser splits a chain into scope + target on purpose —
  // `page.getByRole('navigation').getByText('Login')` addresses "Login" INSIDE
  // the navigation landmark — and then this function used to ignore the scope
  // entirely, searching the whole page instead. Mostly that passed by luck with
  // an ambiguous match; for a relative target like `locator('xpath=..')` it
  // resolves from the document root and matches nothing at all.
  const scope = event.hints?.scope;
  let base: Page | Frame | Locator = root;
  if (Array.isArray(scope)) {
    for (const raw of scope) {
      if (typeof raw !== 'string') continue;
      const value = raw.slice(raw.indexOf('=') + 1);
      if (!value) continue;
      if (raw.startsWith('role=')) base = base.getByRole(value as Parameters<Page['getByRole']>[0]);
      else if (raw.startsWith('css=')) base = base.locator(value);
      else if (raw.startsWith('name=')) base = base.getByText(value);
    }
  }

  // A name written as a regex in the source stays a regex here. `event.name`
  // holds the SOURCE, which for something like `Version 2\.5` is not the
  // accessible name and would match nothing as a literal.
  const name: string | RegExp = event.hints?.nameRegex
    ? new RegExp(event.name!, String(event.hints.nameFlags ?? ''))
    : event.name!;

  if (event.role && event.name) {
    locator = base.getByRole(event.role as Parameters<Page['getByRole']>[0], {
      name,
      ...(event.exact ? { exact: true } : {}),
    });
  } else if (event.name) {
    // The lookup the source used. `getByPlaceholder('Email')` replayed as
    // getByText can never match: an input has no text of its own.
    const method = (LOOKUP_METHOD[String(event.hints?.by)] ?? 'getByText') as 'getByText';
    locator = base[method](name, event.exact ? { exact: true } : {});
  } else if (event.role) {
    locator = base.getByRole(event.role as Parameters<Page['getByRole']>[0]);
  } else if (event.css) {
    locator = base.locator(event.css);
  }

  // Test id is a FALLBACK, not the first choice: role+name is what the whole
  // system keys on (selector dedupe, sig(), binding), so replay should prove
  // that addressing works rather than quietly succeeding by another route.
  //
  // Built as an explicit attribute selector rather than getByTestId, which
  // only consults `data-testid` unless reconfigured globally — saucedemo uses
  // `data-test`, so every step resolved to nothing until this was recorded.
  if (!locator && event.testId) locator = base.locator(testIdSelector(event));
  if (!locator && event.css) locator = base.locator(event.css);
  if (!locator) return undefined;

  // FILTER BEFORE NTH — that is the order the source wrote them in, and the
  // two do not commute. `locator('label').filter({hasText:/^No$/}).nth(1)` is
  // "the second label saying No"; applying nth first would give "the second
  // label on the page, if it happens to say No".
  const hasText = event.hints?.hasText as string | undefined;
  if (hasText !== undefined) {
    locator = locator.filter({
      hasText: event.hints?.hasTextRegex
        ? new RegExp(hasText, String(event.hints.hasTextFlags ?? ''))
        : hasText,
    });
  }

  const nth = (event.hints?.nth as number | undefined) ?? undefined;
  if (nth !== undefined) locator = nth < 0 ? locator.last() : locator.nth(nth);
  return locator;
}

/**
 * A step's locator as Playwright code, for error messages. "matched no
 * elements" without saying WHICH locator sent people reading the source to find
 * out what had been stored.
 */
export function describeLocator(event: RawEvent): string {
  const q = (s: string) => `'${s.replace(/'/g, "\\'")}'`;
  const name = event.name !== undefined
    ? (event.hints?.nameRegex ? `/${event.name}/${String(event.hints.nameFlags ?? '')}` : q(event.name))
    : undefined;
  const exact = event.exact ? ', exact: true' : '';
  let out: string;
  if (event.role && name) out = `getByRole(${q(event.role)}, { name: ${name}${exact} })`;
  else if (name) out = `${LOOKUP_METHOD[String(event.hints?.by)] ?? 'getByText'}(${name}${exact ? ', { exact: true }' : ''})`;
  else if (event.role) out = `getByRole(${q(event.role)})`;
  else if (event.css) out = `locator(${q(event.css)})`;
  else if (event.testId) out = `locator(${q(testIdSelector(event))})`;
  else return '(no locator)';
  const scope = Array.isArray(event.hints?.scope) ? (event.hints.scope as string[]).map((s) => `${s} >> `).join('') : '';
  const hasText = typeof event.hints?.hasText === 'string' ? `.filter({ hasText: ${q(event.hints.hasText)} })` : '';
  const nth = typeof event.hints?.nth === 'number' ? (event.hints.nth < 0 ? '.last()' : `.nth(${event.hints.nth})`) : '';
  const frame = event.frameHint ? `frame *${event.frameHint} >> ` : '';
  return `${frame}${scope}${out}${hasText}${nth}`;
}

/**
 * A Playwright URL glob as a regex: `**` is anything, `*` anything but `/`.
 * A glob with no scheme matches anywhere in the URL, as a path would.
 */
export function urlGlob(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') { re += '.*'; i++; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '.';
    else re += c.replace(/[.+^${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp(`${/^[a-z]+:/i.test(glob) || glob.startsWith('*') ? '^' : ''}${re}$`);
}

/** Steps that only look, so a response wait still counts what came before them. */
const WAITS = new Set(['wait_url', 'wait_text', 'wait_response', 'assert', 'snapshot']);
/** The least a `wait_url` step waits for, unless it says otherwise. */
const WAIT_URL_MS = 30_000;
/** How long a `human` step waits for a person. */
const HUMAN_WAIT_MS = 15 * 60_000;

/**
 * The routes a step went through between where it started and where it
 * settled: neither end, no repeats. Pure; exported for tests.
 */
export function passedThrough(from: string, navigated: string[], landed: string): string[] {
  const out: string[] = [];
  for (const url of navigated) {
    const p = urlPattern(url);
    if (p !== urlPattern(from) && p !== landed && out.at(-1) !== p) out.push(p);
  }
  return out;
}

/**
 * The app's handlers (store/app-settings.ts), on a page: click a control
 * whenever it shows up, and answer the browser's dialogs. For the page's life.
 */
export async function applyHandlers(page: Page, h: { dismiss?: { role: string; name: string }[]; dialogs?: 'accept' | 'dismiss' } | undefined): Promise<void> {
  if (!h) return;
  if (h.dialogs) page.on('dialog', (d) => void (h.dialogs === 'accept' ? d.accept() : d.dismiss()).catch(() => {}));
  for (const d of h.dismiss ?? []) {
    const control = page.getByRole(d.role as Parameters<Page['getByRole']>[0], { name: d.name });
    await page.addLocatorHandler(control, async () => { await control.first().click(); });
  }
}

/** What a code step has in scope, as a Playwright test has them. */
export const CODE_SCOPE = ['page', 'context', 'request', 'expect'] as const;

/**
 * A code step: its source, run as the body of an async function with the
 * page, its context, the page's request client and Playwright's `expect` —
 * what a test's own code has in scope. Its errors are the step's.
 */
export async function runCode(page: Page, source: string): Promise<void> {
  if (!source.trim()) throw new Error('a code step with no code');
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;
  let fn: (...a: unknown[]) => Promise<unknown>;
  try { fn = new AsyncFunction(...CODE_SCOPE, source); } catch (e) {
    throw new Error(`the code step doesn't parse: ${(e as Error).message}`);
  }
  const { expect } = await import('playwright/test');
  await fn(page, page.context(), page.request, expect);
}

/** A substring of the address, a glob over it, or a regex. */
function urlMatches(check: Pick<ResponseCheck, 'url' | 'regexFlags'>, href: string): boolean {
  if (check.regexFlags !== undefined) return new RegExp(check.url, check.regexFlags).test(href);
  return check.url.includes('*') ? urlGlob(check.url).test(href) : href.includes(check.url);
}

/** `items.0.id` of a parsed JSON body. */
function fieldAt(body: unknown, path: string): unknown {
  let at: unknown = body;
  for (const key of path.split('.')) {
    if (at === null || typeof at !== 'object') return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

/** Every response the page got, by step, for `wait_response` and human steps to look through. */
class ResponseLog {
  private seen: Array<{ step: number; method: string; url: string; status: number; body?: Promise<unknown>; used?: boolean }> = [];
  constructor(private readonly keepBody: (url: string) => boolean) {}

  add(step: number, res: Response) {
    const url = res.url();
    if (this.seen.length >= 1000) this.seen.shift();
    // Read now, while it exists: after the page moves on the body may be gone.
    const body = this.keepBody(url) ? res.json().catch(() => undefined) : undefined;
    this.seen.push({ step, method: res.request().method(), url, status: res.status(), ...(body ? { body } : {}) });
  }

  /**
   * The first unused answer since `since` that matches, waiting up to
   * `timeoutMs` for one. A wait step uses it up, so two waits for the same
   * address need two answers; a human step only looks — it checks the same
   * answer twice (while waiting, and after they say done).
   */
  async wait(check: ResponseCheck, since: number, timeoutMs: number, consume = true): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const near = new Set<string>();
    for (;;) {
      for (const r of this.seen) {
        if (r.used || r.step < since || !urlMatches(check, r.url)) continue;
        const said = `${r.method} ${new URL(r.url).pathname} → ${r.status}`;
        if ((check.method && r.method !== check.method) || (check.status !== undefined && r.status !== check.status)) {
          near.add(said);
          continue;
        }
        if (check.field) {
          const value = fieldAt(await r.body, check.field);
          const fits = check.equals !== undefined ? value === check.equals
            : check.above !== undefined ? typeof value === 'number' && value > check.above
            : value !== undefined;
          if (!fits) {
            near.add(`${said} with ${check.field} = ${JSON.stringify(value) ?? 'missing'}`);
            continue;
          }
        }
        if (consume) r.used = true;
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error(`no response matched ${describeResponse(check)}${near.size ? ` — saw ${[...near].slice(-3).join('; ')}` : ''}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/** Wait until the page — or the server — shows a human step is done. */
async function pageShows(page: Page, until: HumanUntil, timeoutMs: number, responses: ResponseLog, since: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  if (until.response) await responses.wait(until.response, since, timeoutMs, false);
  if (until.url) {
    const glob = until.url.includes('*') ? urlGlob(until.url) : undefined;
    await page.waitForURL((u) => (glob ? glob.test(u.href) : u.href.includes(until.url!)), { timeout: timeoutMs });
  }
  if (until.text) {
    await page.getByText(until.text).first().waitFor({ state: 'visible', timeout: Math.max(1, deadline - Date.now()) });
  }
}

const describeUntil = (u: HumanUntil) =>
  [u.url && `an address with "${u.url}"`, u.text && `the text "${u.text}"`, u.response && `a response ${describeResponse(u.response)}`].filter(Boolean).join(' and ');

/** Whitespace-normalised, as Playwright's text assertions compare. */
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * Check an `assert` step, waiting up to the timeout for it to come true — the
 * same patience Playwright's own `expect` has. Kinds: see script.ts AssertKind.
 */
async function checkAssert(page: Page, event: RawEvent, values: Record<string, string>, timeoutMs: number): Promise<void> {
  const kind = String(event.hints?.assert ?? 'visible');
  const expected = valueFor(event, values);
  const valued = ['text', 'contains', 'value', 'title'].includes(kind);
  if (valued && expected === undefined) {
    throw new Error(`assert ${kind} has no expected value${event.valueRef ? ` — set ${event.valueRef}` : ''}`);
  }
  const regex = event.hints?.valueRegex ? new RegExp(expected!, String(event.hints.valueFlags ?? '')) : undefined;
  const matches = (actual: string) =>
    regex ? regex.test(actual)
      : kind === 'contains' ? squash(actual).includes(squash(expected!))
        : kind === 'value' ? actual === expected
          : squash(actual) === squash(expected!);
  const shown = regex ? `/${expected}/` : `"${expected}"`;

  /** Poll `read` until `ok`, like expect's retrying; report the last value seen. */
  const until = async (
    read: () => Promise<string | boolean | null>,
    ok: (v: string | boolean | null) => boolean,
    what: string,
    /** What to show as "saw" — e.g. the visible text, not textContent's scripts. */
    shownAs?: () => Promise<string | null>,
  ) => {
    const deadline = Date.now() + timeoutMs;
    let last: string | boolean | null = null;
    for (;;) {
      last = await read().catch(() => null);
      if (ok(last)) return;
      if (Date.now() >= deadline) {
        const visible = shownAs ? await shownAs().catch(() => null) : null;
        const raw = visible ?? (typeof last === 'string' ? last : null);
        const saw = raw !== null ? `"${excerpt(raw, expected)}"` : last === null ? 'nothing it could read' : String(last);
        throw new AssertionFailed(`${what} — saw ${saw}`, saw);
      }
      await page.waitForTimeout(100);
    }
  };

  if (kind === 'title') {
    return until(() => page.title(), (v) => typeof v === 'string' && matches(v), `expected the page title to be ${shown}`);
  }

  const root: Page | Frame = event.frameHint
    ? (page.frames().find((f) => f.url().includes(event.frameHint!) || f.name().endsWith(event.frameHint!)) ?? page)
    : page;
  const locator = locatorFor(root, event);
  if (!locator) throw new Error('assert step has no usable locator (no role, name, css or testId)');
  const target = locator.first();
  const desc = describeLocator(event);

  switch (kind) {
    case 'visible':
    case 'hidden':
      await target.waitFor({ state: kind, timeout: timeoutMs }).catch(async () => {
        const count = await locator.count().catch(() => 0);
        const saw = kind === 'visible'
          ? (count === 0 ? 'it matched no elements' : `it matched ${count} element(s), none visible`)
          : `it is still visible${count > 1 ? ` (${count} match)` : ''}`;
        throw new AssertionFailed(`expected ${desc} to be ${kind} — ${saw}`, saw);
      });
      return;
    case 'text':
    case 'contains':
      return until(() => target.textContent({ timeout: 1000 }), (v) => typeof v === 'string' && matches(v),
        `expected ${desc} to ${kind === 'text' ? 'have text' : 'contain text'} ${shown}`,
        // textContent includes <script> and hidden text (a JSON-LD blob on <body>);
        // show what a person would see.
        () => target.innerText({ timeout: 1000 }));
    case 'value':
      return until(() => target.inputValue({ timeout: 1000 }), (v) => typeof v === 'string' && matches(v),
        `expected ${desc} to have value ${event.valueRef ? `of ${event.valueRef}` : shown}`);
    case 'checked':
    case 'unchecked':
      return until(() => target.isChecked({ timeout: 1000 }), (v) => v === (kind === 'checked'), `expected ${desc} to be ${kind}`);
    // PAGE-READY CHECKS. The control is there but not usable yet — a sign-in
    // button that stays disabled until the app has loaded. Polled like the rest,
    // so the step waits exactly as long as the page needs, not a fixed sleep.
    case 'enabled':
    case 'disabled':
      return until(() => target.isEnabled({ timeout: 1000 }), (v) => v === (kind === 'enabled'), `expected ${desc} to be ${kind}`,
        async () => ((await target.isEnabled({ timeout: 1000 })) ? 'enabled' : 'disabled'));
    case 'editable':
      return until(() => target.isEditable({ timeout: 1000 }), (v) => v === true, `expected ${desc} to be editable`, async () => 'not editable');
    case 'focused':
      return until(
        () => target.evaluate((el: { ownerDocument: { activeElement: unknown } }) => el.ownerDocument.activeElement === el, undefined, { timeout: 1000 }),
        (v) => v === true, `expected ${desc} to be focused`, async () => 'not focused',
      );
    default:
      throw new Error(`replay does not implement assert '${kind}'`);
  }
}

/**
 * Wait until the URL has stopped changing.
 *
 * Deliberately polling rather than `waitForLoadState`: these are client-side
 * route changes, so there is no document load to wait on — the URL simply
 * changes a few hundred milliseconds after the action that caused it. Requiring
 * a quiet period rather than a single reading is what distinguishes "settled"
 * from "has not started yet".
 */
async function waitForUrlSettled(
  page: Page,
  opts: { mayNavigate?: boolean } = {},
  quietMs = 400,
  budgetMs = 5000,
): Promise<void> {
  const deadline = Date.now() + budgetMs;
  let last = page.url();
  let unchangedSince = Date.now();

  // A NAVIGATION HAS TO BE GIVEN TIME TO START.
  //
  // "Unchanged for 400ms" is trivially true in the instant after a click, so
  // without this the function returned before the redirect began and the sig
  // was taken on the page being LEFT. That is not theoretical: it put
  // `/auth/otp` in as the end state of the login segment, and because segments
  // dedupe by slug that wrong boundary overwrote a correct one and broke a
  // composition that had been working.
  //
  // Only for actions that can navigate — adding a second to every fill would
  // cost a minute on a sixty-step recording for nothing.
  const graceUntil = opts.mayNavigate ? Date.now() + 1200 : 0;

  while (Date.now() < deadline) {
    await page.waitForTimeout(50);
    const now = page.url();
    if (now !== last) {
      last = now;
      unchangedSince = Date.now();
    } else if (Date.now() - unchangedSince >= quietMs && Date.now() >= graceUntil) {
      return;
    }
  }
}

/** Actions that can trigger a navigation, and therefore need the grace above. */
const NAVIGATING_ACTIONS = new Set(['click', 'press', 'goto', 'select', 'code']);

/** Resolve a step's value, whether literal or a reference. */
function valueFor(event: RawEvent, values: Record<string, string>): string | undefined {
  const literal = literalValue(event);
  if (literal !== undefined) return literal;
  if (event.valueRef === undefined) return undefined;
  return values[event.valueRef];
}

/** Where one step sits, for the parts of running it that depend on its neighbours. */
export interface StepContext {
  /** Stop before this step: look at its control, don't use it (see ReplayOptions.stopBefore). */
  holding?: boolean;
  /** The pages the steps either side expect — landing on one is a step out of phase, not a surprise. */
  neighbours?: (string | undefined)[];
}

/**
 * Runs steps, one at a time, on one page — what replay walks a recording with,
 * and what an agent's session drives step by step. ONE executor: a step an
 * agent tries in a session behaves exactly as it will when the saved flow is
 * replayed.
 *
 * Owns what the steps share: the console, error, request and response logs
 * (each tagged with the step it happened during), the page fingerprints seen,
 * and which route the last step left the page on.
 */
export class Stepper {
  readonly page: Page;
  readonly signals: CapturedSignal[] = [];
  readonly sigSequence: string[] = [];
  readonly responses: ResponseLog;
  /** The step running now, so a signal says which one it happened during. */
  currentStep = -1;
  /** The last step that did something, so a wait only counts what came after it. */
  lastActionSeq = -1;
  /** Every step that did something, in order: a wait set up before several of them counts from the first. */
  actionSeqs: number[] = [];
  /** Main-frame addresses the current step navigated to, in order. */
  private navigated: string[] = [];
  /** Route of the page we are on, so a lesson can be scoped to one page. */
  lastPattern: string | undefined;

  /**
   * `events` are the steps it will run, when known, so the responses a wait
   * will check keep their bodies. `keepBody` decides instead, when they aren't.
   */
  constructor(page: Page, private readonly opts: ReplayOptions = {}, events: RawEvent[] = [], keepBody?: (url: string) => boolean) {
    this.page = page;
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) this.navigated.push(frame.url());
    });
    // `currentStep` is what turns a pile of console noise into evidence: it is
    // the correlation between a signal and the intent that was executing when it
    // fired. A 500 is interesting; a 500 *during checkout* is a finding.

    // EVERY RESPONSE IS LOGGED, not just the ones a wait is waiting on now. The
    // click that triggers `POST /api/visits` usually gets its answer before the
    // wait step after it even starts; a wait that only listened from then on
    // would miss it every time.
    const checks = [
      ...events.filter((e) => e.action === 'wait_response').map((e) => responseCheckOf(e.value, e.hints)),
      ...events.filter((e) => e.action === 'human').map((e) => humanUntil(e)?.response),
    ].filter((c): c is ResponseCheck => Boolean(c?.field));
    this.responses = new ResponseLog((url) => keepBody?.(url) ?? checks.some((c) => urlMatches(c, url)));

    page.on('console', (msg) => {
      if (msg.type() !== 'error' && msg.type() !== 'warning') return;
      this.signals.push({ kind: 'console', level: msg.type() === 'error' ? 'error' : 'warning', duringStep: this.currentStep, text: msg.text().slice(0, 500) });
    });

    page.on('pageerror', (err) => {
      this.signals.push({ kind: 'pageerror', duringStep: this.currentStep, text: String(err).slice(0, 500) });
    });

    page.on('requestfailed', (req) => {
      this.signals.push({
        kind: 'requestfailed',
        duringStep: this.currentStep,
        text: req.failure()?.errorText ?? 'request failed',
        url: req.url(),
      });
    });

    page.on('response', async (res) => {
      this.responses.add(this.currentStep, res);
      const status = res.status();
      const contentType = res.headers()['content-type'] ?? '';
      const interesting = status >= 400 || contentType.includes('application/json');
      if (!interesting) return;

      let body: string | undefined;
      if (status >= 400) {
        // Bodies can fail to read on redirects and aborted requests; a missing
        // body should never take down the replay.
        body = await res.text().then((t) => t.slice(0, MAX_BODY)).catch(() => undefined);
      }

      this.signals.push({
        kind: 'http',
        duringStep: this.currentStep,
        text: `${res.request().method()} ${status}`,
        url: res.url(),
        status,
        ...(body ? { body } : {}),
      });
    });

  }

  /** Run one step: lessons first, then the step. */
  async run(template: RawEvent, ctx: StepContext = {}): Promise<StepOutcome> {
    const { page, responses, sigSequence } = this;
    const { values = {}, lessonsFor, onHuman } = this.opts;
    // `{{bundle}}` → the value this run uses: from here on, the step is what it does.
    let event: RawEvent;
    try { event = bindStep(template, values); } catch (e) {
      return { seq: template.seq, action: template.action, ok: false, durationMs: 0, error: (e as Error).message };
    }
    // A step may say it needs longer than the rest (`hints.timeoutMs`): the
    // login that takes 15 s to become usable, without slowing every other step.
    const own = event.hints?.timeoutMs;
    const base = this.opts.timeoutMs ?? 10_000;
    // A URL wait ends the moment the address matches, so a longer cap costs
    // nothing when it works — and a dev server's redirect often takes over 10 s.
    const timeoutMs = typeof own === 'number' && own > 0 ? own : event.action === 'wait_url' ? Math.max(base, WAIT_URL_MS) : base;
    this.currentStep = event.seq;
    if (!WAITS.has(event.action)) {
      this.lastActionSeq = event.seq;
      if (this.actionSeqs.at(-1) !== event.seq) this.actionSeqs.push(event.seq); // a step done by hand after failing is the same action
    }
    const here = page.url();
    this.navigated = [];
    const outcome: StepOutcome = {
      seq: event.seq, action: event.action, ok: false, durationMs: 0,
      ...(/^https?:\/\//.test(here) ? { at: here } : {}),
    };
    // THE COMMIT STEP OF A stopBefore REPLAY. A control is looked at below,
    // just before it would be dispatched; a step with no control (a goto to the
    // payment site, a wait) is simply not done.
    const holding = Boolean(ctx.holding);
    if (holding && ['goto', 'wait_url', 'wait_text', 'assert', 'snapshot', 'human'].includes(event.action)) {
      return { ...outcome, ok: true, held: true };
    }

    // WHAT HAVE WE LEARNED ABOUT THIS STEP? Consulted BEFORE acting, because a
    // lesson's whole purpose is "do Y first".
    let applied: Array<{ lessonId: string; kind: string; title: string; body: string }> = [];
    if (lessonsFor) {
      // For a goto the relevant page is the one being navigated TO — there is
      // no previous page on the first step, and a lesson about a landing page
      // would never fire if we only ever looked backwards.
      const contextPattern =
        event.action === 'goto' && (event.value ?? event.url)
          ? urlPattern(event.value ?? event.url)
          : this.lastPattern;

      applied = await lessonsFor({
        ...(contextPattern ? { url_pattern: contextPattern } : {}),
        action: event.action,
        ...(event.role ? { role: event.role } : {}),
        ...(event.name ? { name: event.name } : {}),
      }).catch(() => []);

      if (applied.length) {
        outcome.lessonsApplied = applied.map((l) => ({ lessonId: l.lessonId, kind: l.kind, title: l.title }));
      }
      // A `wait` or `timing` lesson exists because something on this page
      // resolves late. Settling before the action is the cheapest possible
      // form of "do Y first".
      //
      // `timing` is included because that is what a distiller naturally calls
      // it: the OTP lesson ("the code is validated asynchronously after the
      // last digit, clicking Sign in immediately submits stale state") was
      // written as `timing`, matched the step perfectly, and then did nothing
      // — the lesson was right and the handler was too narrow to act on it.
      if (applied.some((l) => SETTLE_KINDS.has(l.kind))) {
        await waitForAriaStable(page, 2000).catch(() => {});
      }
    }

    try {
      if (event.action === 'goto') {
        const url = valueFor(event, values) ?? event.url;
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
        outcome.ok = true;
      } else if (event.action === 'wait_url' || event.action === 'wait_text') {
        const expected = valueFor(event, values) ?? '';
        if (!expected) throw new Error(`${event.action} has no value to wait for`);

        if (event.action === 'wait_url') {
          // Substring, not equality: recordings carry concrete URLs while the
          // thing worth waiting for is the route. A script's own
          // `waitForURL('**/dashboard')` or `toHaveURL(/done/)` keeps its
          // glob or regex meaning.
          const pattern = event.hints?.urlRegex
            ? new RegExp(expected, String(event.hints.urlFlags ?? ''))
            : expected.includes('*') ? urlGlob(expected) : undefined;
          await page
            .waitForURL((u) => (pattern ? pattern.test(u.href) : u.href.includes(expected)), { timeout: timeoutMs })
            .catch(() => {
              throw new Error(`the URL never matched ${pattern ? String(pattern) : `"${expected}"`} (it is ${page.url()})`);
            });
        } else {
          await page.getByText(expected).first().waitFor({ state: 'visible', timeout: timeoutMs });
        }
        outcome.ok = true;
      } else if (event.action === 'wait_response') {
        // A check, not an action: it looks at answers already logged since
        // the last step that did something, then waits for more.
        const check = responseCheckOf(event.value, event.hints);
        if (!check) throw new Error('wait_response has no address to wait for');
        // Set up before several actions (`fromActionsBack`), it counts answers to the first of them.
        const back = typeof event.hints?.fromActionsBack === 'number' ? event.hints.fromActionsBack : 1;
        const since = back > 1 ? this.actionSeqs.at(-back) ?? this.actionSeqs[0] ?? -1 : this.lastActionSeq;
        await responses.wait(check, since, timeoutMs);
        outcome.ok = true;
      } else if (event.action === 'human') {
        // A PERSON'S STEP. Nothing here may try it: it exists because the run can't.
        const instruction = event.value ?? 'a step only a person can do';
        if (!onHuman) throw new Error(`needs a person: ${instruction} — nobody is here to ask`);
        const until = humanUntil(event);
        const waitMs = HUMAN_WAIT_MS;
        const stop = new AbortController();
        const shown = until ? pageShows(page, until, waitMs, responses, event.seq).then(() => 'page' as const) : new Promise<never>(() => {});
        shown.catch(() => {});
        const asked = onHuman({ seq: event.seq, instruction, url: page.url(), ...(until ? { until } : {}) }, stop.signal, page);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), waitMs); });
        const first = await Promise.race([asked, shown, timedOut]).finally(() => clearTimeout(timer));
        if (first === 'timeout') {
          stop.abort();
          throw new Error(`waited ${Math.round(waitMs / 60_000)} min for a person to: ${instruction}`);
        }
        if (first === 'page') {
          stop.abort();
          outcome.viaHuman = 'page';
        } else if (first.action === 'abort') {
          throw new Error(`stopped at a person's step: ${first.reason ?? 'they declined'}`);
        } else {
          // They say it's done; when the step says how to tell, check.
          if (until) {
            await pageShows(page, until, timeoutMs, responses, event.seq).catch(() => {
              throw new Error(`a person said "${instruction}" was done, but the page never showed it (${describeUntil(until)})`);
            });
          }
          outcome.viaHuman = 'answered';
        }
        outcome.ok = true;
      } else if (event.action === 'assert') {
        await checkAssert(page, event, values, timeoutMs);
        outcome.ok = true;
      } else if (event.action === 'snapshot') {
        // A script's screenshot checkpoint: no picture is compared, but the
        // page is let settle there, as the script's own author wanted.
        await waitForUrlSettled(page, { mayNavigate: true });
        await waitForAriaStable(page, 1500);
        outcome.ok = true;
      } else if (event.action === 'code') {
        await runCode(page, event.value ?? '');
        outcome.ok = true;
      } else {
        // frame_hint is matched by SUFFIX, never exactly — iframe ids are
        // routinely generated per session, and an exact match would fail on
        // every run but the one that recorded it.
        const root: Page | Frame = event.frameHint
          ? (page.frames().find((f) => f.url().includes(event.frameHint!) || f.name().endsWith(event.frameHint!)) ?? page)
          : page;

        let locator = locatorFor(root, event);
        if (!locator) throw new Error('step has no usable locator (no role, name, css or testId)');

        // WAIT BEFORE COUNTING. `count()` is an instant poll — it does not
        // auto-wait the way click()/fill() do. Against a server-rendered page
        // that is invisible; against a client-rendered app the element simply
        // has not been created yet, so every step failed in milliseconds with
        // "locator matched no elements" and the 10s step timeout below never
        // came into play.
        //
        // Waiting for `attached` rather than `visible` on purpose: a step may
        // legitimately target something present but not visible (the sr-only
        // radio inputs in these intake forms are exactly that).
        await locator
          .first()
          .waitFor({ state: 'attached', timeout: timeoutMs })
          .catch(() => {
            // Genuinely absent. Fall through — count() reports 0 and the
            // existing "matched no elements" error is still the right one.
          });

        // Count second: a locator matching several elements is a latent flake,
        // and knowing that is worth more than the step passing by luck.
        outcome.matched = await locator.count();

        // ROLE CAN MATCH NOTHING BY DESIGN, NOT JUST BY DRIFT.
        //
        // getByRole() excludes elements with no real ARIA semantics — a plain
        // div/span used as a click target (no button, no link, no aria-*) is
        // "generic" and Playwright's role engine will never surface it, no
        // matter how accurately the name was captured live. That is not page
        // drift to report and give up on; a test id or raw css captured on the
        // same step addresses the same element a different way, and this is
        // exactly the "last resort" locatorFor's own docstring describes but
        // never actually reached for. Only tried when the primary attempt used
        // role — a locator already built from testId or css failing means the
        // element is actually gone, and retrying it here would be pointless.
        if (outcome.matched === 0 && event.role) {
          const attr = event.testIdAttr ?? 'data-testid';

          // Tried in order of how much each is worth trusting, and the visible
          // TEXT is the one that survives a redesign: a css path captured
          // before class-name escaping shipped can be syntactically invalid
          // (Tailwind's `hover:` and `[16px]`), and re-escaping it after the
          // fact cannot be done safely — splitting `py-3.5` on the dot that
          // separates classes produces two classes that were never there. Text
          // needs no such repair, and for a div-as-button the accessible name
          // IS what the user clicked on.
          const candidates: Array<{ how: string; locator: Locator }> = [
            ...(event.testId ? [{ how: attr, locator: root.locator(testIdSelector(event)) }] : []),
            ...(event.css ? [{ how: 'css', locator: root.locator(event.css) }] : []),
            ...(event.name ? [{ how: 'text', locator: root.getByText(event.name, { exact: true }) }] : []),
          ];

          for (const candidate of candidates) {
            await candidate.locator
              .first()
              .waitFor({ state: 'attached', timeout: timeoutMs })
              // An invalid selector throws here rather than reporting nothing,
              // and that must not abort the replay — the next candidate is
              // exactly what it should fall through to.
              .catch(() => {});
            const count = await candidate.locator.count().catch(() => 0);
            if (count > 0) {
              outcome.roleHadNoMatch = { fellBackTo: candidate.how };
              locator = candidate.locator;
              outcome.matched = count;
              break;
            }
          }
        }

        // AMBIGUITY IS NOT SUCCESS.
        //
        // "Add to cart" is the accessible name of six different buttons on
        // saucedemo. Falling back to .first() makes the step pass by luck and
        // records a locator that will pick a different product the moment the
        // list reorders. When a more specific addressing was captured, use it
        // to disambiguate — and say that role+name alone was not enough.
        if (outcome.matched > 1 && (event.testId || event.css)) {
          const attr = event.testIdAttr ?? 'data-testid';
          const specific = root.locator(event.testId ? testIdSelector(event) : event.css!);
          // Guarded for the same reason the fallback chain above is: an
          // unescaped Tailwind class path throws instead of matching nothing,
          // and failing to disambiguate is not a reason to fail the step —
          // it just means the ambiguity stands and gets reported.
          const specificCount = await specific.count().catch(() => 0);
          if (specificCount === 1) {
            outcome.ambiguousByName = { matched: outcome.matched, disambiguatedBy: event.testId ? attr : 'css' };
            locator = specific;
            outcome.matched = 1;
          }
        }

        if (outcome.matched === 0) throw new Error(`locator ${describeLocator(event)} matched no elements`);
        const target = outcome.matched > 1 ? locator.first() : locator;

        // LOOK, DON'T TOUCH. The control exists — is it one a person could
        // press right now? Then stop: nothing below this line runs for it.
        if (holding) {
          if (!forced(event)) {
            await target.waitFor({ state: 'visible', timeout: timeoutMs }).catch(() => {
              throw new Error(`the step it stops before, ${describeLocator(event)}, is there but not visible`);
            });
          }
          if (!(await target.isEnabled({ timeout: timeoutMs }).catch(() => false))) {
            throw new Error(`the step it stops before, ${describeLocator(event)}, is there but not enabled`);
          }
          outcome.ok = true;
          outcome.held = true;
          return outcome;
        }

        switch (event.action) {
          case 'click':
            await target.click({ timeout: timeoutMs, ...(forced(event) ? { force: true } : {}) });
            break;
          case 'fill': {
            const value = valueFor(event, values);
            if (value === undefined) {
              throw new Error(
                `no value for ${event.valueRef ?? 'field'} — pass it via --value ${event.valueRef}=…`,
              );
            }
            await target.fill(value, { timeout: timeoutMs });

            // ROUND-TRIP ASSERTION, generated rather than written by hand: the
            // IR knows what went into which field, so it can check the value
            // survived. Fields that silently reformat or reject input are a
            // real defect class and this is free to detect.
            const actual = await target.inputValue({ timeout: 2000 }).catch(() => undefined);
            if (actual !== undefined && actual !== value) {
              outcome.roundTripMismatch = { expected: value, actual };
            }
            break;
          }
          case 'press':
            await target.press(valueFor(event, values) ?? 'Enter', { timeout: timeoutMs });
            break;
          case 'check':
            await target.check({ timeout: timeoutMs, ...(forced(event) ? { force: true } : {}) });
            break;
          case 'uncheck':
            await target.uncheck({ timeout: timeoutMs, ...(forced(event) ? { force: true } : {}) });
            break;
          case 'select': {
            const value = valueFor(event, values);
            if (value === undefined) throw new Error('select step has no value');
            await target.selectOption(value, { timeout: timeoutMs });
            break;
          }
          case 'upload': {
            const value = valueFor(event, values);
            if (value === undefined) throw new Error('upload step has no file path');
            // A multi-file input is stored newline-joined, because the IR's
            // value is a single string and a newline cannot occur in the
            // hash-prefixed names the recorder writes.
            const files = value.includes('\n') ? value.split('\n') : value;
            await target.setInputFiles(files, { timeout: timeoutMs });
            break;
          }
          case 'scroll_container': {
            // TWO PHRASINGS, because scroll gates come in two shapes and the
            // IR should be able to say which one it means.
            //
            //   value 'bottom'/'top' — the TARGET IS THE PANE. Set its own
            //     scrollTop. This is the "scroll the summary to the end"
            //     gate, where the thing to scroll has no landmark inside it
            //     worth addressing and is reached by CSS.
            //   no value            — the TARGET IS CONTENT INSIDE the pane.
            //     Ask Playwright to bring it into view and let it work out
            //     which ancestor actually scrolls. Preferred where a real
            //     element marks the end of the content, because it survives
            //     the pane's class names changing.
            const where = valueFor(event, values);
            if (where === 'bottom' || where === 'top') {
              // Typed structurally rather than as `Element`: this project's
              // tsconfig has no DOM lib, and the two properties used are the
              // whole contract.
              await target.evaluate(
                (el: { scrollTop: number; scrollHeight: number }, edge: string) => {
                  el.scrollTop = edge === 'bottom' ? el.scrollHeight : 0;
                },
                where,
              );
            } else {
              await target.scrollIntoViewIfNeeded({ timeout: timeoutMs });
            }

            // The gate is driven by a scroll LISTENER, and listeners are
            // routinely throttled to an animation frame or debounced. Setting
            // scrollTop and clicking in the same tick lands the click while the
            // control is still disabled — which fails as "element is not
            // enabled", pointing at the button rather than at the scroll that
            // never registered. Two frames is enough for rAF-based handlers
            // and costs nothing on flows that don't need it.
            await page.waitForTimeout(120);
            break;
          }
          default:
            throw new Error(`replay does not implement action '${event.action}'`);
        }
        outcome.ok = true;
      }

      // Settle before fingerprinting: a sig taken mid-transition describes a
      // state that never existed.
      //
      // THE URL HAS TO SETTLE FIRST, and the aria budget alone does not
      // guarantee it. A click that signs in returns quickly, then the client
      // router pushes a new route a beat later — so the fingerprint was taken
      // on the page being LEFT. That is not a cosmetic error: the sig after a
      // segment's last step becomes its `end_state`, so the redirect got
      // attributed to the NEXT segment and every state boundary shifted by one
      // transition. The planner then rejects the semantically right segment
      // ("starts at /overview, execution is at /auth/otp") and binds its
      // neighbour instead.
      await waitForUrlSettled(page, { mayNavigate: NAVIGATING_ACTIONS.has(event.action) });
      // The settled tree is read once, for the fingerprint and the outline both.
      const tree = await waitForAriaStable(page, 1500);
      const sig = await computeSig(page, tree || undefined);
      outcome.sig = sig.sig;
      // A page the step only passed through — an upsell that redirects on by
      // itself — is part of the path. Without it, drift can't see it appear.
      const passed = passedThrough(here, this.navigated, sig.urlPattern);
      if (passed.length) outcome.passedThrough = passed;
      if (tree) outcome.outline = parseOutline(tree).slice(0, OUTLINE_MAX);
      this.lastPattern = sig.urlPattern;

      // Never first: `sigSequence[0]` is where the flow starts.
      if (sigSequence.length) for (const p of passed) if (sigSequence.at(-1) !== `${p}#passed`) sigSequence.push(`${p}#passed`);
      if (sigSequence.at(-1) !== sig.sig) sigSequence.push(sig.sig);

      // AM I WHERE I EXPECTED TO BE?
      //
      // Both sides of this comparison already existed and were being discarded:
      // the step recorded the sig it produced, and we compute the sig after
      // every step regardless. Not comparing them meant execution could walk
      // into a page the plan had never seen and notice nothing until a locator
      // happened to miss.
      // A REDIRECT THAT LANDS A BEAT EARLY OR LATE IS NOT AN UNEXPECTED PAGE.
      // Signing in submits, then the app routes to /auth/otp once its API
      // answers — sometimes before this fingerprint, sometimes after. Seeing
      // the page the previous step expected (not there yet) or the one the
      // next step expects (there already) is the same path, a step out of
      // phase. Never for the first step: that one detects a stale session.
      const inPhase = (ctx.neighbours ?? []).includes(sig.sig);
      if (event.expectedSig && event.expectedSig !== sig.sig && !inPhase) {
        outcome.unexpectedPage = { expected: event.expectedSig, observed: sig.sig };
      }
    } catch (err) {
      let message = (err instanceof Error ? err.message : String(err)).split('\n')[0]!;
      // Playwright's first line ("locator.click: Timeout 5000ms exceeded.") leaves
      // the locator to later lines; say which one, so the step can be found.
      const desc = describeLocator(event);
      if (desc !== '(no locator)' && !message.includes(desc)) message = `${desc}: ${message}`;
      outcome.error = message.slice(0, 500);
      if (err instanceof AssertionFailed && err.saw) outcome.saw = err.saw;
    }
    return outcome;
  }
}

export async function replay(
  recording: RawRecording,
  opts: ReplayOptions = {},
): Promise<ReplayResult> {
  const { headless = true, storageState, onStuck, stopBefore } = opts;
  let stoppedBefore: number | undefined;
  const origin = (() => { try { return new URL(recording.startUrl).origin; } catch { return undefined; } })();
  const lease = await openLease({ headless, ...(storageState ? { storageState } : {}), ...(origin && origin !== 'null' ? { baseURL: origin } : {}) });
  const page = lease.page;
  await applyHandlers(page, opts.handlers);
  const steps: StepOutcome[] = [];
  const startedAt = Date.now();
  const stepper = new Stepper(page, opts, recording.events);
  const { sigSequence, signals } = stepper;
  const events = recording.events;

  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    const stepStart = Date.now();
    const neighbours = i > 0 ? [events[i - 1]?.expectedSig, events[i + 1]?.expectedSig] : [];
    const outcome = await stepper.run(event, { holding: stopBefore === event.seq, neighbours });

    // A person who can see the browser does the failed step by hand; the run
    // carries on from the page they leave it on.
    if (!outcome.ok && onStuck && event.action !== 'human') {
      const target = event.name ?? event.testId ?? event.css;
      const said = await onStuck({ seq: event.seq, action: event.action, ...(target ? { target } : {}), error: outcome.error ?? 'step failed', url: page.url() }, page);
      if (said === 'done') {
        await waitForUrlSettled(page, { mayNavigate: true });
        await waitForAriaStable(page, 1500);
        const landed = await computeSig(page);
        outcome.ok = true;
        outcome.viaHandoff = true;
        delete outcome.error;
        if (sigSequence.at(-1) !== landed.sig) sigSequence.push(landed.sig);
        outcome.sig = landed.sig;
        stepper.lastPattern = landed.urlPattern;
      } else {
        outcome.error = `${outcome.error} — and declined at the handoff`;
      }
    }

    outcome.durationMs = Date.now() - stepStart;
    steps.push(outcome);
    // Stop at the first failure: every later step assumes state this one was
    // supposed to produce, so continuing yields cascading noise.
    if (!outcome.ok) break;
    if (outcome.held) {
      stoppedBefore = event.seq;
      break;
    }
  }

  const failed = steps.some((s) => !s.ok);
  const endChecks = opts.endChecks && !failed && stoppedBefore === undefined && steps.length === events.length
    ? await endChecksOf(page).catch(() => [])
    : undefined;
  await lease.close();

  // Every step should have run — or, when it stopped as asked, every step up to
  // and including the one it stopped at.
  const expected = stoppedBefore === undefined ? events.length : events.findIndex((e) => e.seq === stoppedBefore) + 1;
  return {
    hash: recording.hash,
    ok: !failed && steps.length === expected,
    steps,
    sigSequence,
    signals,
    durationMs: Date.now() - startedAt,
    ...(stoppedBefore !== undefined ? { stoppedBefore } : {}),
    ...(endChecks?.length ? { endChecks } : {}),
  };
}

/**
 * What the last page says about how the flow ended: its headings, the state of
 * every named checkbox, radio and switch ("Extended care" ticked), and any
 * status or alert message. Read from the accessibility tree, so it is what a
 * person would read, not markup. Offered, never assumed: which of these mean
 * "it ended right" is a person's call.
 */
async function endChecksOf(page: Page): Promise<EndCheck[]> {
  const controls = parseOutline(await page.locator('body').ariaSnapshot({ timeout: 2000 }));
  const headings: EndCheck[] = [];
  const states: EndCheck[] = [];
  const messages: EndCheck[] = [];
  for (const c of controls) {
    if (c.role === 'heading' && c.name) headings.push({ action: 'assert', role: c.role, name: c.name, hints: { assert: 'visible' } });
    else if (['checkbox', 'radio', 'switch'].includes(c.role) && c.name) {
      states.push({ action: 'assert', role: c.role, name: c.name, hints: { assert: c.state?.includes('checked') ? 'checked' : 'unchecked' } });
    } else if ((c.role === 'status' || c.role === 'alert') && (c.text ?? c.name)) {
      messages.push({ action: 'wait_text', value: (c.text ?? c.name)!.trim() });
    }
  }
  return [...headings.slice(0, 3), ...states.slice(0, 6), ...messages.slice(0, 2)];
}

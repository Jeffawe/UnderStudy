/**
 * Agent sessions: an agent explores an app THROUGH Understudy, one step at a
 * time, and keeps the steps that worked as a flow.
 *
 * Before this, an agent explored with throwaway Playwright scripts (page
 * dumps, "which question appears after this answer?"), then rewrote the path
 * that worked in the format `understudy_save` reads, then had it replayed.
 * Most of its tokens went on the first part, and everything it learned there
 * was lost. Here exploring IS recording:
 *
 *   start   open a browser — at an address, or partway along a saved flow
 *           (`upTo`), which is also how a stale flow is repaired: replay it to
 *           the step that fails and explore from there
 *   step    one click, fill, pick… run by the same Stepper replay uses, so a
 *           step that works here works when the flow replays. Returns only
 *           what changed: controls that appeared or went, the address, errors,
 *           API calls
 *   look    the page's controls — role, name, state, options; no field values
 *   save    the steps the agent keeps, PROVEN BY A REPLAY IN A FRESH BROWSER
 *           (up to a commit, as any save). One pass in a warm, slow session
 *           proves little: the agent paused to think between steps, which
 *           hides every wait the flow really needs.
 *
 * No model here either: the agent decides what to do; this does it and keeps
 * the record. Sessions live in this process (the MCP server); a restart loses
 * them, and one left alone closes after IDLE_MS.
 */

import { randomBytes } from 'node:crypto';
import { openLease, type BrowserLease } from '../core/browser.js';
import { Stepper, describeLocator, type StepOutcome } from '../core/replay.js';
import { buildRecording, rebase, redactValue, valueRefsOf, type RawEvent, type RawRecording, type RecordedAction } from '../core/recording.js';
import { outlineOf, diffOutline, describeControl, type Control, type OutlineDiff } from '../core/outline.js';
import { changesSince, pageOf, rememberOutline } from '../memory/pages.js';
import { ensureSchema } from '../store/db.js';
import { valuesFromEnv, valueEnvNames, reloadEnvFiles } from '../store/settings.js';
import { timeoutFor } from '../store/app-settings.js';
import { lessonsFor, destructiveControls } from '../memory/notes.js';
import { destructiveReason } from './destructive.js';
import { recordingFrom, proveAndSave, type SaveOutcome } from './save.js';
import { restoreSession } from './execute.js';
import { saveRecording } from '../core/recording-store.js';
import { checkVariant, resolveFlow } from './variants.js';
import type { Step } from '../store/types.js';

/** A session nobody has used for this long is closed. */
export const IDLE_MS = 15 * 60_000;
/** Open at once — each is a browser. */
const MAX_SESSIONS = 3;

/** Actions an agent may take in a session. A person's step (`human`) is a flow's, written in a script. */
const SESSION_ACTIONS = new Set<RecordedAction>([
  'goto', 'click', 'fill', 'press', 'select', 'check', 'uncheck', 'scroll_container',
  'wait_url', 'wait_text', 'wait_response', 'assert',
]);
/** Step fields an agent may set — the stored step shape, minus what Understudy fills in. */
const STEP_FIELDS = new Set(['action', 'role', 'name', 'exact', 'value', 'valueRef', 'css', 'testId', 'testIdAttr', 'frameHint', 'nth', 'hints']);
/** What recall adds or renames, taken so a recalled step can be sent as it is: `n`, its number, is dropped; `placeholder` is its word for valueRef. */
const FROM_RECALL = new Set(['n', 'placeholder']);

interface Tried {
  n: number;
  step: Step;
  ok: boolean;
  error?: string;
  /** From the flow it started along, rather than tried by the agent. */
  fromFlow?: true;
  /** Controls it revealed on the same page — a follow-up question, a hidden field. */
  revealed?: string[];
}

interface Session {
  id: string;
  app: string;
  lease: BrowserLease;
  stepper: Stepper;
  tried: Tried[];
  startUrl: string;
  /** Login values the agent passed; never stored. */
  values: Record<string, string>;
  allowPurchases: boolean;
  /** Started from a flow that begins signed in: so does what's saved. */
  entry?: RawRecording['entry'];
  /** Started with a variant: what's saved goes to that variant's copy, unless save says otherwise. */
  variant?: string;
  /** The outline after the last step, to diff the next one against. */
  outline: Control[];
  timer?: ReturnType<typeof setTimeout>;
}

const sessions = new Map<string, Session>();

function touch(s: Session) {
  if (s.timer) clearTimeout(s.timer);
  s.timer = setTimeout(() => { void closeSession(s.id); }, IDLE_MS);
  s.timer.unref?.();
}

function get(id: string): Session {
  const s = sessions.get(id);
  if (!s) throw new Error(`no session ${id} — it was closed, left idle for ${IDLE_MS / 60_000} min, or the server restarted; start another`);
  touch(s);
  return s;
}

/** Login values for these refs: the agent's, then the environment's (re-read, so a line just added counts). */
function valuesFor(s: Pick<Session, 'app' | 'values'>, refs: string[]): Record<string, string> {
  reloadEnvFiles();
  return { ...valuesFromEnv(refs, s.app), ...s.values };
}

export interface PageNow {
  url: string;
  title: string;
  /** The page's controls, one line each. */
  controls: string[];
  /** Set when the outline was cut at OUTLINE_MAX. */
  more?: true;
}

async function pageNow(s: Session, within?: string): Promise<PageNow> {
  const page = s.lease.page;
  const all = await outlineOf(page);
  s.outline = all;
  const needle = within?.toLowerCase();
  const shown = needle
    ? all.filter((c) => [c.name, c.group, c.text, ...(c.options ?? [])].some((t) => t?.toLowerCase().includes(needle)))
    : all;
  return {
    url: page.url(), title: await page.title().catch(() => ''),
    controls: shown.map(describeControl), ...(all.length >= 150 ? { more: true as const } : {}),
  };
}

/** What a step outcome tells an agent: did it work, and if not, why. */
const result = (o: StepOutcome) => ({
  ok: o.ok, ...(o.error ? { error: o.error } : {}), ...(o.saw ? { saw: o.saw } : {}),
  ...(o.matched !== undefined && o.matched > 1 ? { matched: o.matched } : {}),
  ...(o.roleHadNoMatch ? { foundBy: o.roleHadNoMatch.fellBackTo } : {}),
});

export interface StartOptions {
  app: string;
  /** Open this address. */
  url?: string;
  /** Or start along this saved flow… */
  flow?: string;
  /** …running its steps before this one (default: all of them). */
  upTo?: number;
  headed?: boolean;
  values?: Record<string, string>;
  /** Let a step that commits something real (pay, book, delete) run. */
  allowPurchases?: boolean;
  /** Use this variant's copy of the flow, if it has one — and save to it. */
  variant?: string;
  /** With flow: run it against the app at this address (a branch's preview deploy). */
  baseUrl?: string;
}

export async function startSession(opts: StartOptions) {
  if (!opts.url === !opts.flow) throw new Error('start needs a url, or a flow to start along — one of them');
  if (sessions.size >= MAX_SESSIONS) throw new Error(`${MAX_SESSIONS} sessions are open already — close one first`);
  // A session writes to the page map from its first step: make sure the
  // collections and their indexes exist first, rather than created on write.
  await ensureSchema();
  const app = opts.app;
  const variant = checkVariant(opts.variant);
  if (opts.baseUrl !== undefined && !/^https?:\/\/[^/]/.test(opts.baseUrl)) throw new Error(`baseUrl must be an http(s) address, not "${opts.baseUrl}"`);

  let fromFlow: RawEvent[] = [];
  let entry: RawRecording['entry'];
  let startUrl = opts.url ?? '';
  const values = { ...(opts.values ?? {}) };
  let storageState;
  if (opts.flow) {
    const flow = await resolveFlow(app, opts.flow, variant);
    if (!flow) throw new Error(`no flow '${opts.flow}' for app '${app}'`);
    const saved = recordingFrom(flow);
    const rec = opts.baseUrl ? rebase(saved, opts.baseUrl) : saved;
    const upTo = opts.upTo ?? rec.events.length;
    if (!Number.isInteger(upTo) || upTo < 0 || upTo > rec.events.length) throw new Error(`upTo must be 0 to ${rec.events.length}, the flow's step count`);
    fromFlow = rec.events.slice(0, upTo);
    startUrl = rec.startUrl;
    if (flow.requiresSession) entry = { requiresSession: true, ...(flow.session ? { session: flow.session } : {}) };
    const refs = valueRefsOf(fromFlow);
    const found = valuesFor({ app, values }, refs);
    const missing = refs.filter((r) => !(r in found));
    if (missing.length) {
      throw new Error(`missing login value(s) for the flow's steps — nothing was opened: ${missing.map((r) => `${r} (set ${valueEnvNames(r, app)[0]})`).join(', ')}`);
    }
    ({ storageState } = await restoreSession({ ...rec, ...(entry ? { entry } : {}) }, found));
  }

  const lease = await openLease({ headless: !opts.headed, ...(storageState ? { storageState } : {}) });
  const timeoutMs = await timeoutFor(app);
  // The same object the session adds login values to, so each step sees them.
  const stepper = new Stepper(lease, {
    values,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    lessonsFor: (ctx) => lessonsFor(app, ctx),
  }, [], () => false);
  const s: Session = {
    id: randomBytes(4).toString('hex'), app, lease, stepper, tried: [], startUrl, values,
    allowPurchases: Boolean(opts.allowPurchases), outline: [], ...(entry ? { entry } : {}), ...(variant ? { variant } : {}),
  };
  sessions.set(s.id, s);
  touch(s);

  try {
    // Along the flow: its steps run first, and are kept like any other.
    if (opts.url) fromFlow = [{ seq: 0, ts: 0, action: 'goto', value: opts.url, url: opts.url, resolution: 'synthesized' }];
    let sinceLastSeen: Awaited<ReturnType<typeof changesSince>>;
    for (const e of fromFlow) {
      const n = s.tried.length;
      const event = { ...e, seq: n, ts: n };
      // Its own login values, read the same way replay reads them.
      Object.assign(s.values, valuesFor(s, valueRefsOf([event])));
      const o = await stepper.run(event);
      if (o.sig && o.outline) {
        sinceLastSeen = await changesSince(app, o.sig, o.outline);
        await rememberOutline(app, o.sig, o.outline);
      }
      const { seq: _s, ts: _t, ...step } = event;
      s.tried.push({ n, step: { ...step, url: o.at ?? step.url, ...(o.sig ? { expectedSig: o.sig } : {}) }, ok: o.ok, ...(o.error ? { error: o.error } : {}), ...(opts.flow ? { fromFlow: true as const } : {}) });
      if (!o.ok) {
        return {
          session: s.id, ran: n, stoppedAt: { n, ...result(o), step: describeLocator(event) },
          ...(opts.flow ? { how: 'The flow fails here: this is the step to repair. Look, try other steps, then save.' } : {}),
          page: await pageNow(s), ...(sinceLastSeen ? { sinceLastSeen } : {}),
        };
      }
    }
    return { session: s.id, ran: s.tried.length, page: await pageNow(s), ...(sinceLastSeen ? { sinceLastSeen } : {}) };
  } catch (e) {
    await closeSession(s.id);
    throw e;
  }
}

/** Check a step the agent sent; return the problems, or the step. */
function readStep(raw: Record<string, unknown>): { step?: Omit<Step, 'url' | 'resolution'>; problems: string[] } {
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
  const { n: _number, placeholder, nth: beside, ...rest } = raw;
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

export async function step(id: string, raw: Record<string, unknown>) {
  const s = get(id);
  const { step: given, problems } = readStep(raw);
  if (!given) throw new Error(`step not run — ${problems.join('; ')}`);
  const page = s.lease.page;

  // A typed password is never kept: the agent says which login value it is.
  if (given.action === 'fill' && given.value !== undefined) {
    const hint = given.name ?? given.testId ?? given.css ?? 'field';
    const redacted = redactValue(hint, given.value, undefined, [given.name, given.css, given.testId].filter(Boolean).join(' '));
    if (redacted.valueRef) {
      throw new Error(`"${hint}" looks like a password field — pass valueRef "${redacted.valueRef}" instead of the value (set ${valueEnvNames(redacted.valueRef, s.app)[0]}, or pass it in values at start)`);
    }
  }

  // A commit runs only when allowed; saving proves a flow up to it anyway.
  const fact = given.name ? (await destructiveControls(s.app)).get(given.name.toLowerCase()) : undefined;
  const commits = destructiveReason({ action: given.action, ...(given.name ? { name: given.name } : {}), url: page.url() })
    ?? (fact && ['click', 'press'].includes(given.action) ? `a fact says it commits something real: ${fact}` : null);
  if (commits && !s.allowPurchases) {
    return {
      ok: false, refused: commits,
      how: 'Not run. Save now (a save checks this control and never presses it), or start a session with allowPurchases if running it is fine.',
    };
  }

  const n = s.tried.length;
  const event: RawEvent = { ...given, seq: n, ts: n, url: page.url(), resolution: 'script-literal' };
  if (event.valueRef) {
    const found = valuesFor(s, [event.valueRef]);
    if (!(event.valueRef in found)) {
      throw new Error(`no value for ${event.valueRef} — nothing was typed. Ask the user to add ${valueEnvNames(event.valueRef, s.app)[0]}=… to their env file (never to paste it in chat), or pass it in values at start`);
    }
    Object.assign(s.values, found);
  }
  const before = s.outline.length ? s.outline : await outlineOf(page);
  const signalsBefore = s.stepper.signals.length;
  const sigBefore = s.stepper.sigSequence.at(-1);
  const startedAt = Date.now();
  const o = await s.stepper.run(event);
  const ms = Date.now() - startedAt;
  const after = o.outline ?? await outlineOf(page);
  s.outline = after;
  // A new page: say how it differs from the last time it looked otherwise, then keep it.
  const sinceLastSeen = o.sig && o.sig !== sigBefore ? await changesSince(s.app, o.sig, after) : undefined;
  if (o.sig) await rememberOutline(s.app, o.sig, after);
  const diff: OutlineDiff = diffOutline(before, after);
  const samePage = !(o.sig && o.sig !== sigBefore) || pageOf(o.sig) === pageOf(sigBefore ?? '');
  s.tried.push({
    n, step: { ...given, url: o.at ?? event.url, resolution: 'script-literal', ...(o.sig ? { expectedSig: o.sig } : {}) }, ok: o.ok,
    ...(o.error ? { error: o.error } : {}), ...(o.ok && samePage && diff.appeared.length ? { revealed: diff.appeared } : {}),
  });

  const during = s.stepper.signals.slice(signalsBefore);
  return {
    n, ...result(o), ms,
    url: page.url(),
    ...(o.sig && o.sig !== sigBefore ? { newPage: true } : {}),
    ...(diff.appeared.length ? { appeared: diff.appeared } : {}),
    ...(diff.gone.length ? { gone: diff.gone } : {}),
    ...(diff.changed.length ? { changed: diff.changed } : {}),
    ...(sinceLastSeen ? { sinceLastSeen } : {}),
    ...(during.some((x) => x.kind === 'http')
      ? { responses: during.filter((x) => x.kind === 'http').slice(0, 15).map((x) => `${x.text} ${shortUrl(x.url)}`) }
      : {}),
    ...(during.some((x) => x.kind !== 'http')
      ? { errors: during.filter((x) => x.kind !== 'http' && !(x.kind === 'console' && x.level === 'warning')).slice(0, 8).map((x) => `${x.kind}: ${x.text.slice(0, 200)}`) }
      : {}),
  };
}

/** `https://app.test/api/visits?x=1` → `/api/visits` — enough to know which call. */
function shortUrl(url?: string): string {
  if (!url) return '';
  try { return new URL(url).pathname; } catch { return url; }
}

export async function look(id: string, within?: string) {
  const s = get(id);
  return { ...(await pageNow(s, within)), steps: s.tried.map((t) => `${t.n} ${t.ok ? 'ok    ' : 'FAILED'} ${t.step.action} ${describeLocator({ ...t.step, seq: t.n, ts: 0 })}${t.fromFlow ? ' (from the flow)' : ''}`) };
}

export interface SaveFromSession {
  name: string;
  /** Session step numbers to keep, in order. Default: every step that worked. */
  keep?: number[];
  intent?: string;
  slug?: string;
  /** Save as this variant's copy. Default: the variant the session started with, if any. */
  variant?: string;
}

/**
 * Keep the session's steps as a flow — proven by replaying them in a fresh
 * browser first, exactly as `understudy_save` proves a recording.
 */
export async function saveSession(id: string, opts: SaveFromSession): Promise<{ recording: RawRecording; out: SaveOutcome; suggestions?: Suggestions }> {
  const s = get(id);
  const picked = opts.keep
    ? opts.keep.map((n) => {
        const t = s.tried[n];
        if (!t) throw new Error(`no step ${n} in this session (it has 0–${s.tried.length - 1})`);
        if (!t.ok) throw new Error(`step ${n} failed in the session (${t.error}) — keep only steps that worked`);
        return t;
      })
    : s.tried.filter((t) => t.ok);
  if (!picked.some((t) => t.step.action !== 'goto')) throw new Error('nothing to save — no step that worked besides opening the page');
  const first = picked[0]!.step;
  const events: RawEvent[] = picked.map((t, i) => ({ ...t.step, seq: i, ts: i }));
  if (first.action !== 'goto') {
    events.unshift({ seq: 0, ts: 0, action: 'goto', value: first.url, url: first.url, resolution: 'synthesized' });
    events.forEach((e, i) => { e.seq = i; e.ts = i; });
  }
  const recording = buildRecording(
    { source: 'live', origin: `session:${s.id}`, appSlug: s.app, startUrl: s.startUrl || first.url, ...(s.entry ? { entry: s.entry } : {}) },
    events,
  );
  await saveRecording(recording);
  const refs = valueRefsOf(events);
  const variant = checkVariant(opts.variant) ?? s.variant;
  const out = await proveAndSave(recording, {
    title: opts.name, madeBy: 'agent', values: valuesFor(s, refs), ...(variant ? { variant } : {}),
    ...(opts.intent ? { intent: opts.intent } : {}), ...(opts.slug ? { slug: opts.slug } : {}),
  });
  if (!out.saved) return { recording, out };
  const suggestions = suggest(s.tried, picked, first.action !== 'goto' ? 1 : 0, out.proven?.result.steps ?? [], (await timeoutFor(s.app)) ?? 10_000);
  return { recording, out, ...(suggestions ? { suggestions } : {}) };
}

/** What a session noticed, for the agent to put to the user. Nothing here is written by itself. */
export interface Suggestions {
  /** Checks to add before a step that needed the page to be ready: `understudy_save { flow, add }`. */
  waits?: { before: number; step: Record<string, unknown>; why: string }[];
  /** Facts worth remembering: `understudy_remember`. */
  facts?: { text: string; why: string }[];
  /** Controls that stayed disabled: maybe an app state the flow needs (`requires`, when distilling). */
  states?: { control: string; why: string }[];
  how: string;
}

const keyOf = (s: Step) => [s.action, s.role ?? '', s.name ?? '', s.testId ?? '', s.css ?? '', s.hints?.nth ?? ''].join('\u0000');
const NOT_READY = /not enabled|not visible|not stable|timeout|matched no elements/i;

/**
 * Pure: what the session's own record says the saved flow may need. Exported
 * for tests.
 *
 *   a step that failed at first and worked when tried again  → the page wasn't ready: a wait before it
 *   a step that took over half the time a step may wait, in
 *   the fresh-browser replay                                 → a wait before it, with room to spare
 *   a kept step that revealed controls on the same page      → a fact: "picking Yes shows Which bundle?"
 *   a step that failed "not enabled", never done after        → a control that stayed disabled: an app state?
 */
export function suggest(
  tried: Tried[], kept: Tried[], offset: number,
  proof: Pick<StepOutcome, 'seq' | 'durationMs'>[], timeoutMs: number,
): Suggestions | undefined {
  const waits: NonNullable<Suggestions['waits']> = [];
  const at = (t: Tried) => kept.indexOf(t) + offset;
  const check = (t: Tried, assert: string, ms: number, why: string) => {
    if (!t.step.role || !t.step.name || waits.some((w) => w.before === at(t))) return;
    // The check must look at the same element the step uses, not another with its name.
    const nth = t.step.hints?.nth;
    const hints = { assert, timeoutMs: Math.min(600_000, ms), ...(nth !== undefined ? { nth } : {}) };
    waits.push({ before: at(t), step: { action: 'assert', role: t.step.role, name: t.step.name, hints }, why });
  };
  for (const t of kept) {
    if (t.fromFlow || !['click', 'fill', 'select', 'check', 'uncheck', 'press'].includes(t.step.action)) continue;
    const earlier = tried.find((f) => f.n < t.n && !f.ok && keyOf(f.step) === keyOf(t.step) && NOT_READY.test(f.error ?? ''));
    if (earlier) {
      check(t, /not enabled/i.test(earlier.error!) ? 'enabled' : 'visible', Math.max(timeoutMs * 2, 15_000),
        `step ${at(t)} failed at first in the session (${earlier.error!.slice(0, 120)}) and worked when tried again — the page wasn't ready yet`);
      continue;
    }
    const took = proof.find((p) => p.seq === at(t))?.durationMs ?? 0;
    if (took > timeoutMs / 2) {
      check(t, 'enabled', Math.ceil((took * 2) / 1000) * 1000,
        `step ${at(t)} took ${(took / 1000).toFixed(1)} s of the ${timeoutMs / 1000} s a step may wait, replayed in a fresh browser`);
    }
  }

  const facts = kept
    .filter((t) => t.revealed?.length)
    .slice(0, 5)
    .map((t) => ({
      text: `On ${pageOf(t.step.expectedSig ?? '') || t.step.url}, ${t.step.action} ${t.step.role ?? ''} "${t.step.name ?? t.step.value ?? ''}" shows: ${t.revealed!.slice(0, 3).join('; ')}`.replace(/\s+/g, ' '),
      why: `seen in the session at step ${t.n}`,
    }));

  const done = new Set(kept.map((t) => keyOf(t.step)));
  const states = tried
    .filter((t) => !t.ok && /not enabled/i.test(t.error ?? '') && !done.has(keyOf(t.step)) && t.step.name)
    .filter((t, i, all) => all.findIndex((x) => keyOf(x.step) === keyOf(t.step)) === i)
    .map((t) => ({
      control: `${t.step.role ?? ''} "${t.step.name}"`.trim(),
      why: `it stayed disabled when tried at step ${t.n} — if the account has to be in some state first (e.g. "has-no-active-bundle"), that's a requires state for this flow`,
    }));

  if (!waits.length && !facts.length && !states.length) return undefined;
  return {
    ...(waits.length ? { waits } : {}), ...(facts.length ? { facts } : {}), ...(states.length ? { states } : {}),
    how: 'Put these to the user. Add approved waits with understudy_save { flow, add }, facts with understudy_remember; a state goes in requires when the flow is distilled. Nothing here was written.',
  };
}

export async function closeSession(id: string): Promise<{ closed: boolean }> {
  const s = sessions.get(id);
  if (!s) return { closed: false };
  sessions.delete(id);
  if (s.timer) clearTimeout(s.timer);
  await s.lease.close().catch(() => {});
  return { closed: true };
}

/** Close every session — on shutdown, and in tests. */
export async function closeAllSessions(): Promise<void> {
  await Promise.all([...sessions.keys()].map(closeSession));
}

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
import { collections } from '../store/db.js';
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
const STEP_FIELDS = new Set(['action', 'role', 'name', 'exact', 'value', 'valueRef', 'css', 'testId', 'testIdAttr', 'frameHint', 'hints']);

interface Tried {
  n: number;
  step: Step;
  ok: boolean;
  error?: string;
  /** From the flow it started along, rather than tried by the agent. */
  fromFlow?: true;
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
    for (const e of fromFlow) {
      const n = s.tried.length;
      const event = { ...e, seq: n, ts: n };
      // Its own login values, read the same way replay reads them.
      Object.assign(s.values, valuesFor(s, valueRefsOf([event])));
      const o = await stepper.run(event);
      const { seq: _s, ts: _t, ...step } = event;
      s.tried.push({ n, step: { ...step, url: o.at ?? step.url, ...(o.sig ? { expectedSig: o.sig } : {}) }, ok: o.ok, ...(o.error ? { error: o.error } : {}), ...(opts.flow ? { fromFlow: true as const } : {}) });
      if (!o.ok) {
        return {
          session: s.id, ran: n, stoppedAt: { n, ...result(o), step: describeLocator(event) },
          ...(opts.flow ? { how: 'The flow fails here: this is the step to repair. Look, try other steps, then save.' } : {}),
          page: await pageNow(s),
        };
      }
    }
    return { session: s.id, ran: s.tried.length, page: await pageNow(s) };
  } catch (e) {
    await closeSession(s.id);
    throw e;
  }
}

/** Check a step the agent sent; return the problems, or the step. */
function readStep(raw: Record<string, unknown>): { step?: Omit<Step, 'url' | 'resolution'>; problems: string[] } {
  const problems: string[] = [];
  const extra = Object.keys(raw).filter((k) => !STEP_FIELDS.has(k));
  if (extra.length) problems.push(`a step can't have ${extra.join(', ')} (it can have ${[...STEP_FIELDS].join(', ')})`);
  const action = raw.action as RecordedAction;
  if (!SESSION_ACTIONS.has(action)) problems.push(`action must be one of ${[...SESSION_ACTIONS].join(', ')}`);
  for (const k of ['role', 'name', 'value', 'valueRef', 'css', 'testId', 'testIdAttr', 'frameHint'] as const) {
    if (raw[k] !== undefined && typeof raw[k] !== 'string') problems.push(`${k} must be a string`);
  }
  if (raw.hints !== undefined && (typeof raw.hints !== 'object' || raw.hints === null || Array.isArray(raw.hints))) problems.push('hints must be an object');
  if (action === 'goto' && typeof raw.value !== 'string') problems.push('a goto needs value: the address');
  return problems.length ? { problems } : { step: raw as Omit<Step, 'url' | 'resolution'>, problems };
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
  const after = await outlineOf(page);
  s.outline = after;
  s.tried.push({ n, step: { ...given, url: o.at ?? event.url, resolution: 'script-literal', ...(o.sig ? { expectedSig: o.sig } : {}) }, ok: o.ok, ...(o.error ? { error: o.error } : {}) });

  const during = s.stepper.signals.slice(signalsBefore);
  const diff: OutlineDiff = diffOutline(before, after);
  return {
    n, ...result(o), ms,
    url: page.url(),
    ...(o.sig && o.sig !== sigBefore ? { newPage: true } : {}),
    ...(diff.appeared.length ? { appeared: diff.appeared } : {}),
    ...(diff.gone.length ? { gone: diff.gone } : {}),
    ...(diff.changed.length ? { changed: diff.changed } : {}),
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
export async function saveSession(id: string, opts: SaveFromSession): Promise<{ recording: RawRecording; out: SaveOutcome }> {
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
  return { recording, out };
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

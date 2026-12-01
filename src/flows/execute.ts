/**
 * Running a recording for real: replay, plus everything around it.
 *
 *   - restore the saved session a late-armed recording needs
 *   - consult lessons before every step, and count them afterwards
 *   - throw away a saved session that turned out to be stale
 *
 * Used by every command that runs something (`replay`, `save`, `run`) and by
 * the MCP server. Throws with a readable message instead of printing, so each
 * caller decides how to show it.
 */

import { loadSession, forgetSession, loadSessionById, forgetSessionById, type StorageState } from '../core/auth-cache.js';
import { valueRefsOf, type RawRecording } from '../core/recording.js';
import { overridesOf, varsInText, varsOf } from '../core/vars.js';
import { replay, type ReplayOptions, type ReplayResult } from '../core/replay.js';
import { foldLessons, lessonsFor } from '../memory/notes.js';
import { valuesFromEnv, valueEnvNames, reloadEnvFiles, writableEnvFile } from '../store/settings.js';
import { timeoutFor } from '../store/app-settings.js';

/** A login value a recording needs, and where it may be set. */
export interface MissingValue {
  placeholder: string;
  /** Environment variables (or env file lines) that would supply it, most specific first. */
  setOneOf: string[];
}

/**
 * Thrown before any browser opens when login values are missing, so a caller
 * can ask for them (the terminal) or say where to put them (MCP), then retry.
 */
export class MissingValuesError extends Error {
  readonly missing: MissingValue[];
  /** The env file Understudy reads, and writes to. */
  readonly envFile: string;
  constructor(missing: MissingValue[]) {
    const envFile = writableEnvFile();
    super(
      `missing login value(s) — nothing was run:\n` +
        missing.map((m) => `- ${m.placeholder}: set ${m.setOneOf.join(' or ')}, or pass it for this run`).join('\n') +
        `\n  (e.g. add ${missing[0]!.setOneOf[0]}=… to ${envFile})`,
    );
    this.name = 'MissingValuesError';
    this.missing = missing;
    this.envFile = envFile;
  }
}

/** The login values this recording needs that neither `given` nor the environment supply. */
export function missingValuesFor(recording: RawRecording, given: Record<string, string> = {}): MissingValue[] {
  reloadEnvFiles();
  const refs = new Set(valueRefsOf(recording.events));
  const found = { ...valuesFromEnv(refs, recording.appSlug), ...given };
  return [...refs].filter((r) => !(r in found)).map((r) => ({ placeholder: r, setOneOf: valueEnvNames(r, recording.appSlug) }));
}

export interface ExecuteOptions {
  /** Values for steps that deliberately don't store theirs, e.g. { 'SECRET.password': '…' }. */
  values?: Record<string, string>;
  headed?: boolean;
  /**
   * Consult this app's lessons. Off when proving a brand-new recording, so
   * what gets saved is what the recording does on its own.
   */
  useLessons?: boolean;
  /** Stop before this step: look at its control, don't use it (see replay's `stopBefore`). */
  stopBefore?: number;
  /** Someone to ask at a `human` step. Without it, a flow with one fails there. */
  onHuman?: ReplayOptions['onHuman'];
  /**
   * Someone to ask when a step fails: do it by hand in the open browser, then
   * say so. Only offered when the browser is visible — nobody can do a step in
   * a window they can't see.
   */
  onStuck?: (stuck: StuckStep) => Promise<'done' | 'abort'>;
  /** Read the last page into `result.endChecks`, after a full pass. */
  endChecks?: boolean;
  /** How long a step may wait. Default: the app's setting, else UNDERSTUDY_TIMEOUT_MS, else replay's 10 s. */
  timeoutMs?: number;
}

/** A step that failed, put to a person who can see the browser. */
export interface StuckStep {
  seq: number;
  action: string;
  target?: string;
  error: string;
  url: string;
}

export interface Executed {
  result: ReplayResult;
  /** Value references the recording needs that weren't supplied. */
  missingValues: string[];
  /** Values used for its `{{variables}}` that differ from the defaults (core/vars.ts). */
  vars?: Record<string, string>;
  /** Values passed that no step uses, so nothing used them — usually a misspelt variable. */
  unusedValues?: string[];
  lessons?: { fired: number; helped: number };
  /** Set when a restored session didn't land where it was saved, and was discarded. */
  staleSession?: { expected: string; observed: string };
  sessionRestoredFrom?: string;
}

/**
 * The saved session a recording that starts signed in needs. A late-armed
 * recording starts signed in; a cold browser would land on a login page and
 * fail somewhere confusing, so a missing one is an error, said plainly.
 */
export async function restoreSession(recording: RawRecording, values: Record<string, string>): Promise<{ storageState?: StorageState; savedAt?: string }> {
  if (!recording.entry?.requiresSession) return {};
  const sessionId = recording.entry.session;
  const cached = sessionId ? await loadSessionById(recording.appSlug, sessionId) : await loadSession(recording.appSlug, values);
  if (!cached) {
    throw new Error(
      sessionId
        ? `this starts from the signed-in tab it was recorded in, and that saved session (${sessionId}) is gone or older ` +
            'than 12 hours — record it again from the extension, or start the plan with a flow that logs in'
        : 'this starts from a signed-in browser, and no saved session matches these credentials — pass the same ' +
            '--value credentials it was recorded with, re-record with --arm-manually, or start the plan with a flow that logs in',
    );
  }
  return { storageState: cached.storageState, savedAt: cached.savedAt };
}

export async function execute(recording: RawRecording, opts: ExecuteOptions = {}): Promise<Executed> {
  if (recording.entry?.prelude?.length) {
    throw new Error(
      `this starts after other flows (${recording.entry.prelude.join(' -> ')}), and preludes are parked in the rewrite — ` +
        're-record it with --arm-manually',
    );
  }
  // Login values: given explicitly, else from UNDERSTUDY_<REF> in the environment
  // (env files re-read, so one just added is seen).
  reloadEnvFiles();
  const refs = new Set(valueRefsOf(recording.events));
  // {{variables}}: the flow's defaults, unless this run passes its own.
  const used = varsOf(recording.events);
  const values = { ...(recording.vars ?? {}), ...valuesFromEnv(refs, recording.appSlug), ...(opts.values ?? {}) };
  const missingValues = [...refs].filter((r) => !(r in values));
  // Checked BEFORE a browser opens: a run that reached the password step
  // without a password would spend a real login attempt — and some apps lock
  // the account after a few.
  if (missingValues.length) {
    throw new MissingValuesError(missingValues.map((r) => ({ placeholder: r, setOneOf: valueEnvNames(r, recording.appSlug) })));
  }

  const { storageState, savedAt: sessionRestoredFrom } = await restoreSession(recording, values);
  const sessionId = recording.entry?.session;

  const app = recording.appSlug;
  // A person's step needs a browser they can see — unless told otherwise (CI).
  const forPerson = Boolean(opts.onHuman) && recording.events.some((e) => e.action === 'human') && process.env.UNDERSTUDY_HEADLESS !== '1';
  const headed = Boolean(opts.headed) || forPerson;
  const onStuck = opts.onStuck;
  const timeoutMs = opts.timeoutMs ?? (await timeoutFor(app));
  // Other values than the defaults lead to other pages than the ones the flow
  // was proven on: from the first step they change, there's no page to expect.
  const vars = overridesOf(used, recording.vars, values);
  const replayed = Object.keys(vars).length ? unexpectFrom(recording, Object.keys(vars)) : recording;
  const result = await replay(replayed, {
    values,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(storageState ? { storageState } : {}),
    ...(headed ? { headless: false } : {}),
    ...(opts.onHuman ? { onHuman: opts.onHuman } : {}),
    ...(opts.endChecks ? { endChecks: true } : {}),
    ...(onStuck && headed
      ? {
          onHandoff: async (r) => {
            const said = await onStuck({ seq: r.seq, action: r.failed?.action ?? 'step', ...(r.failed?.target ? { target: r.failed.target } : {}), error: r.reason, url: r.url });
            return said === 'done' ? { action: 'continue' as const } : { action: 'abort' as const, reason: 'declined at the handoff' };
          },
        }
      : {}),
    ...(opts.useLessons ? { lessonsFor: (ctx) => lessonsFor(app, ctx) } : {}),
    ...(opts.stopBefore !== undefined ? { stopBefore: opts.stopBefore } : {}),
  });

  // A name with no dot is a variable's; one no step uses is most likely misspelt, and was ignored.
  const unusedValues = Object.keys(opts.values ?? {}).filter((k) => !k.includes('.') && !used.includes(k) && !refs.has(k));
  const out: Executed = {
    result, missingValues, ...(sessionRestoredFrom ? { sessionRestoredFrom } : {}),
    ...(Object.keys(vars).length ? { vars } : {}), ...(unusedValues.length ? { unusedValues } : {}),
  };

  // Step 0 of a late-armed recording carries the fingerprint of where it was
  // armed; landing elsewhere means the session expired.
  const entry = result.steps.find((s) => s.seq === 0);
  if (recording.entry?.requiresSession && entry?.unexpectedPage) {
    if (sessionId) await forgetSessionById(app, sessionId);
    else await forgetSession(app, values);
    out.staleSession = entry.unexpectedPage;
  }
  if (opts.useLessons) out.lessons = await foldLessons(app, result.steps, recording.events);
  return out;
}

/** The recording with no expected page on any step from the first that uses one of `changed`. */
export function unexpectFrom(recording: RawRecording, changed: string[]): RawRecording {
  const first = recording.events.findIndex((e) => [e.value, e.name].some((t) => varsInText(t).some((v) => changed.includes(v))));
  if (first < 0) return recording;
  return {
    ...recording,
    events: recording.events.map((e, i) => {
      if (i < first || e.expectedSig === undefined) return e;
      const { expectedSig: _no, ...rest } = e;
      return rest;
    }),
  };
}

export interface Proven extends Executed {
  /** The recording as it should be saved: with `requiresSession` set, or its unneeded session dropped. */
  recording: RawRecording;
  /** What proving found out about signing in. */
  signIn: 'not needed' | 'needed' | 'no session to try';
}

/**
 * Prove a recording before saving it, and work out whether it needs to start
 * signed in — so nobody has to be asked.
 *
 * A recording from the Chrome extension carries the tab's session as
 * AVAILABLE (`entry.session`) but not required. Replay it in an empty browser
 * first: if that passes, the flow doesn't need anyone signed in, and the
 * session file is deleted. If it fails, try again with the session; if that
 * passes, the flow starts signed in and keeps it. A session is kept on disk
 * only when a flow actually needs one.
 */
export async function prove(recording: RawRecording, opts: ExecuteOptions = {}): Promise<Proven> {
  const id = recording.entry?.session;
  // Already known to need it (--arm-manually), or nothing to try: one replay.
  if (!id || recording.entry?.requiresSession) {
    return { ...(await execute(recording, opts)), recording, signIn: id || recording.entry?.requiresSession ? 'needed' : 'no session to try' };
  }

  // The same recording without the session: what an empty browser would do.
  const { session: _dropped, ...rest } = recording.entry!;
  const cold: RawRecording = { ...recording };
  if (Object.keys(rest).length) cold.entry = rest;
  else delete cold.entry;
  const first = await execute(cold, opts);
  if (first.result.ok) {
    await forgetSessionById(recording.appSlug, id);
    return { ...first, recording: cold, signIn: 'not needed' };
  }

  const warm = { ...recording, entry: { ...recording.entry, requiresSession: true } };
  const second = await execute(warm, opts);
  if (second.result.ok) return { ...second, recording: warm, signIn: 'needed' };
  // Broken either way: report the cold attempt, and don't keep a session for a broken flow.
  await forgetSessionById(recording.appSlug, id);
  return { ...first, recording: cold, signIn: 'not needed' };
}

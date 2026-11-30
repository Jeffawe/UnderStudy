/**
 * Per-app settings that change how its flows run, beyond placeholders
 * (memory/placeholders.ts): today, how long a step may wait.
 *
 * Replay waits 10 s for each step's element, URL or response. An app that is
 * slow on purpose (a login that takes 15 s to become usable) needs longer, and
 * one fixed number for every app means either slow failures or flaky passes.
 * So: UNDERSTUDY_TIMEOUT_MS for all of them, overridden per app.
 */

import { collections } from './db.js';

export const TIMEOUT_LIMITS = { min: 1000, max: 600_000 } as const;

function check(ms: number, from: string): number {
  if (!Number.isInteger(ms) || ms < TIMEOUT_LIMITS.min || ms > TIMEOUT_LIMITS.max) {
    throw new Error(`${from} must be a whole number of milliseconds from ${TIMEOUT_LIMITS.min} to ${TIMEOUT_LIMITS.max}, not ${ms}`);
  }
  return ms;
}

/** UNDERSTUDY_TIMEOUT_MS, if set. */
export function envTimeoutMs(): number | undefined {
  const raw = process.env.UNDERSTUDY_TIMEOUT_MS?.trim();
  return raw ? check(Number(raw), 'UNDERSTUDY_TIMEOUT_MS') : undefined;
}

/**
 * How long a step of this app may wait: the app's own setting, else
 * UNDERSTUDY_TIMEOUT_MS, else undefined (replay's default). Without a database
 * (replaying a recording file) only the environment counts.
 */
export async function timeoutFor(app: string): Promise<number | undefined> {
  let own: number | undefined;
  if (process.env.MONGODB_URI) {
    // A database that can't be reached doesn't stop a replay over a setting.
    own = await collections()
      .then(({ apps }) => apps.findOne({ slug: app }, { projection: { timeoutMs: 1 } }))
      .then((a) => a?.timeoutMs)
      .catch(() => undefined);
  }
  return own ?? envTimeoutMs();
}

/** Set (or, with null, clear) how long a step of this app may wait. */
export async function setAppTimeout(app: string, ms: number | null): Promise<{ app: string; timeoutMs?: number }> {
  const { apps } = await collections();
  if (ms === null) {
    await apps.updateOne({ slug: app }, { $unset: { timeoutMs: '' } });
    return { app };
  }
  check(ms, 'timeoutMs');
  await apps.updateOne(
    { slug: app },
    { $set: { timeoutMs: ms }, $setOnInsert: { slug: app, name: app, urls: {}, createdAt: new Date() } },
    { upsert: true },
  );
  return { app, timeoutMs: ms };
}

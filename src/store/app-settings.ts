/**
 * Per-app settings that change how its flows run, beyond placeholders
 * (memory/placeholders.ts): how long a step may wait, and what to do with
 * things that pop up on their own (handlers, below).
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
 * UNDERSTUDY_TIMEOUT_MS, else undefined (replay's default). When the database
 * can't be reached, only the environment counts.
 */
export async function timeoutFor(app: string): Promise<number | undefined> {
  let own: number | undefined;
  // A database that can't be reached doesn't stop a replay over a setting.
  own = await collections()
    .then(({ apps }) => apps.findOne({ slug: app }, { projection: { timeoutMs: 1 } }))
    .then((a) => a?.timeoutMs)
    .catch(() => undefined);
  return own ?? envTimeoutMs();
}

/**
 * What pops up on its own, at any step of any flow, and what to do about it:
 * a cookie banner, a newsletter popup, a "stay signed in?" prompt, the
 * browser's own confirm(). Not steps — a flow would need a copy for every
 * place one might appear, and drift would see each as a change. Replay and an
 * exported test both handle them the way Playwright does (addLocatorHandler,
 * page.on('dialog')).
 */
export interface AppHandlers {
  dismiss?: { role: string; name: string }[];
  dialogs?: 'accept' | 'dismiss';
}

/** The app's handlers. Like timeouts, a database that can't be reached means none. */
export async function handlersFor(app: string): Promise<AppHandlers> {
  const a = await collections()
    .then(({ apps }) => apps.findOne({ slug: app }, { projection: { dismiss: 1, dialogs: 1 } }))
    .catch(() => null);
  return { ...(a?.dismiss?.length ? { dismiss: a.dismiss } : {}), ...(a?.dialogs ? { dialogs: a.dialogs } : {}) };
}

/** Set the app's handlers; null clears one. Every problem at once. */
export async function setAppHandlers(app: string, set: { dismiss?: unknown; dialogs?: unknown }): Promise<AppHandlers & { app: string }> {
  const problems: string[] = [];
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  if (set.dismiss === null) $unset.dismiss = '';
  else if (set.dismiss !== undefined) {
    const list = Array.isArray(set.dismiss) ? set.dismiss : [];
    if (!Array.isArray(set.dismiss)) problems.push('dismiss must be a list of {"role", "name"}');
    list.forEach((d, i) => {
      const { role, name } = (d ?? {}) as { role?: unknown; name?: unknown };
      if (typeof role !== 'string' || !role.trim() || typeof name !== 'string' || !name.trim()) problems.push(`dismiss[${i}] needs role and name, e.g. {"role":"button","name":"Accept cookies"}`);
    });
    if (!list.length) $unset.dismiss = '';
    else $set.dismiss = list.map((d) => ({ role: String((d as { role: string }).role).trim(), name: String((d as { name: string }).name).trim() }));
  }
  if (set.dialogs === null) $unset.dialogs = '';
  else if (set.dialogs !== undefined) {
    if (set.dialogs !== 'accept' && set.dialogs !== 'dismiss') problems.push('dialogs must be "accept" or "dismiss"');
    else $set.dialogs = set.dialogs;
  }
  if (problems.length) throw new Error(`nothing changed:\n- ${problems.join('\n- ')}`);
  const { apps } = await collections();
  await apps.updateOne(
    { slug: app },
    { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}), $setOnInsert: { slug: app, name: app, urls: {}, createdAt: new Date() } },
    { upsert: true },
  );
  return { app, ...(await handlersFor(app)) };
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

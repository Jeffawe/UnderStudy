/**
 * Saved browser sessions: a signed-in browser's cookies and storage, so a flow
 * that starts signed in doesn't log in on every replay — against apps that
 * lock an account after a few attempts.
 *
 * A session is keyed either by the login values that made it (`authKey`,
 * `understudy record --arm-manually`) or by an id (the Chrome extension copies
 * the tab it records from).
 *
 * IT IS A CACHE, NEVER A SUBSTITUTE FOR PROOF. A saved session may satisfy the
 * part that was not recorded, never the steps under verification. Callers
 * decide what to pass `storageState` to; nothing here can.
 *
 * ON DISK, NOT IN THE DATABASE. `storageState` holds live session cookies and
 * tokens — a credential. A local file at 0600 is a smaller blast radius than a
 * row in a shared database.
 */

import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserContext } from 'playwright';
import { HOME } from '../store/settings.js';

/** Under ~/.understudy, not the current folder — see recording-store.ts. */
const SESSIONS_DIR = process.env.UNDERSTUDY_SESSIONS_DIR ?? join(HOME, 'sessions');

/**
 * How long a saved session is worth trying at all. A cheap pre-filter: replay's
 * "am I where I expected?" check on step 0 is what catches a dead one.
 */
const MAX_AGE_MS = 12 * 60 * 60 * 1000;

/** Playwright's storageState payload. Opaque to us — we store and replay it. */
export type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

interface CachedSession {
  version: 1;
  appSlug: string;
  key: string;
  savedAt: string;
  /** The page fingerprint where it was saved: how a stale session is noticed. */
  expectedSig?: string;
  storageState: StorageState;
}

/**
 * The key for a session made with these login values. KEYED ON ALL OF THEM: a
 * key missing a value that tells two users apart would hand one the other's
 * session. Only the hash is written down, never the values. None: no key —
 * a session shared by every credential-free run isn't a cache.
 */
export function authKey(appSlug: string, values: Record<string, string>): string | undefined {
  const refs = Object.keys(values).sort();
  if (!refs.length) return undefined;
  const material = refs.map((ref) => `${ref}=${values[ref]}`).join('\n');
  return createHash('sha256').update(`${appSlug}\n${material}`).digest('hex').slice(0, 16);
}

const sessionPath = (appSlug: string, key: string) => join(SESSIONS_DIR, `${appSlug}-${key}.json`);

/** Save a session under `key`, readable only by you. Returns where it went, so the caller can say. */
export async function saveSession(appSlug: string, key: string, storageState: StorageState, expectedSig?: string): Promise<string> {
  await mkdir(SESSIONS_DIR, { recursive: true, mode: 0o700 });
  const path = sessionPath(appSlug, key);
  const entry: CachedSession = {
    version: 1, appSlug, key, savedAt: new Date().toISOString(),
    ...(expectedSig ? { expectedSig } : {}),
    storageState,
  };
  await writeFile(path, JSON.stringify(entry, null, 2), { encoding: 'utf8', mode: 0o600 });
  // writeFile's mode applies only when it creates the file.
  await chmod(path, 0o600).catch(() => {});
  return path;
}

/** The session saved under `key`, if it exists and is young enough to be worth trying. */
export async function loadSession(appSlug: string, key: string): Promise<CachedSession | undefined> {
  try {
    const parsed = JSON.parse(await readFile(sessionPath(appSlug, key), 'utf8')) as CachedSession;
    if (parsed.version !== 1 || Date.now() - Date.parse(parsed.savedAt) > MAX_AGE_MS) return undefined;
    return parsed;
  } catch {
    // Missing or corrupt: the fallback is logging in, which would have happened anyway.
    return undefined;
  }
}

/** Drop a saved session, once it proves stale or unneeded. */
export async function forgetSession(appSlug: string, key: string): Promise<void> {
  await unlink(sessionPath(appSlug, key)).catch(() => {});
}

/**
 * A browser for one replay, session or recording: launched together, closed
 * together, so nothing leaks a Chromium per run.
 */

import type { Browser, BrowserContext, Page } from 'playwright';
import type { StorageState } from './auth-cache.js';
import { CURSOR_SCRIPT } from './cursor.js';

export interface BrowserLease {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  close(): Promise<void>;
}

export async function openLease(
  // cursor: draw a dot where Playwright clicks (see cursor.ts). On by default in a headed window; off for a person recording, whose own cursor shows.
  opts: { headless?: boolean; storageState?: StorageState; baseURL?: string; cursor?: boolean } = {},
): Promise<BrowserLease> {
  // Loaded here, not at start: playwright takes a third of a second to load, and most commands never open a browser.
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: opts.headless ?? true });
  // baseURL: a code step's `page.goto('/x')` or `request.post('/api/…')` means the app's own address.
  const context = await browser.newContext({ ...(opts.storageState ? { storageState: opts.storageState } : {}), ...(opts.baseURL ? { baseURL: opts.baseURL } : {}) });
  if (opts.cursor ?? opts.headless === false) await context.addInitScript(CURSOR_SCRIPT);
  const page = await context.newPage();
  return { browser, context, page, close: () => browser.close().catch(() => {}) };
}

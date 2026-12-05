/**
 * A browser for one replay, session or recording: launched together, closed
 * together, so nothing leaks a Chromium per run.
 */

import type { Browser, BrowserContext, Page } from 'playwright';
import type { StorageState } from './auth-cache.js';

export interface BrowserLease {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  close(): Promise<void>;
}

export async function openLease(
  opts: { headless?: boolean; storageState?: StorageState; baseURL?: string } = {},
): Promise<BrowserLease> {
  // Loaded here, not at start: playwright takes a third of a second to load, and most commands never open a browser.
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: opts.headless ?? true });
  // baseURL: a code step's `page.goto('/x')` or `request.post('/api/…')` means the app's own address.
  const context = await browser.newContext({ ...(opts.storageState ? { storageState: opts.storageState } : {}), ...(opts.baseURL ? { baseURL: opts.baseURL } : {}) });
  const page = await context.newPage();
  return { browser, context, page, close: () => browser.close().catch(() => {}) };
}

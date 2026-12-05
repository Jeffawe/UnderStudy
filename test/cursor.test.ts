/**
 * The headed-run cursor: a dot where Playwright clicks, and nothing else
 * changed in the page. Needs only Playwright's Chromium, no database.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openLease } from '../src/core/browser.js';

// A real navigation: setContent() calls document.open(), which strips every listener from the window.
const PAGE = 'data:text/html,<main>target text</main>';
const AT = { x: 300, y: 300 };
const AREA = { x: AT.x - 30, y: AT.y - 30, width: 60, height: 60 };

test('cursor: a dot appears where a click lands, outside the body, hidden from the aria tree', async () => {
  // headless: true with cursor: true, so the test needs no window; a headed lease turns it on by itself.
  const lease = await openLease({ headless: true, cursor: true });
  try {
    await lease.page.goto(PAGE);
    const before = await lease.page.screenshot({ clip: AREA });
    const ariaBefore = await lease.page.locator('body').ariaSnapshot();

    await lease.page.mouse.click(AT.x, AT.y);

    const after = await lease.page.screenshot({ clip: AREA });
    assert.notDeepEqual(after, before, 'something is drawn where the click landed');

    const host = await lease.page.evaluate(() => {
      const h = document.querySelector('understudy-cursor');
      return h && { aria: h.getAttribute('aria-hidden'), inBody: document.body.contains(h), shadowOpen: Boolean(h.shadowRoot) };
    });
    assert.deepEqual(host, { aria: 'true', inBody: false, shadowOpen: false });
    assert.equal(await lease.page.locator('body').ariaSnapshot(), ariaBefore, 'the aria tree is the same');
  } finally { await lease.close(); }
});

test('cursor: not there unless asked for — headless by default, and off when a lease says so', async () => {
  for (const opts of [{ headless: true }, { headless: false, cursor: false }] as const) {
    if (opts.headless === false && process.env.UNDERSTUDY_HEADLESS === '1') continue; // no window in CI
    const lease = await openLease(opts);
    try {
      await lease.page.goto(PAGE);
      await lease.page.mouse.click(AT.x, AT.y);
      assert.equal(await lease.page.locator('understudy-cursor').count(), 0);
    } finally { await lease.close(); }
  }
});

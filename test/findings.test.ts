import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stable, extractFindings } from '../src/flows/findings.js';
import { excerpt } from '../src/core/replay.js';

test('normalising keeps addresses, versions and ports; ids still collapse', () => {
  assert.equal(stable('Failed to fetch (127.0.0.1:8080) for order 48213'), 'Failed to fetch (127.0.0.1:8080) for order :n');
  assert.equal(stable('v1.2.300 on 10.0.0.255'), 'v1.2.300 on 10.0.0.255');
  assert.equal(stable('http://localhost:3000/orders'), 'http://localhost:3000/orders');
});

test('a finding shows the message as it was; console warnings are not findings', () => {
  const drafts = extractFindings({
    steps: [],
    signals: [
      { kind: 'console', level: 'error', duringStep: 1, text: 'Error fetching notifications: TypeError: Failed to fetch (127.0.0.1:8080) id 48213' },
      { kind: 'console', level: 'warning', duringStep: 1, text: 'Image with src "/a.png" has either width or height modified, but not the other.' },
    ],
  }, 'g');
  assert.equal(drafts.length, 1, 'the warning is not a finding');
  assert.equal(drafts[0]!.statement, 'Error fetching notifications: TypeError: Failed to fetch (127.0.0.1:8080) id 48213');
});

test('excerpt: a window around the expected words, not the start of the page', () => {
  const page = `${'{"@context":"https://schema.org","@type":"Organization"} '.repeat(5)} Dashboard Total Transactions 9 This month $1,200 Footer`;
  const shown = excerpt(page, 'Total Transactions 10', 60);
  assert.match(shown, /Total Transactions 9/);
  assert.ok(shown.startsWith('…'));
  assert.equal(excerpt('short text', 'x'), 'short text');
});

test('a page\'s route keeps what names it and drops ids, prefixed or not — so a random id is not a new page every run', async () => {
  const { urlPattern } = await import('../src/core/sig.js');
  const same = (a: string, b: string, expected: string) => {
    assert.equal(urlPattern(a), expected);
    assert.equal(urlPattern(b), expected);
  };
  same('https://checkout.stripe.com/c/pay/cs_test_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZ#fidkdWx', 'https://checkout.stripe.com/c/pay/cs_live_zZ9yY8xX7wW6vV5uU4tT3sS2rR1qQ0pPoOnNmMlL', '/c/pay/:id');
  same('https://app.x.com/orders/ord_8f3a9c1d2b', 'https://app.x.com/orders/ord_1b2c3d4e5f', '/orders/:id');
  same('https://app.x.com/files/Xk3Jd8sLq0Zp1Mv', 'https://app.x.com/files/Qw9Er5Ty2Ui7Op4', '/files/:id');
  // Words are routes.
  assert.equal(urlPattern('https://app.x.com/user_settings/getting-started-guide'), '/user_settings/getting-started-guide');
  assert.equal(urlPattern('https://app.x.com/reports/2024-annual-report-final'), '/reports/2024-annual-report-final');
  assert.equal(urlPattern('https://app.x.com/docs/authentication'), '/docs/authentication');
  assert.equal(urlPattern('https://app.x.com/orders/48213/items'), '/orders/:id/items');
});

test('the same failing route is one finding whatever id it carries', () => {
  const fp = (url: string) => extractFindings({ steps: [], signals: [{ kind: 'http', status: 500, text: '500 Internal Server Error', url, duringStep: 1 }] }, 'g')[0]!.fingerprint;
  assert.equal(fp('https://app.x.com/api/orders/ord_8f3a9c1d2b'), fp('https://app.x.com/api/orders/ord_1b2c3d4e5f'));
  assert.equal(fp('https://app.x.com/api/orders/48213'), fp('https://app.x.com/api/orders/9'));
  assert.notEqual(fp('https://app.x.com/api/orders/48213'), fp('https://app.x.com/api/invoices/48213'));
});

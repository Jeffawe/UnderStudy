// Applying a gift card. Its code arrives by email — outside the store — so the
// segment that applies it needs a state no flow can make true (has-gift-card):
// the gap `understudy graph` and recall point out.
import { test, expect } from '@playwright/test';

declare const SECRET: { password: string };

test('apply a gift card', async ({ page }) => {
  await page.goto('https://small-goods.vercel.app/login');
  await page.getByLabel('Email').fill('demo@smallgoods.test');
  await page.getByLabel('Password').fill(SECRET.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back, demo' })).toBeVisible();
  await page.getByRole('link', { name: 'Account' }).click();
  await page.getByLabel('Gift card code').fill('SMALL-25');
  await page.getByRole('button', { name: 'Apply gift card' }).click();
  await expect(page.getByText('Gift card applied: $25.00 credit.')).toBeVisible();
});

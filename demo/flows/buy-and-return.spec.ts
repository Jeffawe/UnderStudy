// The whole journey on Small Goods, as an agent drove it: sign in, find the
// stoneware mug, buy it, and ask to return it. Imported with
// `understudy import small-goods demo/flows/buy-and-return.spec.ts`, saved, then
// cut into the segments the planner composes (demo/flows/distill.json).
import { test, expect } from '@playwright/test';

declare const SECRET: { password: string };

test('buy the stoneware mug and return it', async ({ page }) => {
  await page.goto('https://small-goods.vercel.app/login');
  await page.getByLabel('Email').fill('demo@smallgoods.test');
  await page.getByLabel('Password').fill(SECRET.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back, demo' })).toBeVisible();
  await page.getByRole('link', { name: 'Shop', exact: true }).click();
  await page.getByRole('link', { name: 'Mugs' }).click();
  await page.getByRole('link', { name: 'Stoneware mug' }).click();
  await page.getByRole('button', { name: 'Add to cart' }).click();
  await expect(page.getByText('Added Stoneware mug to your cart.')).toBeVisible();
  await page.getByRole('link', { name: /^Cart/ }).click();
  await page.getByRole('link', { name: 'Check out' }).click();
  await page.getByLabel('Full name').fill('Ada Demo');
  await page.getByLabel('Address').fill('1 Test Lane');
  await page.getByRole('button', { name: 'Place order' }).click();
  await expect(page.getByRole('heading', { name: 'Order #1001' })).toBeVisible();
  await page.getByRole('button', { name: 'Request a return' }).click();
  await expect(page.getByText('Return requested.')).toBeVisible();
});

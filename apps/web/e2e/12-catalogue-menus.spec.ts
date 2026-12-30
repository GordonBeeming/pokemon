import { expect, test } from './support/fixtures';
import { expectLayoutSound } from './support/layout';
import { ensureCatalogueControlsOpen } from './support/nav';

test('the catalogue opens on its bar and cards, with copy and bulk tools behind two triggers', async ({
  page,
}) => {
  await page.goto('/catalogue?q=pikachu');
  await ensureCatalogueControlsOpen(page);
  // Nothing from the copy or bulk tools is laid out until asked for.
  await expect(page.getByRole('menuitem')).toHaveCount(0);
  await expect(page.getByText('Add a card that is not in TCGdex')).toHaveCount(0);

  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  const copyMenu = page.getByRole('menu', { name: 'Copy catalogue cards' });
  await expect(copyMenu).toBeVisible();
  await copyMenu.getByRole('menuitem', { name: /^Displayed order/ }).click();

  await expect(copyMenu).toHaveCount(0);
  const toast = page.locator('.toast').filter({ hasText: /cards copied\./ });
  await expect(toast).toBeVisible();
  await toast.getByRole('link', { name: 'Open binders' }).click();
  await expect(page).toHaveURL(/\/binders$/);
});

test('the More menu opens bulk add in its own dialog, and the copy cap lives in the Copy menu', async ({
  page,
}) => {
  await page.goto('/catalogue');
  await ensureCatalogueControlsOpen(page);

  await page.getByRole('button', { name: 'More catalogue actions' }).click();
  // Custom cards moved to Settings: the catalogue menu no longer offers them.
  await expect(page.getByRole('menuitem', { name: /not in TCGdex/ })).toHaveCount(0);
  await page.getByRole('menuitem', { name: /^Add these results to a binder/ }).click();
  const bulk = page.getByRole('dialog', { name: 'Add these results to a binder' });
  // The full catalogue is over the 2,000 cap, so the dialog says so and won't add.
  await expect(
    bulk.getByText(/Narrow the results to 2,000 cards or fewer to add all\./),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bulk).toHaveCount(0);

  await expect(
    page.getByText(/Narrow the results to 2,000 cards or fewer to copy all\./),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  const copyMenu = page.getByRole('menu', { name: 'Copy catalogue cards' });
  await expect(
    copyMenu.getByText(/Narrow the results to 2,000 cards or fewer to copy all\./).first(),
  ).toBeVisible();
  await expect(copyMenu.getByRole('menuitem', { name: /^Displayed order/ })).toBeDisabled();
  await expect(copyMenu.getByRole('menuitem', { name: /^This page/ })).toBeEnabled();
});

test('Settings adds a custom card, which the catalogue then finds by name', async ({ page }) => {
  const name = `Custom e2e ${Date.now()}`;
  await page.goto('/settings?tab=custom-cards');
  await page.getByLabel('Card name').fill(name);
  await page.getByRole('button', { name: 'Add custom card' }).click();
  await expect(page.getByLabel('Card name')).toHaveValue('');

  await page.goto(`/catalogue?q=${encodeURIComponent(name)}`);
  await expect(page.locator('.catalogue-grid a.card-frame').first()).toBeVisible();
});

test('a card number box narrows a name search to one printing', async ({ page }) => {
  const all = await page.request.get('/api/catalogue/search?q=squirtle&limit=100');
  expect(all.ok()).toBe(true);
  const body = (await all.json()) as { total: number; cards: { number: string }[] };
  const target = body.cards.find((card) => /^\d+$/u.test(card.number));
  if (!target) throw new Error('no Squirtle with a plain number in this database copy');
  const narrowed = await page.request.get(
    `/api/catalogue/search?q=squirtle&number=${encodeURIComponent(target.number)}&limit=100`,
  );
  const narrowedBody = (await narrowed.json()) as { total: number };
  expect(narrowedBody.total).toBeGreaterThan(0);
  expect(narrowedBody.total).toBeLessThan(body.total);

  await page.goto('/catalogue?q=squirtle');
  await ensureCatalogueControlsOpen(page);
  await page.getByLabel('Card no.').fill(target.number);
  // The router keeps an all-digit string as text by writing it JSON-quoted ("33").
  await expect
    .poll(() => new URL(page.url()).searchParams.get('number')?.replace(/"/gu, ''))
    .toBe(target.number);
  await expect(page.getByText(new RegExp(`of ${narrowedBody.total} cards?\\.`))).toBeVisible();
  // It survives a reload as the same number.
  await page.reload();
  await ensureCatalogueControlsOpen(page);
  await expect(page.getByLabel('Card no.')).toHaveValue(target.number);
});

for (const { width, height, collapsed } of [
  { width: 390, height: 844, collapsed: true },
  { width: 667, height: 375, collapsed: true },
  { width: 768, height: 1024, collapsed: false },
  { width: 1024, height: 768, collapsed: false },
  { width: 1440, height: 1000, collapsed: false },
]) {
  test(`catalogue search is ready to type at ${width}x${height}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    await page.goto('/catalogue');

    const summary = page.locator('.catalogue-summary-pill');
    const search = page.getByRole('textbox', { name: 'Search', exact: true });
    if (collapsed) {
      await expect(summary).toHaveAttribute('aria-expanded', 'false');
      await expect(search).toBeHidden();
      if (testInfo.project.use.hasTouch) await summary.tap();
      else await summary.click();
      await expect(search).toBeFocused();
    } else {
      await expect(search).toBeVisible();
      await expect(search).not.toBeFocused();
      await search.click();
    }

    await expect(search).toBeInViewport();
    await page.keyboard.type('squirtle');
    await expect(search).toHaveValue('squirtle');
    await expect(page).toHaveURL(/[?&]q=squirtle(?:&|$)/u);

    const cardNumber = page.getByRole('textbox', { name: 'Card no.' });
    await cardNumber.scrollIntoViewIfNeeded();
    await expect(cardNumber).toBeInViewport();
    await cardNumber.fill('007');
    await expect(page).toHaveURL(/[?&]number=007(?:&|$)/u);
    await expect(page.locator('.catalogue-grid a[aria-label*="· 007"]').first()).toBeVisible();
    const submit = page.getByRole('button', { name: 'Search', exact: true });
    await submit.scrollIntoViewIfNeeded();
    await expect(submit).toBeInViewport();
    await expectLayoutSound(page, 'The expanded catalogue search');

    if (collapsed) {
      await page.getByRole('button', { name: /^Show [\d,]+$/u }).click();
      await expect(summary).toHaveAttribute('aria-expanded', 'false');
      await expect(search).toBeHidden();
      const focusedDuringClick = await summary.evaluate((pill: HTMLElement) => {
        pill.click();
        return document.activeElement?.matches('.catalogue-search-field input');
      });
      expect(focusedDuringClick).toBe(true);
      await expect(search).toHaveValue('squirtle');
    }
  });
}

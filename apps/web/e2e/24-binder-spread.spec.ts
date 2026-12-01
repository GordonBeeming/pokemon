import type { APIRequestContext, Locator, Page } from '@playwright/test';
import * as api from './support/api';
import { expect, test } from './support/fixtures';
import { isPhoneProject } from './support/layout';
import { activeVersionId, findMissingCard } from './support/scenarios';

interface SpreadBinder {
  id: string;
  versionId: string;
  pageCount: number;
}

// The spread needs a binder with a few spreads' worth of pages, so a turn forward and
// back has somewhere to go. "Collections" is the roomy, mostly untouched one.
async function roomyBinder(request: APIRequestContext): Promise<SpreadBinder> {
  const binders = await api.listBinders(request);
  const ordered = [...binders].sort(
    (a, b) => Number(b.name === 'Collections') - Number(a.name === 'Collections'),
  );
  for (const binder of ordered) {
    const versionId = await activeVersionId(request, binder.id);
    const first = await api.binderPage(request, versionId, 0);
    if (
      first.version.pageCount >= 6 &&
      first.version.layout.columns === 3 &&
      first.version.layout.rows >= 3
    ) {
      // The spread is drawn with its neighbours' outer column showing.
      const patched = await request.patch(`/api/binders/${binder.id}`, {
        data: { peekColumns: 1 },
      });
      expect(patched.ok()).toBe(true);
      return { id: binder.id, versionId, pageCount: first.version.pageCount };
    }
  }
  throw new Error('No 3-column, 3-row binder with at least 6 pages exists in this database copy.');
}

async function open(page: Page, binder: SpreadBinder, pageNumber: number): Promise<void> {
  await page.goto(`/binders/${binder.id}?page=${pageNumber}&q=`);
  await expect(
    page.locator('.binder-page:not(.binder-page-peek) [data-pocket]').first(),
  ).toBeVisible();
}

const section = (page: Page, label: string): Locator =>
  page.locator(`section[aria-label="${label}"]`);
const turn = (page: Page, label: 'Previous page' | 'Next page'): Locator =>
  page.locator('.page-edge').and(page.getByRole('button', { name: label }));

async function openPages(page: Page): Promise<string[]> {
  return page
    .locator('.binder-page:not(.binder-page-peek)')
    .evaluateAll((pages) => pages.map((item) => item.getAttribute('aria-label') ?? ''));
}

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth, JSON.stringify(overflow)).toBeLessThanOrEqual(overflow.innerWidth);
}

// Spread layout is a desktop-wide behaviour; the phone projects already run every other
// binder spec at phone size, and the single-page sizes below are exercised here on the
// desktop project by resizing it.
// eslint-disable-next-line no-empty-pattern
test.beforeEach(({}, testInfo) => {
  test.skip(isPhoneProject(testInfo), 'sizes are set per test on the desktop project');
});

test('on a wide screen page 1 sits alone on the right, then spreads turn two pages at a time', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const binder = await roomyBinder(page.request);

  await open(page, binder, 1);
  expect(await openPages(page)).toEqual(['Page 1']);
  const cover = page.locator('.binder-inside-cover');
  await expect(cover).toBeVisible();
  await expect(cover).toHaveAttribute('aria-hidden', 'true');
  const coverBox = await cover.boundingBox();
  const firstBox = await section(page, 'Page 1').boundingBox();
  if (!coverBox || !firstBox) throw new Error('cover or page 1 has no box');
  expect(firstBox.x).toBeGreaterThanOrEqual(coverBox.x + coverBox.width);
  await expect(section(page, 'Page 2, neighbouring')).not.toHaveAttribute('aria-hidden', 'true');
  await expect(turn(page, 'Previous page')).toBeDisabled();
  await expect(page.locator('.binder-page-indicator')).toHaveText(`Page 1 / ${binder.pageCount}`);

  await turn(page, 'Next page').click();
  await expect(page).toHaveURL(/[?&]page=2(&|$)/u);
  await expect(page.locator('.binder-page-indicator')).toHaveText(
    `Pages 2–3 / ${binder.pageCount}`,
  );
  await expect.poll(() => openPages(page)).toEqual(['Page 2', 'Page 3']);
  // The neighbouring spreads' outer pages show their edge column either side.
  await expect(section(page, 'Page 1, neighbouring')).toBeAttached();
  await expect(section(page, 'Page 4, neighbouring')).toBeAttached();
  await expect(section(page, 'Page 1, neighbouring')).not.toHaveAttribute('aria-hidden', 'true');
  await expect(section(page, 'Page 4, neighbouring')).not.toHaveAttribute('aria-hidden', 'true');
  await expect(cover).toHaveCount(1);
  const [left, right] = await Promise.all([
    section(page, 'Page 2').boundingBox(),
    section(page, 'Page 3').boundingBox(),
  ]);
  if (!left || !right) throw new Error('spread pages have no box');
  expect(left.x).toBeLessThan(right.x);
  expect(Math.abs(left.y - right.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(left.height - right.height)).toBeLessThanOrEqual(1);
  await expectNoSidewaysScroll(page);

  await turn(page, 'Next page').click();
  await expect(page).toHaveURL(/[?&]page=4(&|$)/u);
  await expect(page.locator('.binder-page-indicator')).toHaveText(
    `Pages 4–5 / ${binder.pageCount}`,
  );
  await expect.poll(() => openPages(page)).toEqual(['Page 4', 'Page 5']);

  await turn(page, 'Previous page').click();
  await expect(page).toHaveURL(/[?&]page=2(&|$)/u);
  await expect.poll(() => openPages(page)).toEqual(['Page 2', 'Page 3']);

  // The keyboard and the pager turn a spread too.
  await page.keyboard.press('PageDown');
  await expect(page).toHaveURL(/[?&]page=4(&|$)/u);
  await page
    .locator('.binder-pager')
    .getByRole('button', { name: 'Previous page', exact: true })
    .click();
  await expect(page).toHaveURL(/[?&]page=2(&|$)/u);
  await page
    .locator('.binder-pager')
    .getByRole('button', { name: 'Previous page', exact: true })
    .click();
  await expect(page).toHaveURL(/[?&]page=1(&|$)/u);
  await expect(
    page.locator('.binder-pager').getByRole('button', { name: 'Previous page', exact: true }),
  ).toBeDisabled();
});

test('a card dragged from the right page of a spread drops onto the left page', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const binder = await roomyBinder(page.request);

  // Page 3 is the right page of the 2-3 spread; page 2 is the left one.
  const rightPage = await api.binderPage(page.request, binder.versionId, 2);
  const right = rightPage.pages[0];
  if (!right) throw new Error('page 3 is missing');
  const card = await findMissingCard(page.request);
  await api.incrementCollection(page.request, card.id, 1);
  const placed = await api.placeCard(page.request, card.id, {
    binderId: binder.id,
    slotId: `${right.id}:0:0`,
    addCopy: false,
    expectedRevision: rightPage.version.revision,
  });
  expect(placed.ok(), await placed.text()).toBe(true);

  await open(page, binder, 2);
  const source = page.locator('[data-pocket="2:0:0"]');
  const target = page.locator('[data-pocket="1:2:2"]');
  await expect(source).toBeVisible();
  await expect(target).toBeVisible();
  const [from, to] = await Promise.all([source.boundingBox(), target.boundingBox()]);
  if (!from || !to) throw new Error('could not measure the pockets to drag between');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 20 });
  await page.mouse.up();

  await expect(page.locator('p.sr-only[role="status"]')).toHaveText(
    'Moved to page 2, row 3, pocket 3.',
  );
  // The exact card lands in the exact pocket, and leaves the one it was dragged from.
  await expect
    .poll(async () => {
      const after = await api.binderPage(page.request, binder.versionId, 1);
      return after.pages[0]?.slots.find((slot) => slot.row === 2 && slot.column === 2)
        ?.assignedCardId;
    })
    .toBe(card.id);
  const origin = await api.binderPage(page.request, binder.versionId, 2);
  expect(
    origin.pages[0]?.slots.find((slot) => slot.row === 0 && slot.column === 0)?.assignedCardId,
  ).not.toBe(card.id);
  // Dropping a card on the partner page doesn't turn anything.
  await expect(page).toHaveURL(/[?&]page=2(&|$)/u);
});

test.describe('without room for two pages', () => {
  const sizes = [
    { name: 'laptop', width: 1366, height: 1024 },
    { name: 'tablet landscape', width: 1024, height: 768 },
    { name: 'tablet portrait', width: 768, height: 1024 },
    { name: 'phone portrait', width: 390, height: 844 },
    { name: 'phone landscape', width: 844, height: 390 },
  ];
  for (const size of sizes)
    test(`${size.name} (${size.width}x${size.height}) stays on one page and can still turn it`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: size.width, height: size.height });
      const binder = await roomyBinder(page.request);
      await open(page, binder, 2);

      expect(await openPages(page)).toEqual(['Page 2']);
      await expect(page.locator('.binder-inside-cover')).toHaveCount(0);
      await expect(page.locator('.binder-page-focused')).toHaveCount(0);
      await expect(page.locator('.binder-page-indicator')).toHaveText(
        new RegExp(`^Page 2 / ${binder.pageCount}$`, 'u'),
      );
      await expectNoSidewaysScroll(page);

      const next = turn(page, 'Next page');
      await next.scrollIntoViewIfNeeded();
      await expect(next).toBeVisible();
      await expect(next).toBeEnabled();
      const box = await next.boundingBox();
      if (!box) throw new Error('the next-page control has no box');
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(size.width + 0.5);
      expect(box.width).toBeGreaterThanOrEqual(28);
      await next.click();
      await expect(page).toHaveURL(/[?&]page=3(&|$)/u);
      await expect.poll(() => openPages(page)).toEqual(['Page 3']);
      await expectNoSidewaysScroll(page);
    });
});

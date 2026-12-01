import type { APIRequestContext, Locator, Page, TestInfo } from '@playwright/test';
import * as api from './support/api';
import { expect, test } from './support/fixtures';
import { hasCdp, isPhoneProject } from './support/layout';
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

// The wide-screen tests resize the desktop project; the phone projects run the phone-sized
// cases below with real touch.
function skipOnPhoneProject(testInfo: TestInfo): void {
  test.skip(isPhoneProject(testInfo), 'a wide-screen case, run on the desktop project');
}

test('on a wide screen page 1 sits alone on the right, then spreads turn two pages at a time', async ({
  page,
}, testInfo) => {
  skipOnPhoneProject(testInfo);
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
}, testInfo) => {
  skipOnPhoneProject(testInfo);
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

interface PlacedCard {
  id: string;
}

// A fresh loose copy placed into a known pocket, so the tests move a card they own.
async function placeAt(
  request: APIRequestContext,
  binder: SpreadBinder,
  pageIndex: number,
  row: number,
  column: number,
): Promise<PlacedCard> {
  const window = await api.binderPage(request, binder.versionId, pageIndex);
  const target = window.pages[0];
  if (!target) throw new Error(`page ${pageIndex + 1} is missing`);
  const card = await findMissingCard(request);
  await api.incrementCollection(request, card.id, 1);
  const placed = await api.placeCard(request, card.id, {
    binderId: binder.id,
    slotId: `${target.id}:${row}:${column}`,
    addCopy: false,
    expectedRevision: window.version.revision,
  });
  expect(placed.ok(), await placed.text()).toBe(true);
  return { id: card.id };
}

async function slotCard(
  request: APIRequestContext,
  binder: SpreadBinder,
  pageIndex: number,
  row: number,
  column: number,
): Promise<string | null | undefined> {
  const window = await api.binderPage(request, binder.versionId, pageIndex);
  return window.pages[0]?.slots.find((slot) => slot.row === row && slot.column === column)
    ?.assignedCardId;
}

// Wherever the test left the card, take its copy back out of the binder so the next run
// finds the same empty pockets.
async function takeBack(
  request: APIRequestContext,
  binder: SpreadBinder,
  card: PlacedCard,
): Promise<void> {
  for (const pageIndex of [1, 2]) {
    const window = await api.binderPage(request, binder.versionId, pageIndex);
    const holder = window.pages[0];
    const slot = holder?.slots.find((item) => item.assignedCardId === card.id);
    if (holder && slot) {
      const removed = await api.removeCollectionCopy(request, card.id, {
        source: 'pocket',
        slotId: `${holder.id}:${slot.row}:${slot.column}`,
      });
      expect(removed.ok(), await removed.text()).toBe(true);
      return;
    }
  }
}

async function press(locator: Locator, touch: boolean): Promise<void> {
  if (touch) await locator.tap();
  else await locator.click();
}

async function dragWithMouse(page: Page, source: Locator, target: Locator): Promise<void> {
  const [from, to] = await Promise.all([source.boundingBox(), target.boundingBox()]);
  if (!from || !to) throw new Error('could not measure the pockets to drag between');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 20 });
  await page.mouse.up();
}

// A touch has to rest on a card before it becomes a drag; sent through CDP so the app
// sees touch pointer events.
async function dragWithTouch(page: Page, source: Locator, target: Locator): Promise<void> {
  const [from, to] = await Promise.all([source.boundingBox(), target.boundingBox()]);
  if (!from || !to) throw new Error('could not measure the pockets to drag between');
  const cdp = await page.context().newCDPSession(page);
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchEnd' ? [] : [{ x, y }],
    });
  const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
  const end = { x: to.x + to.width / 2, y: to.y + to.height / 2 };
  await send('touchStart', start.x, start.y);
  await page.waitForTimeout(500);
  for (let step = 1; step <= 10; step += 1)
    await send(
      'touchMove',
      start.x + ((end.x - start.x) * step) / 10,
      start.y + ((end.y - start.y) * step) / 10,
    );
  await send('touchEnd', end.x, end.y);
}

async function expectReachable(
  page: Page,
  control: Locator,
  what: string,
  minimum: number,
): Promise<void> {
  await control.scrollIntoViewIfNeeded();
  await expect(control, what).toBeVisible();
  const [box, view] = await Promise.all([
    control.boundingBox(),
    page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })),
  ]);
  if (!box) throw new Error(`${what} has no box`);
  expect(box.x, `${what} left edge`).toBeGreaterThanOrEqual(-0.5);
  expect(box.x + box.width, `${what} right edge`).toBeLessThanOrEqual(view.width + 0.5);
  expect(box.y, `${what} top edge`).toBeGreaterThanOrEqual(-0.5);
  expect(box.y + box.height, `${what} bottom edge`).toBeLessThanOrEqual(view.height + 0.5);
  expect(box.width, `${what} width`).toBeGreaterThanOrEqual(minimum - 0.5);
  expect(box.height, `${what} height`).toBeGreaterThanOrEqual(minimum - 0.5);
}

async function focusedPocket(page: Page): Promise<string | undefined> {
  return page.evaluate(
    () =>
      document.activeElement?.closest('[data-pocket]')?.getAttribute('data-pocket') ?? undefined,
  );
}

test.describe('without room for two pages', () => {
  const sizes = [
    { name: 'laptop', width: 1366, height: 1024 },
    { name: 'tablet landscape', width: 1024, height: 768 },
    { name: 'tablet portrait', width: 768, height: 1024 },
    { name: 'phone portrait', width: 390, height: 844 },
    { name: 'phone landscape', width: 844, height: 390 },
  ];
  for (const size of sizes)
    test(`${size.name} (${size.width}x${size.height}) stays on one page and its tasks work`, async ({
      page,
    }, testInfo) => {
      const phoneProject = isPhoneProject(testInfo);
      // Phone projects are touch devices at the phone sizes; the laptop and tablet sizes
      // run on the desktop project with a mouse.
      test.skip(
        phoneProject && !size.name.startsWith('phone'),
        'larger sizes run on the desktop project',
      );
      const touch = phoneProject;
      await page.setViewportSize({ width: size.width, height: size.height });
      const binder = await roomyBinder(page.request);
      const card = await placeAt(page.request, binder, 1, 0, 0);
      try {
        await open(page, binder, 2);

        // Content fits and the page is single.
        expect(await openPages(page)).toEqual(['Page 2']);
        await expect(page.locator('.binder-inside-cover')).toHaveCount(0);
        await expect(page.locator('.binder-page-focused')).toHaveCount(0);
        await expect(page.locator('.binder-page-indicator')).toHaveText(
          new RegExp(`^Page 2 / ${binder.pageCount}$`, 'u'),
        );
        await expectNoSidewaysScroll(page);

        // Page-turn controls are reachable, inside the viewport and touch-sized.
        const next = turn(page, 'Next page');
        await expect(next).toBeEnabled();
        await expectReachable(page, next, 'the next-page button', 44);
        await expectReachable(page, turn(page, 'Previous page'), 'the previous-page button', 44);
        const pager = page.locator('.binder-pager, .phone-page-stepper').locator('button:visible');
        for (const button of await pager.all())
          await expectReachable(
            page,
            button,
            `the pager button "${(await button.getAttribute('aria-label')) ?? (await button.textContent())}"`,
            44,
          );

        // Keyboard move: pick up, arrow, Enter drops on the focused pocket.
        const source = page.locator('[data-pocket="1:0:0"]');
        await source.focus();
        await page.keyboard.press('m');
        await expect(page.locator('.binder-banner-accent')).toContainText('Moving');
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('Enter');
        await expect(page.locator('p.sr-only[role="status"]')).toHaveText(
          'Moved to page 2, row 2, pocket 2.',
        );
        await expect.poll(() => slotCard(page.request, binder, 1, 1, 1)).toBe(card.id);
        expect(await slotCard(page.request, binder, 1, 0, 0)).not.toBe(card.id);

        // A turn with a pocket focused lands focus on the new page's first pocket.
        await page.locator('[data-pocket="1:1:1"]').focus();
        await page.keyboard.press('PageDown');
        await expect(page).toHaveURL(/[?&]page=3(&|$)/u);
        await expect.poll(() => focusedPocket(page)).toBe('2:0:0');
        expect(await openPages(page)).toEqual(['Page 3']);
        await page.keyboard.press('PageUp');
        await expect(page).toHaveURL(/[?&]page=2(&|$)/u);
        await expect.poll(() => focusedPocket(page)).toBe('1:0:0');
        await expectNoSidewaysScroll(page);

        // Drag the card to a neighbouring pocket.
        if (touch && !hasCdp(testInfo)) {
          // WebKit has no CDP, so a long-press touch drag can't be sent; the keyboard
          // move above still ran.
        } else {
          const from = page.locator('[data-pocket="1:1:1"]');
          const to = page.locator('[data-pocket="1:1:2"]');
          await from.scrollIntoViewIfNeeded();
          await expect(to).toBeVisible();
          if (touch) await dragWithTouch(page, from, to);
          else await dragWithMouse(page, from, to);
          await expect.poll(() => slotCard(page.request, binder, 1, 1, 2)).toBe(card.id);
          expect(await slotCard(page.request, binder, 1, 1, 1)).not.toBe(card.id);
        }

        // The action bar for a selected pocket stays on screen with touch-sized controls.
        const holder = await slotCard(page.request, binder, 1, 1, 2);
        const selectedAt = holder === card.id ? '1:1:2' : '1:1:1';
        await press(page.locator(`[data-pocket="${selectedAt}"]`), touch);
        // Desktop draws a bar under the pages; a phone opens the same actions in a sheet.
        const actions = page.locator('.pocket-actions, [role="dialog"]').first();
        await expect(actions).toBeVisible();
        const buttons = actions.locator('button:visible');
        expect(await buttons.count()).toBeGreaterThan(0);
        for (const button of await buttons.all())
          await expectReachable(page, button, 'an action-bar button', 44);
        await expectNoSidewaysScroll(page);
        await expectReachable(page, actions, 'the action bar', 0);
      } finally {
        await takeBack(page.request, binder, card);
      }
    });
});

import { z } from 'zod';
import { expect, test } from './support/fixtures';
import { expectLayoutSound } from './support/layout';
import { binderPage } from './support/api';

const createdBinderSchema = z.object({
  binder: z.object({
    version: z.object({ id: z.string(), binderId: z.string(), revision: z.number() }),
  }),
});

for (const viewport of [
  { width: 390, height: 844 },
  { width: 844, height: 390 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1440, height: 900 },
]) {
  test(`copies a target to the next page at ${viewport.width}×${viewport.height}`, async ({
    page,
  }, info) => {
    test.skip(info.project.name !== 'desktop', 'The desktop project runs all five viewport sizes');
    await page.setViewportSize(viewport);
    const created = await page.request.post('/api/binders', {
      data: {
        name: `Pocket copy ${viewport.width}×${viewport.height}`,
        layout: { kind: '3x3', rows: 3, columns: 3 },
        capacity: 18,
      },
    });
    expect(created.ok()).toBe(true);
    const {
      binder: { version },
    } = createdBinderSchema.parse(await created.json());
    const seeded = await page.request.post(`/api/binders/versions/${version.id}/entries/insert`, {
      data: {
        at: { page: 0, row: 0, column: 0 },
        entries: [{ kind: 'pokemon', pokemonNumber: 7 }],
        expectedRevision: version.revision,
      },
    });
    expect(seeded.ok()).toBe(true);
    const firstPage = await binderPage(page.request, version.id, 0);
    const destinationSeeded = await page.request.post(
      `/api/binders/versions/${version.id}/entries/insert`,
      {
        data: {
          at: { page: 1, row: 0, column: 0 },
          entries: [{ kind: 'pokemon', pokemonNumber: 25 }],
          expectedRevision: firstPage.version.revision,
        },
      },
    );
    expect(destinationSeeded.ok()).toBe(true);

    await page.goto(`/binders/${version.binderId}`);
    const source = page.locator('[data-pocket="0:0:0"]');
    await source.click();
    const copy = page.getByRole('button', { name: 'Copy', exact: true });
    await copy.scrollIntoViewIfNeeded();
    await expect(copy).toBeInViewport();
    await expectLayoutSound(page, 'Copy action');
    if (viewport.width >= 768) {
      await page.keyboard.press('Meta+c');
      await expect(
        page.locator('.toast').filter({ hasText: 'Pocket target copied.' }),
      ).toBeVisible();
      await page.keyboard.press('Escape');
    } else {
      await copy.click();
    }

    const turn = page.getByRole('button', { name: 'Next page', exact: true }).first();
    await turn.click();
    await expect(page).toHaveURL(/[?&]page=2(?:&|$)/u);
    const destination = page.locator('[data-pocket="1:0:0"]');
    await destination.click();
    const paste = page.getByRole('button', { name: 'Paste target', exact: true });
    await paste.scrollIntoViewIfNeeded();
    await expect(paste).toBeInViewport();
    await expectLayoutSound(page, 'Paste target action');
    if (viewport.width >= 768) await page.keyboard.press('Meta+v');
    else await paste.click();

    await expect(destination).toHaveAccessibleName(/Squirtle/u);
    const window = await binderPage(page.request, version.id, 1);
    expect(window.pages[0]?.slots[0]).toMatchObject({
      entryKind: 'pokemon',
      pokemonNumber: 7,
      assignedCardId: null,
    });
  });
}

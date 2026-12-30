import { expect, test } from './support/fixtures';
import { expectLayoutSound } from './support/layout';
import { binderPage, cardDetail } from './support/api';
import { z } from 'zod';

const createdBinder = z.object({
  binder: z.object({ version: z.object({ id: z.string(), revision: z.number() }) }),
});
const createdCard = z.object({ id: z.string() });

for (const viewport of [
  { width: 390, height: 844 },
  { width: 844, height: 390 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1440, height: 900 },
]) {
  test(`receives and cancels pre-counted orders at ${viewport.width}×${viewport.height}`, async ({
    page,
  }, info) => {
    test.skip(info.project.name !== 'desktop', 'The desktop project runs all five viewport sizes');
    await page.setViewportSize(viewport);
    const name = `Order QA ${viewport.width} ${Date.now()}`;
    const binder = await page.request.post('/api/binders', {
      data: { name, layout: { kind: '2x2', rows: 2, columns: 2 } },
    });
    expect(binder.ok()).toBe(true);
    const {
      binder: { version },
    } = createdBinder.parse(await binder.json());
    const base = `/api/binders/versions/${version.id}`;
    const printingIds: string[] = [];
    let revision = version.revision;
    for (const [column, label] of ['Receive', 'Cancel'].entries()) {
      const custom = await page.request.post('/api/catalogue/custom', {
        data: {
          name: `${name} ${label}`,
          language: 'en',
          category: 'special',
          setId: 'custom',
          setName: 'Custom cards',
          number: 'custom',
        },
      });
      expect(custom.ok()).toBe(true);
      const { id: cardId } = createdCard.parse(await custom.json());
      printingIds.push(cardId);
      const at = { page: 0, row: 0, column };
      const place = await page.request.put(`${base}/slot`, {
        data: {
          ...at,
          cardId,
          expectedRevision: revision,
          copyChoice: { action: 'add', expectedCollectionRevision: 0 },
        },
      });
      expect(place.ok()).toBe(true);
      revision = createdBinder.parse(await place.json()).binder.version.revision;
      const order = await page.request.put(`${base}/order`, {
        data: { at, cardId, status: 'ordered', expectedRevision: revision },
      });
      expect(order.ok()).toBe(true);
      revision = createdBinder.parse(await order.json()).binder.version.revision;
    }

    await page.goto('/missing');
    const more = page.getByRole('button', { name: 'More navigation' });
    if (await more.isVisible()) await more.click();
    await page.getByRole('link', { name: 'Ordered', exact: true }).click();
    await page.getByRole('searchbox', { name: 'Search' }).fill(name);
    const receiveRow = page.getByRole('listitem').filter({ hasText: `${name} Receive` });
    const cancelRow = page.getByRole('listitem').filter({ hasText: `${name} Cancel` });
    const receive = receiveRow.getByRole('button', { name: 'Mark received' });
    const cancel = cancelRow.getByRole('button', { name: 'Cancel order', exact: true });
    await cancel.scrollIntoViewIfNeeded();
    await expect(cancel).toBeInViewport();
    await expectLayoutSound(page, 'Ordered actions');

    await cancel.click();
    const confirm = page.getByRole('dialog');
    await expect(confirm).toContainText('This will remove one copy from your collection');
    await expectLayoutSound(page, 'Cancel order confirmation');
    await confirm.getByRole('button', { name: 'No, keep order' }).click();
    await expect(cancelRow).toBeVisible();
    await cancel.click();
    await confirm.getByRole('button', { name: 'Yes, cancel order' }).click();
    await expect(cancelRow).toHaveCount(0);
    await receive.click();
    await expect(receiveRow).toHaveCount(0);

    const [receivedId, cancelledId] = printingIds;
    if (!receivedId || !cancelledId) throw new Error('Missing test cards');
    const receivedCard = await cardDetail(page.request, receivedId);
    const cancelledCard = await cardDetail(page.request, cancelledId);
    expect(receivedCard.collection?.quantity).toBe(1);
    expect(cancelledCard.collection?.quantity ?? 0).toBe(0);

    const slots = (await binderPage(page.request, version.id, 0)).pages[0]?.slots;
    expect(slots?.[0]).toMatchObject({ assignedCardId: printingIds[0], orderedCardId: null });
    expect(slots?.[1]).toMatchObject({
      cardId: printingIds[1],
      assignedCardId: null,
      orderedCardId: null,
    });
  });
}

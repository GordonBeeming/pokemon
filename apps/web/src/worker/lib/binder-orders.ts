import {
  binderOrdersResultSchema,
  GALLERY_PAGE_SIZE,
  type CatalogueCardView,
} from '@pokedex/shared';
import { resolveCatalogueCards } from './catalogue';
import { encodeSlotId } from './db';

export async function listBinderOrders(db: D1Database, ownerId: string, q: string, offset: number) {
  const { results } = await db
    .prepare(
      `SELECT b.id AS binderId, b.name AS binderName, v.id AS versionId, v.revision,
      p.id AS pageId, p.position AS page, s.row_index AS row, s.column_index AS column,
      s.ordered_card_id AS cardId, s.ordered_add_copy AS addCopy
    FROM binders b
    JOIN binder_versions v ON v.id = b.active_version_id AND v.status = 'active'
    JOIN binder_pages p ON p.binder_version_id = v.id
    JOIN binder_slots s ON s.binder_page_id = p.id
    LEFT JOIN catalogue_cards c ON c.id = s.ordered_card_id AND (c.owner_id IS NULL OR c.owner_id = ?1)
    WHERE b.owner_id = ?1 AND s.ordered_card_id IS NOT NULL
      AND (?2 = '' OR instr(lower(COALESCE(c.name, '') || ' ' || COALESCE(c.set_name, '') || ' ' ||
        COALESCE(c.number, '') || ' ' || b.name), lower(?2)) > 0)
    ORDER BY s.ordered_at DESC, b.id, p.position, s.row_index, s.column_index
    LIMIT ?3 OFFSET ?4`,
    )
    .bind(ownerId, q, GALLERY_PAGE_SIZE + 1, offset)
    .all<{
      binderId: string;
      binderName: string;
      versionId: string;
      revision: number;
      pageId: string;
      page: number;
      row: number;
      column: number;
      cardId: string;
      addCopy: number;
    }>();
  const rows = results.slice(0, GALLERY_PAGE_SIZE);
  const ids = [...new Set(rows.map(({ cardId }) => cardId))];
  const cards = new Map<string, CatalogueCardView>(
    (await resolveCatalogueCards(db, ownerId, ids, true)).map((card) => [card.id, card]),
  );
  return binderOrdersResultSchema.parse({
    orders: rows.map(({ pageId, addCopy, ...order }) => ({
      ...order,
      slotId: encodeSlotId(pageId, order.row, order.column),
      hasOwnedCopy: addCopy === 0,
      card: cards.get(order.cardId) ?? null,
    })),
    nextOffset: results.length > GALLERY_PAGE_SIZE ? offset + GALLERY_PAGE_SIZE : null,
  });
}

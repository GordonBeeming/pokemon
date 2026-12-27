import { describe, expect, it, vi } from 'vitest';
import { cardIdSchema } from '@pokedex/shared';
import { DatabaseSync } from 'node:sqlite';
import {
  BinderDomainError,
  activeBinderShortages,
  activateBinderVersion,
  addBinderPage,
  addCardsToBinderVersion,
  arrangeBinderVersion,
  cloneBinderVersion,
  compactRemoveBinderEntry,
  createBinder,
  deleteBinder,
  listBinders,
  deleteBinderPage,
  getBinderVersion,
  getBinderBookmarks,
  setBinderBookmark,
  getBinderInsertDestinations,
  getBinderVersionShortages,
  getBinderAssignmentCandidates,
  getBinderPlannerSummary,
  insertBinderEntries,
  insertFullPokedex,
  previewFullPokedexInsert,
  moveBinderEntryByOffset,
  reflowBinderEntries,
  reserveBinderPage,
  reorderBinderPages,
  resizeBinderCapacity,
  setBinderEntryAssignment,
  setBinderEntryPageBreak,
  setBinderSlot,
  swapBinderSlots,
} from './binders';
import { setCollectionState } from './collection';
import { applyAllMigrations, sqliteD1 } from './d1-test-helper';

function setup() {
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  applyAllMigrations(database);
  database.exec(`
    INSERT INTO users (id, label, created_at) VALUES ('owner', 'Owner', 1);
    INSERT INTO catalogue_cards
      (id,name,language,category,set_id,set_name,number,pokedex_number,created_at,updated_at)
    VALUES
      ('bulba','Bulbasaur','en','pokemon','base','Base','1',1,1,1),
      ('ivy','Ivysaur','en','pokemon','base','Base','2',2,1,1),
      ('trainer','Professor','en','trainer','base','Base','3',NULL,1,1);
    INSERT INTO collection_cards (owner_id,card_id,quantity,notes,revision,updated_at)
    VALUES ('owner','bulba',2,NULL,1,1), ('owner','ivy',1,NULL,1,1);
  `);
  return { database, db: sqliteD1(database) };
}

describe('binder row-major reflow', () => {
  it('keeps a page break aligned after an anchored reservation', () => {
    const slots = reflowBinderEntries(
      12,
      4,
      [
        { entry: { kind: 'reserved', label: 'anchor' }, originalIndex: 4 },
        ...Array.from({ length: 4 }, (_, index) => ({
          entry: { kind: 'pokemon' as const, pokemonNumber: index + 1, startsNewPage: false },
        })),
        { entry: { kind: 'pokemon', pokemonNumber: 1, startsNewPage: true } },
      ],
      { anchorReservations: true },
    );
    expect(slots[4]?.entry.kind).toBe('reserved');
    expect(slots[8]?.entry).toMatchObject({ kind: 'pokemon', startsNewPage: true });
  });

  it('generates page-break padding without losing an assigned printing', () => {
    const assignedCardId = cardIdSchema.parse('base1-001');
    const slots = reflowBinderEntries(8, 4, [
      { entry: { kind: 'pokemon', pokemonNumber: 1, startsNewPage: false } },
      {
        entry: { kind: 'exact-card', cardId: assignedCardId, startsNewPage: true },
        assignedCardId,
      },
    ]);
    expect(slots.slice(0, 5)).toEqual([
      { entry: { kind: 'pokemon', pokemonNumber: 1, startsNewPage: false } },
      null,
      null,
      null,
      {
        entry: { kind: 'exact-card', cardId: assignedCardId, startsNewPage: true },
        assignedCardId,
      },
    ]);
  });

  it('returns structured capacity details instead of growing', () => {
    try {
      reflowBinderEntries(
        4,
        4,
        Array.from({ length: 5 }, (_unused, index) => ({
          entry: { kind: 'pokemon' as const, pokemonNumber: index + 1, startsNewPage: false },
        })),
      );
      throw new Error('expected capacity failure');
    } catch (error) {
      expect(error).toBeInstanceOf(BinderDomainError);
      expect(error).toMatchObject({
        code: 'binder_capacity_exceeded',
        details: {
          currentCapacity: 4,
          requiredCapacity: 5,
          additionalPockets: 1,
          pageIncrement: 4,
        },
      });
    }
  });
});

describe('binder D1 domain', () => {
  it('summarizes planner usage and previews full Pokedex reflow without mutation', async () => {
    const { database, db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Planner',
      { kind: '3x3', rows: 3, columns: 3 },
      18,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [
        { kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false },
        { kind: 'reserved', label: 'Sleeve' },
        { kind: 'pokemon', pokemonNumber: 2, startsNewPage: true },
      ],
      created.version.revision,
    );
    const summary = await getBinderPlannerSummary(db, 'owner', created.version.id);
    expect(summary).toMatchObject({
      revision: inserted.version.revision,
      targets: 2,
      placed: 0,
      reservedSleeves: 1,
      reservedPages: 0,
      generatedPadding: 7,
      available: 8,
      capacity: 18,
      pageSize: 9,
    });
    expect(summary.pageIds).toHaveLength(2);
    const before = database
      .prepare('SELECT revision FROM binder_versions WHERE id=?1')
      .get(created.version.id);
    const preview = await previewFullPokedexInsert(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      true,
      inserted.version.revision,
    );
    expect(preview.currentCapacity).toBe(18);
    expect(preview.requiredCapacity).toBeGreaterThan(18);
    expect(preview.requiredCapacity).toBe(preview.currentCapacity + preview.additionalPockets);
    expect(preview.pageIncrement).toBe(9);
    expect(preview.generatedPadding).toBeGreaterThan(0);
    expect(
      database.prepare('SELECT revision FROM binder_versions WHERE id=?1').get(created.version.id),
    ).toEqual(before);
    await expect(
      previewFullPokedexInsert(
        db,
        'owner',
        created.version.id,
        { page: 0, row: 0, column: 0 },
        false,
        inserted.version.revision - 1,
      ),
    ).rejects.toMatchObject({ code: 'binder_revision_conflict' });
    await expect(
      getBinderPlannerSummary(db, 'other-owner', created.version.id),
    ).rejects.toMatchObject({ code: 'binder_version_not_found' });
  });

  it('supports 1,200 slots and the 120,000-slot hard boundary', async () => {
    const { db } = setup();
    const medium = await createBinder(
      db,
      'owner',
      '1200',
      { kind: 'custom', rows: 20, columns: 20 },
      1200,
    );
    expect(medium.version).toMatchObject({ capacity: 1200, pageCount: 3 });
    const mediumStarted = performance.now();
    await insertBinderEntries(
      db,
      'owner',
      medium.version.id,
      { page: 2, row: 19, column: 19 },
      [{ kind: 'pokemon', pokemonNumber: 1, startsNewPage: false }],
      medium.version.revision,
    );
    const mediumMs = performance.now() - mediumStarted;
    const maximum = await createBinder(
      db,
      'owner',
      'Maximum',
      { kind: 'custom', rows: 20, columns: 20 },
      120000,
    );
    expect(maximum.version).toMatchObject({ capacity: 120000, pageCount: 300 });
    const maximumStarted = performance.now();
    const maximumInserted = await insertBinderEntries(
      db,
      'owner',
      maximum.version.id,
      { page: 299, row: 19, column: 19 },
      [{ kind: 'pokemon', pokemonNumber: 1, startsNewPage: false }],
      maximum.version.revision,
    );
    const maximumReserved = await reserveBinderPage(
      db,
      'owner',
      maximum.version.id,
      0,
      true,
      'Reserved',
      maximumInserted.version.revision,
    );
    expect(maximumReserved.version.revision).toBe(maximumInserted.version.revision + 1);
    const maximumMs = performance.now() - maximumStarted;
    expect(Number.isFinite(mediumMs)).toBe(true);
    expect(Number.isFinite(maximumMs)).toBe(true);
    console.info(
      `binder suffix mutation timing: 1200=${mediumMs.toFixed(1)}ms 120000=${maximumMs.toFixed(1)}ms`,
    );
    await expect(
      createBinder(db, 'owner', 'Too large', { kind: 'custom', rows: 20, columns: 20 }, 120400),
    ).rejects.toMatchObject({ code: 'binder_page_limit_reached' });
  }, 15_000);

  it('bounds a one-entry mutation in a 2,700-slot binder', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      '2700',
      { kind: '3x3', rows: 3, columns: 3 },
      2700,
    );
    const started = performance.now();
    await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 299, row: 2, column: 2 },
      [{ kind: 'pokemon', pokemonNumber: 1, startsNewPage: false }],
      created.version.revision,
    );
    const durationMs = performance.now() - started;
    console.info(`binder suffix mutation timing: 2700=${durationMs.toFixed(1)}ms`);
    expect(durationMs).toBeLessThan(2_000);
  });

  it('preserves prefix gaps and rejects compact removal from an empty pocket', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Sparse',
      { kind: '2x2', rows: 2, columns: 2 },
      8,
    );
    const first = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [{ kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false }],
      created.version.revision,
    );
    const sparse = await swapBinderSlots(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      { page: 1, row: 0, column: 0 },
      first.version.revision,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 1, column: 0 },
      [{ kind: 'pokemon', pokemonNumber: 2, startsNewPage: false }],
      sparse.version.revision,
    );
    await expect(
      setBinderEntryPageBreak(
        db,
        'owner',
        created.version.id,
        { page: 0, row: 0, column: 0 },
        true,
        inserted.version.revision,
      ),
    ).rejects.toMatchObject({ code: 'binder_slot_not_found' });
    const pages = await getBinderVersion(db, 'owner', created.version.id, 0, 2);
    expect(pages.pages[0]?.slots[0]).toMatchObject({ entryKind: 'empty' });
    expect(pages.pages[0]?.slots[3]).toMatchObject({ entryKind: 'empty' });
    expect(pages.pages[1]?.slots[0]).toMatchObject({ cardId: 'bulba' });
    await expect(
      compactRemoveBinderEntry(
        db,
        'owner',
        created.version.id,
        { page: 0, row: 0, column: 0 },
        inserted.version.revision,
      ),
    ).rejects.toMatchObject({ code: 'binder_slot_not_found' });
  });

  it('allocates one owned copy jointly across exact and Pokemon targets', async () => {
    const { database, db } = setup();
    database.exec(
      "UPDATE collection_cards SET quantity = 1 WHERE owner_id = 'owner' AND card_id = 'bulba'",
    );
    const created = await createBinder(
      db,
      'owner',
      'Joint',
      { kind: '2x2', rows: 2, columns: 2 },
      4,
    );
    await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [
        { kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false },
        { kind: 'pokemon', pokemonNumber: 1, startsNewPage: false },
      ],
      created.version.revision,
    );
    const shortages = await getBinderVersionShortages(db, 'owner', created.version.id);
    expect(shortages.readyToPlace).toEqual({ exactTargets: 1, pokemonTargets: 0 });
    expect(shortages.pokemonShortages).toEqual([
      expect.objectContaining({ pokemonNumber: 1, available: 0, missing: 1 }),
    ]);
    const other = await createBinder(
      db,
      'owner',
      'Other active',
      { kind: '2x2', rows: 2, columns: 2 },
      4,
    );
    await insertBinderEntries(
      db,
      'owner',
      other.version.id,
      { page: 0, row: 0, column: 0 },
      [{ kind: 'pokemon', pokemonNumber: 1, startsNewPage: false }],
      other.version.revision,
    );
    const dashboard = await activeBinderShortages(db, 'owner');
    expect(dashboard.pokemonShortages).toEqual([
      expect.objectContaining({ pokemonNumber: 1, required: 2, available: 0, missing: 2 }),
    ]);
  });

  it('backfills legacy projections and enforces storage combinations', () => {
    const { database } = setup();
    database.exec(`
      INSERT INTO binders (id,owner_id,name,created_at,updated_at)
      VALUES ('legacy-binder','owner','Legacy',1,1);
      INSERT INTO binder_versions
        (id,binder_id,version_number,status,layout_kind,rows,columns,created_at,revision)
      VALUES ('legacy-version','legacy-binder',1,'active','2x2',2,2,1,1);
      INSERT INTO binder_pages (id,binder_version_id,position)
      VALUES ('legacy-page','legacy-version',0);
      INSERT INTO binder_slots (binder_page_id,row_index,column_index,card_id)
      VALUES ('legacy-page',0,0,'bulba');
    `);
    expect(
      database.prepare("SELECT capacity FROM binder_versions WHERE id = 'legacy-version'").get(),
    ).toEqual({ capacity: 4 });
    expect(
      database
        .prepare(
          "SELECT entry_kind, card_id, assigned_card_id FROM binder_slots WHERE binder_page_id = 'legacy-page'",
        )
        .get(),
    ).toEqual({ entry_kind: 'exact-card', card_id: 'bulba', assigned_card_id: null });
    expect(() =>
      database.exec(
        "UPDATE binder_slots SET entry_kind='pokemon', card_id=NULL, pokemon_number=2, assigned_card_id='bulba' WHERE binder_page_id='legacy-page'",
      ),
    ).toThrow('binder_assignment_incompatible');
  });

  it('creates, grows, rejects occupied shrink, and safely shrinks whole pages', async () => {
    const { database, db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'National',
      { kind: '2x2', rows: 2, columns: 2 },
      8,
    );
    expect(created.version).toMatchObject({ capacity: 8, pageCount: 2 });
    const grown = await resizeBinderCapacity(
      db,
      'owner',
      created.version.id,
      12,
      created.version.revision,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      Array.from({ length: 9 }, () => ({
        kind: 'pokemon' as const,
        pokemonNumber: 1,
        startsNewPage: false,
      })),
      grown.version.revision,
    );
    await expect(
      resizeBinderCapacity(db, 'owner', created.version.id, 8, inserted.version.revision),
    ).rejects.toMatchObject({ code: 'binder_shrink_occupied' });
    const removed = await compactRemoveBinderEntry(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      inserted.version.revision,
    );
    const shrunk = await resizeBinderCapacity(
      db,
      'owner',
      created.version.id,
      8,
      removed.version.revision,
    );
    expect(shrunk.version).toMatchObject({ capacity: 8, pageCount: 2 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM binder_slots').get()).toEqual({
      count: 8,
    });
  });

  it('uses an exact advertised capacity with a partial final page', async () => {
    const { database, db } = setup();
    const created = await createBinder(
      db,
      'owner',
      '480-pocket binder',
      { kind: '3x3', rows: 3, columns: 3 },
      480,
    );
    expect(created.version).toMatchObject({ capacity: 480, pageCount: 54 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM binder_slots').get()).toEqual({
      count: 480,
    });
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM binder_slots slot JOIN binder_pages page
           ON page.id = slot.binder_page_id WHERE page.binder_version_id = ?1
             AND page.position = 53`,
        )
        .get(created.version.id),
    ).toEqual({ count: 3 });

    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 53, row: 0, column: 2 },
      [{ kind: 'pokemon', pokemonNumber: 1, startsNewPage: false }],
      created.version.revision,
    );
    expect(inserted).toMatchObject({ anchor: { page: 53, row: 0, column: 2 } });
    await expect(
      insertBinderEntries(
        db,
        'owner',
        created.version.id,
        { page: 53, row: 1, column: 0 },
        [{ kind: 'pokemon', pokemonNumber: 2, startsNewPage: false }],
        inserted.version.revision,
      ),
    ).rejects.toMatchObject({ code: 'binder_slot_out_of_bounds' });

    const grown = await resizeBinderCapacity(
      db,
      'owner',
      created.version.id,
      481,
      inserted.version.revision,
    );
    expect(grown.version).toMatchObject({ capacity: 481, pageCount: 54 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM binder_slots').get()).toEqual({
      count: 481,
    });
    const restored = await resizeBinderCapacity(
      db,
      'owner',
      created.version.id,
      480,
      grown.version.revision,
    );
    expect(restored.version).toMatchObject({ capacity: 480, pageCount: 54 });
    await expect(
      resizeBinderCapacity(db, 'owner', created.version.id, 479, restored.version.revision),
    ).rejects.toMatchObject({ code: 'binder_shrink_occupied' });
  });

  it('keeps the partial page last when pages are added, reordered, or removed', async () => {
    const { database, db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Partial pages',
      { kind: '2x2', rows: 2, columns: 2 },
      10,
    );
    const initial = await getBinderVersion(db, 'owner', created.version.id, 0, 4);
    expect(initial.pages.map((page) => page.slots.length)).toEqual([4, 4, 2]);
    await expect(
      reorderBinderPages(
        db,
        'owner',
        created.version.id,
        [initial.pages[2]!.id, initial.pages[0]!.id, initial.pages[1]!.id],
        created.version.revision,
      ),
    ).rejects.toMatchObject({ code: 'binder_page_order_invalid' });

    const added = await addBinderPage(db, 'owner', created.version.id, created.version.revision);
    expect(added.version).toMatchObject({ capacity: 14, pageCount: 4 });
    expect(
      database
        .prepare(
          `SELECT page.position, COUNT(slot.binder_page_id) AS slots
           FROM binder_pages page LEFT JOIN binder_slots slot ON slot.binder_page_id = page.id
           WHERE page.binder_version_id = ?1 GROUP BY page.id ORDER BY page.position`,
        )
        .all(created.version.id),
    ).toEqual([
      { position: 0, slots: 4 },
      { position: 1, slots: 4 },
      { position: 2, slots: 4 },
      { position: 3, slots: 2 },
    ]);

    const lastPage = await getBinderVersion(db, 'owner', created.version.id, 3, 1);
    const removed = await deleteBinderPage(
      db,
      'owner',
      created.version.id,
      lastPage.pages[0]!.id,
      added.version.revision,
    );
    expect(removed.version).toMatchObject({ capacity: 12, pageCount: 3 });
  });

  it('removes a page of unfilled targets only with the matching confirmation count', async () => {
    const { db, database } = setup();
    const { version } = await createBinder(
      db,
      'owner',
      'Remove placeholders',
      { kind: '3x3', rows: 3, columns: 3 },
      27,
    );
    const before = await getBinderVersion(db, 'owner', version.id, 0, 3);
    const pageId = before.pages[1]!.id;
    database
      .prepare(
        "UPDATE binder_slots SET entry_kind = 'exact-card', card_id = 'bulba', starts_new_page = 1 WHERE binder_page_id = ? AND row_index = 0 AND column_index = 0",
      )
      .run(pageId);
    database
      .prepare(
        "INSERT INTO catalogue_sets (set_id, language, set_name, updated_at) VALUES ('base', 'en', 'Base', 1)",
      )
      .run();
    for (const [i, target] of [
      "set_id = 'base', set_language = 'en'",
      "group_kind = 'illustrator', group_key = 'artist'",
      "group_kind = 'trainer', group_key = 'trainer'",
      "energy_group = 'grass'",
    ].entries()) {
      database
        .prepare(
          `UPDATE binder_slots SET entry_kind = 'reserved', ${target}
                  WHERE binder_page_id = ? AND row_index * 3 + column_index = ?`,
        )
        .run(pageId, i + 1);
    }
    const remove = (count?: number) =>
      deleteBinderPage(db, 'owner', version.id, pageId, version.revision, count);
    await expect(remove()).rejects.toMatchObject({ code: 'binder_shrink_occupied' });
    await expect(remove(4)).rejects.toMatchObject({ code: 'binder_revision_conflict' });

    const placed = database.prepare(
      'UPDATE binder_slots SET assigned_card_id = ? WHERE binder_page_id = ? AND row_index = 0 AND column_index = 0',
    );
    placed.run('bulba', pageId);
    await expect(remove(5)).rejects.toMatchObject({ code: 'binder_shrink_occupied' });
    placed.run(null, pageId);
    const ordered = database.prepare(
      'UPDATE binder_slots SET ordered_card_id = ?, ordered_at = ? WHERE binder_page_id = ? AND row_index = 0 AND column_index = 0',
    );
    ordered.run('bulba', 1, pageId);
    await expect(remove(5)).rejects.toMatchObject({ code: 'binder_shrink_occupied' });
    ordered.run(null, null, pageId);
    const reserved = database.prepare(
      'UPDATE binder_slots SET entry_kind = ? WHERE binder_page_id = ? AND row_index = 2 AND column_index = 2',
    );
    reserved.run('reserved', pageId);
    await expect(remove(5)).rejects.toMatchObject({ code: 'binder_shrink_occupied' });
    reserved.run('empty', pageId);

    // Simulate the state a restore can commit after preflight, at the same revision.
    const batch = db.batch.bind(db);
    vi.spyOn(db, 'batch').mockImplementationOnce((statements) => {
      placed.run('bulba', pageId);
      return batch(statements);
    });
    await expect(remove(5)).rejects.toMatchObject({ code: 'binder_shrink_occupied' });
    const restored = await getBinderVersion(db, 'owner', version.id, 1, 1);
    expect(restored.version.revision).toBe(version.revision);
    expect(restored.pages[0]?.id).toBe(pageId);
    expect(restored.pages[0]?.slots[0]?.assignedCardId).toBe('bulba');
    placed.run(null, pageId);

    const removed = await remove(5);
    expect(removed.version).toMatchObject({ capacity: 18, pageCount: 2 });
    const after = await getBinderVersion(db, 'owner', version.id, 0, 2);
    expect(after.pages.map((page) => page.id)).toEqual([before.pages[0]!.id, before.pages[2]!.id]);
  });

  it('finds matching targets across pages and appends after the last used sleeve, leaving earlier gaps intact', async () => {
    const { db, database } = setup();
    database.exec(
      "INSERT INTO catalogue_cards (id,name,language,category,set_id,set_name,number,pokedex_number,created_at,updated_at) VALUES ('bulba-alt','Bulbasaur alternate','en','pokemon','base','Base','10',1,1,1)",
    );
    const created = await createBinder(
      db,
      'owner',
      'Destinations',
      { kind: '2x2', rows: 2, columns: 2 },
      16,
    );
    const first = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [
        { kind: 'pokemon', pokemonNumber: 1, startsNewPage: false },
        { kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false },
      ],
      created.version.revision,
    );
    const later = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 2, row: 0, column: 1 },
      [
        { kind: 'pokemon', pokemonNumber: 1, startsNewPage: false },
        { kind: 'reserved', label: 'Keep this gap' },
      ],
      first.version.revision,
    );
    const result = await getBinderInsertDestinations(db, 'owner', created.version.id, 'bulba-alt');
    expect(result).toMatchObject({
      revision: later.version.revision,
      matchCount: 3,
      capacity: 16,
      requiredCapacity: 16,
      appendAt: { page: 2, row: 1, column: 1 },
    });
    expect(result.matches.map(({ page, row, column }) => ({ page, row, column }))).toEqual([
      { page: 0, row: 0, column: 0 },
      { page: 0, row: 0, column: 1 },
      { page: 2, row: 0, column: 1 },
    ]);
    await setBinderSlot(db, 'owner', created.version.id, 0, 1, 0, 'ivy', later.version.revision);
    await expect(
      setBinderSlot(db, 'owner', created.version.id, 2, 1, 1, 'bulba-alt', result.revision),
    ).rejects.toMatchObject({ code: 'binder_revision_conflict' });
    await expect(
      getBinderInsertDestinations(db, 'other', created.version.id, 'bulba'),
    ).rejects.toMatchObject({ code: 'binder_version_not_found' });
    await expect(
      getBinderInsertDestinations(db, 'owner', created.version.id, 'missing'),
    ).rejects.toMatchObject({ code: 'card_not_found' });
  });

  it('reports the binder growth ceiling when its final page is full', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Maximum',
      { kind: '2x2', rows: 2, columns: 2 },
      1200,
    );
    await setBinderSlot(
      db,
      'owner',
      created.version.id,
      299,
      1,
      1,
      'bulba',
      created.version.revision,
    );
    expect(await getBinderInsertDestinations(db, 'owner', created.version.id, 'ivy')).toMatchObject(
      { appendAt: null, capacity: 1200, requiredCapacity: 1201, maxCapacity: 1200 },
    );
  });

  it('requires trailing capacity even when earlier sleeves are empty, including a reserved partial final page', async () => {
    const { db } = setup();
    const fullTail = await createBinder(
      db,
      'owner',
      'Tail',
      { kind: '2x2', rows: 2, columns: 2 },
      8,
    );
    await setBinderSlot(
      db,
      'owner',
      fullTail.version.id,
      1,
      1,
      1,
      'bulba',
      fullTail.version.revision,
    );
    expect(
      await getBinderInsertDestinations(db, 'owner', fullTail.version.id, 'bulba'),
    ).toMatchObject({ appendAt: null, requiredCapacity: 9, matchCount: 1 });
    const reservedTail = await createBinder(
      db,
      'owner',
      'Reserved tail',
      { kind: '2x2', rows: 2, columns: 2 },
      6,
    );
    await reserveBinderPage(
      db,
      'owner',
      reservedTail.version.id,
      1,
      true,
      'Trades',
      reservedTail.version.revision,
    );
    expect(await getBinderInsertDestinations(db, 'owner', reservedTail.version.id)).toMatchObject({
      appendAt: null,
      requiredCapacity: 9,
      matches: [],
    });
  });

  it('preserves the page break when replacing a target and clears it when leaving a gap', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Replace',
      { kind: '2x2', rows: 2, columns: 2 },
      8,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [
        { kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: true },
        { kind: 'pokemon', pokemonNumber: 2, startsNewPage: false },
      ],
      created.version.revision,
    );
    const assigned = await setBinderEntryAssignment(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      'bulba',
      inserted.version.revision,
    );
    const retained = await setBinderSlot(
      db,
      'owner',
      created.version.id,
      0,
      0,
      0,
      'bulba',
      assigned.version.revision,
    );
    expect(retained.pages[0]?.slots[0]).toMatchObject({
      cardId: 'bulba',
      assignedCardId: 'bulba',
      startsNewPage: true,
    });
    const replaced = await setBinderSlot(
      db,
      'owner',
      created.version.id,
      0,
      0,
      0,
      'ivy',
      retained.version.revision,
    );
    expect(replaced.pages[0]?.slots[0]).toMatchObject({ cardId: 'ivy', startsNewPage: true });
    expect(replaced.pages[0]?.slots[1]).toMatchObject({ pokemonNumber: 2 });
    const removed = await setBinderSlot(
      db,
      'owner',
      created.version.id,
      0,
      0,
      0,
      null,
      replaced.version.revision,
    );
    expect(removed.pages[0]?.slots[0]).toMatchObject({ entryKind: 'empty', startsNewPage: false });
    expect(removed.pages[0]?.slots[1]).toMatchObject({ pokemonNumber: 2 });
  });

  it('explains when a backward shift is cancelled by a page break without saving changes', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Break',
      { kind: '2x2', rows: 2, columns: 2 },
      8,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 1, row: 0, column: 0 },
      [
        { kind: 'pokemon', pokemonNumber: 1, startsNewPage: true },
        { kind: 'pokemon', pokemonNumber: 2, startsNewPage: false },
      ],
      created.version.revision,
    );
    await expect(
      moveBinderEntryByOffset(
        db,
        'owner',
        created.version.id,
        { page: 1, row: 0, column: 0 },
        -1,
        inserted.version.revision,
      ),
    ).rejects.toMatchObject({ code: 'binder_shift_page_break' });
    expect((await getBinderVersion(db, 'owner', created.version.id)).version.revision).toBe(
      inserted.version.revision,
    );
  });

  it('deletes only the confirmed owner binder and preserves collection cards and other binders', async () => {
    const { db, database } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Remove me',
      { kind: '2x2', rows: 2, columns: 2 },
      8,
    );
    const kept = await createBinder(
      db,
      'owner',
      'Keep me',
      { kind: '2x2', rows: 2, columns: 2 },
      4,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [{ kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false }],
      created.version.revision,
    );
    const assigned = await setBinderEntryAssignment(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      'bulba',
      inserted.version.revision,
    );
    await activateBinderVersion(db, 'owner', created.version.id, assigned.version.revision);
    const collection = database.prepare('SELECT * FROM collection_cards ORDER BY card_id').all();
    const catalogue = database.prepare('SELECT * FROM catalogue_cards ORDER BY id').all();
    await expect(
      deleteBinder(db, 'someone-else', created.version.binderId, 'Remove me'),
    ).rejects.toMatchObject({ code: 'binder_not_found' });
    await expect(
      deleteBinder(db, 'owner', created.version.binderId, 'Wrong name'),
    ).rejects.toMatchObject({ code: 'binder_not_found' });
    expect(await listBinders(db, 'owner')).toHaveLength(2);
    await deleteBinder(db, 'owner', created.version.binderId, 'Remove me');
    expect((await listBinders(db, 'owner')).map((binder) => binder.id)).toEqual([
      kept.version.binderId,
    ]);
    expect(database.prepare('SELECT * FROM collection_cards ORDER BY card_id').all()).toEqual(
      collection,
    );
    expect(database.prepare('SELECT * FROM catalogue_cards ORDER BY id').all()).toEqual(catalogue);
    expect(
      database
        .prepare('SELECT COUNT(*) AS count FROM binder_versions WHERE binder_id = ?')
        .get(created.version.binderId),
    ).toEqual({ count: 0 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM binder_slots').get()).toEqual({
      count: 4,
    });
    expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('reflows insert, suffix shifts, remove, and a reserved middle page', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Plan',
      { kind: '2x2', rows: 2, columns: 2 },
      12,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [
        { kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false },
        { kind: 'pokemon', pokemonNumber: 2, startsNewPage: false },
      ],
      created.version.revision,
    );
    const assigned = await setBinderEntryAssignment(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      'bulba',
      inserted.version.revision,
    );
    const movedForward = await moveBinderEntryByOffset(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      5,
      assigned.version.revision,
    );
    const forwardPages = await getBinderVersion(db, 'owner', created.version.id, 0, 2);
    expect(forwardPages.pages[0]?.slots.every((slot) => slot.entryKind === 'empty')).toBe(true);
    expect(forwardPages.pages[1]?.slots[2]).toMatchObject({
      entryKind: 'pokemon',
      pokemonNumber: 2,
    });
    expect(forwardPages.pages[1]?.slots[1]).toMatchObject({
      entryKind: 'exact-card',
      cardId: 'bulba',
      assignedCardId: 'bulba',
    });
    const movedBackward = await moveBinderEntryByOffset(
      db,
      'owner',
      created.version.id,
      { page: 1, row: 0, column: 1 },
      -3,
      movedForward.version.revision,
    );
    const backwardPages = await getBinderVersion(db, 'owner', created.version.id, 0, 2);
    expect(backwardPages.pages[0]?.slots[2]).toMatchObject({
      entryKind: 'exact-card',
      cardId: 'bulba',
      assignedCardId: 'bulba',
    });
    expect(backwardPages.pages[1]?.slots[1]).toMatchObject({ entryKind: 'empty' });
    const reserved = await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      1,
      true,
      'Trades',
      movedBackward.version.revision,
    );
    const pages = await getBinderVersion(db, 'owner', created.version.id, 0, 3);
    expect(pages.pages[1]).toMatchObject({ kind: 'reserved', label: 'Trades' });
    expect(pages.pages[1]?.slots.every((slot) => slot.entryKind === 'empty')).toBe(true);
    const restored = await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      1,
      false,
      null,
      reserved.version.revision,
    );
    const removed = await compactRemoveBinderEntry(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 1, column: 0 },
      restored.version.revision,
    );
    expect(removed.version.revision).toBe(restored.version.revision + 1);
  });

  it('rejects shifts in a full binder without changing targets, assignments, or revision', async () => {
    const { database, db } = setup();
    database.exec(`
      INSERT INTO catalogue_cards
        (id,name,language,category,set_id,set_name,number,pokedex_number,created_at,updated_at)
      VALUES
        ('extra-0','Extra 0','en','pokemon','extra','Extra','0',10,1,1),
        ('extra-1','Extra 1','en','pokemon','extra','Extra','1',11,1,1),
        ('extra-2','Extra 2','en','pokemon','extra','Extra','2',12,1,1),
        ('extra-3','Extra 3','en','pokemon','extra','Extra','3',13,1,1),
        ('extra-4','Extra 4','en','pokemon','extra','Extra','4',14,1,1);
    `);
    const cardIds = [
      'ivy',
      'trainer',
      'extra-0',
      'bulba',
      'extra-1',
      'extra-2',
      'extra-3',
      'extra-4',
    ];
    const created = await createBinder(
      db,
      'owner',
      'Full move',
      { kind: '2x2', rows: 2, columns: 2 },
      8,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      cardIds.map((cardId) => ({
        kind: 'exact-card' as const,
        cardId: cardIdSchema.parse(cardId),
        startsNewPage: false,
      })),
      created.version.revision,
    );
    const assigned = await setBinderEntryAssignment(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 1, column: 1 },
      'bulba',
      inserted.version.revision,
    );
    const readPayloads = () =>
      database
        .prepare(
          `SELECT slot.card_id, slot.assigned_card_id
           FROM binder_slots slot JOIN binder_pages page ON page.id = slot.binder_page_id
           WHERE page.binder_version_id = ?1
           ORDER BY page.position, slot.row_index, slot.column_index`,
        )
        .all(created.version.id) as Array<{ card_id: string; assigned_card_id: string | null }>;
    const assertComplete = () => {
      const payloads = readPayloads();
      expect(payloads.map((row) => row.card_id).sort()).toEqual([...cardIds].sort());
      expect(payloads.filter((row) => row.assigned_card_id === 'bulba')).toHaveLength(1);
      expect(payloads).toHaveLength(8);
    };
    const before = readPayloads();
    await expect(
      moveBinderEntryByOffset(
        db,
        'owner',
        created.version.id,
        { page: 0, row: 1, column: 1 },
        3,
        assigned.version.revision,
      ),
    ).rejects.toMatchObject({
      code: 'binder_capacity_exceeded',
      details: {
        currentCapacity: 8,
        requiredCapacity: 11,
        additionalPockets: 3,
      },
    });
    await expect(
      moveBinderEntryByOffset(
        db,
        'owner',
        created.version.id,
        { page: 0, row: 1, column: 1 },
        -3,
        assigned.version.revision,
      ),
    ).rejects.toMatchObject({ code: 'binder_shift_occupied' });
    assertComplete();
    expect(readPayloads()).toEqual(before);
    const unchanged = await getBinderVersion(db, 'owner', created.version.id);
    expect(unchanged.version.revision).toBe(assigned.version.revision);
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM binder_slots slot
           JOIN binder_pages page ON page.id = slot.binder_page_id
           WHERE page.binder_version_id = ?1`,
        )
        .get(created.version.id),
    ).toEqual({ count: 8 });
  });

  it.each([1, 2, 5])(
    'shifts a suffix by %i and back, preserving gaps and order across a reserved page',
    async (offset) => {
      const { db } = setup();
      const created = await createBinder(
        db,
        'owner',
        'Shift',
        { kind: '2x2', rows: 2, columns: 2 },
        20,
      );
      const reserved = await reserveBinderPage(
        db,
        'owner',
        created.version.id,
        1,
        true,
        'Keep',
        created.version.revision,
      );
      const inserted = await insertBinderEntries(
        db,
        'owner',
        created.version.id,
        { page: 0, row: 0, column: 0 },
        [
          { kind: 'pokemon', pokemonNumber: 1, startsNewPage: false },
          { kind: 'pokemon', pokemonNumber: 2, startsNewPage: false },
          { kind: 'reserved', label: 'Spacer' },
          { kind: 'pokemon', pokemonNumber: 3, startsNewPage: false },
        ],
        reserved.version.revision,
      );
      const before = await getBinderVersion(db, 'owner', created.version.id, 0, 4);
      const shifted = await moveBinderEntryByOffset(
        db,
        'owner',
        created.version.id,
        { page: 0, row: 0, column: 1 },
        offset,
        inserted.version.revision,
      );
      const after = await getBinderVersion(db, 'owner', created.version.id, 0, 4);
      const slots = after.pages
        .filter((page) => page.kind !== 'reserved')
        .flatMap((page) => page.slots);
      expect(slots[0]).toMatchObject({ pokemonNumber: 1 });
      expect(slots.slice(1, 1 + offset).every((slot) => slot.entryKind === 'empty')).toBe(true);
      expect(slots[1 + offset]).toMatchObject({ pokemonNumber: 2 });
      expect(slots[2 + offset]).toMatchObject({ entryKind: 'reserved', label: 'Spacer' });
      expect(slots[3 + offset]).toMatchObject({ pokemonNumber: 3 });
      expect(after.pages.find((page) => page.id === before.pages[1]?.id)).toMatchObject({
        kind: 'reserved',
        label: 'Keep',
        position: 1 + Math.ceil(offset / 4),
      });
      if (!shifted.anchor) throw new Error('Missing shift anchor');
      await moveBinderEntryByOffset(
        db,
        'owner',
        created.version.id,
        shifted.anchor,
        -offset,
        shifted.version.revision,
      );
      const restoredPages = (await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages;
      expect(restoredPages[0]?.slots).toEqual(before.pages[0]?.slots);
      expect(restoredPages.find((page) => page.id === before.pages[1]?.id)?.kind).toBe('reserved');
    },
  );

  it('absorbs three single gaps into existing page-break padding instead of adding three pages', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Regions',
      { kind: '4x3', rows: 3, columns: 4 },
      60,
    );
    const reserved = await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      0,
      true,
      'Art',
      created.version.revision,
    );
    let result = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 1, row: 0, column: 0 },
      [
        ...Array.from({ length: 14 }, (_, i) => ({
          kind: 'pokemon' as const,
          pokemonNumber: i + 1,
          startsNewPage: false,
        })),
        { kind: 'pokemon', pokemonNumber: 152, startsNewPage: true },
        { kind: 'pokemon', pokemonNumber: 153, startsNewPage: false },
      ],
      reserved.version.revision,
    );
    for (const number of [4, 7, 10]) {
      const pages = (await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages;
      const page = pages.find((p) => p.slots.some((s) => s.pokemonNumber === number))!;
      const slot = page.slots.find((s) => s.pokemonNumber === number)!;
      result = await moveBinderEntryByOffset(
        db,
        'owner',
        created.version.id,
        { page: page.position, row: slot.row, column: slot.column },
        1,
        result.version.revision,
      );
      const next = (await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages;
      expect(next[3]?.slots[0]).toMatchObject({ pokemonNumber: 152, startsNewPage: true });
      expect(next[0]).toMatchObject({ kind: 'reserved', label: 'Art' });
    }
    const pages = (await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages;
    expect(pages[1]?.slots.map((slot) => slot.pokemonNumber)).toEqual([
      1,
      2,
      3,
      null,
      4,
      5,
      6,
      null,
      7,
      8,
      9,
      null,
    ]);
  });

  it('moves a whole divider only when its preceding section overflows, preserving later pages', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Sections',
      { kind: '2x2', rows: 2, columns: 2 },
      24,
    );
    const reserved = await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      1,
      true,
      'Johto',
      created.version.revision,
    );
    let result = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [1, 2, 3].map((pokemonNumber) => ({ kind: 'pokemon', pokemonNumber, startsNewPage: false })),
      reserved.version.revision,
    );
    result = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 2, row: 0, column: 0 },
      [{ kind: 'pokemon', pokemonNumber: 152, startsNewPage: true }],
      result.version.revision,
    );
    const before = (await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages;
    await setBinderBookmark(db, 'owner', created.version.id, {
      pageId: before[2]!.id,
      row: 0,
      column: 0,
      name: 'Chikorita',
    });
    result = await moveBinderEntryByOffset(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 1, column: 0 },
      1,
      result.version.revision,
    );
    expect((await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages[1]).toEqual(
      before[1],
    );
    result = await moveBinderEntryByOffset(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 1, column: 1 },
      1,
      result.version.revision,
    );
    const after = (await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages;
    expect(after[2]).toEqual({ ...before[1], position: 2 });
    expect(after[3]).toEqual({ ...before[2], position: 3 });
    expect(after[1]?.slots[0]).toMatchObject({ pokemonNumber: 3 });
    expect(result.version.capacity).toBe(24);
    expect(await getBinderBookmarks(db, 'owner', created.version.id)).toEqual([
      expect.objectContaining({
        kind: 'reserved-page',
        name: 'Johto',
        at: { page: 2, row: 0, column: 0 },
      }),
      expect.objectContaining({
        kind: 'pocket',
        name: 'Chikorita',
        at: { page: 3, row: 0, column: 0 },
      }),
    ]);
  });

  it('preserves single manual gaps when arranging or reserving and unreserving an empty page', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Gaps',
      { kind: '2x2', rows: 2, columns: 2 },
      16,
    );
    const first = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [1, 2, 3].map((pokemonNumber) => ({ kind: 'pokemon', pokemonNumber, startsNewPage: false })),
      created.version.revision,
    );
    const shifted = await moveBinderEntryByOffset(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 1 },
      1,
      first.version.revision,
    );
    const before = (await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages;
    const reserved = await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      2,
      true,
      'Art',
      shifted.version.revision,
    );
    expect((await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages[0]).toEqual(
      before[0],
    );
    const unreserved = await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      2,
      false,
      null,
      reserved.version.revision,
    );
    await arrangeBinderVersion(
      db,
      'owner',
      created.version.id,
      'pokedex-number',
      unreserved.version.revision,
    );
    expect((await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages[0]).toEqual(
      before[0],
    );
  });

  it('keeps multiple dividers in order when sorting expands an earlier section', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Sections',
      { kind: '2x2', rows: 2, columns: 2 },
      32,
    );
    let result = await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      1,
      true,
      'Johto',
      created.version.revision,
    );
    result = await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      3,
      true,
      'Hoenn',
      result.version.revision,
    );
    result = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [9, 1, 2, 3].map((pokemonNumber) => ({
        kind: 'pokemon',
        pokemonNumber,
        startsNewPage: pokemonNumber === 9,
      })),
      result.version.revision,
    );
    result = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 2, row: 0, column: 0 },
      [{ kind: 'pokemon', pokemonNumber: 152, startsNewPage: true }],
      result.version.revision,
    );
    result = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 4, row: 0, column: 0 },
      [{ kind: 'pokemon', pokemonNumber: 252, startsNewPage: true }],
      result.version.revision,
    );
    await arrangeBinderVersion(
      db,
      'owner',
      created.version.id,
      'pokedex-number',
      result.version.revision,
    );
    const pages = [
      ...(await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages,
      ...(await getBinderVersion(db, 'owner', created.version.id, 4, 4)).pages,
    ];
    expect(pages[0]?.slots.map((slot) => slot.pokemonNumber)).toEqual([1, 2, 3, null]);
    expect(pages[1]?.slots[0]).toMatchObject({ pokemonNumber: 9 });
    expect(pages[2]).toMatchObject({ kind: 'reserved', label: 'Johto' });
    expect(pages[3]?.slots[0]).toMatchObject({ pokemonNumber: 152 });
    expect(pages[4]).toMatchObject({ kind: 'reserved', label: 'Hoenn' });
    expect(pages[5]?.slots[0]).toMatchObject({ pokemonNumber: 252 });
  });

  it('refuses to reserve an occupied page instead of repacking its targets', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Occupied',
      { kind: '2x2', rows: 2, columns: 2 },
      8,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [{ kind: 'pokemon', pokemonNumber: 1, startsNewPage: false }],
      created.version.revision,
    );
    const before = await getBinderVersion(db, 'owner', created.version.id, 0, 2);
    await expect(
      reserveBinderPage(db, 'owner', created.version.id, 0, true, 'Art', inserted.version.revision),
    ).rejects.toMatchObject({ code: 'binder_page_contains_targets' });
    expect(await getBinderVersion(db, 'owner', created.version.id, 0, 2)).toEqual(before);
  });

  it('retains deliberate gap markers when a page reservation is later removed', async () => {
    const { database, db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Reservation cycle',
      { kind: '2x2', rows: 2, columns: 2 },
      8,
    );
    const pageId = created.pages[0]!.id;
    const cleared = await setBinderSlot(
      db,
      'owner',
      created.version.id,
      0,
      0,
      1,
      null,
      created.version.revision,
    );
    const before = database
      .prepare('SELECT * FROM binder_slots WHERE binder_page_id=? ORDER BY row_index,column_index')
      .all(pageId);
    expect(before[1]).toMatchObject({ is_manual_gap: 1 });
    const reserved = await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      0,
      true,
      'Art',
      cleared.version.revision,
    );
    await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      0,
      false,
      null,
      reserved.version.revision,
    );
    expect(
      database
        .prepare(
          'SELECT * FROM binder_slots WHERE binder_page_id=? ORDER BY row_index,column_index',
        )
        .all(pageId),
    ).toEqual(before);
  });

  it('fills a selected manual gap without inserting a second sleeve', async () => {
    const { database, db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Fill gap',
      { kind: '2x2', rows: 2, columns: 2 },
      8,
    );
    let result = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [1, 2].map((pokemonNumber) => ({ kind: 'pokemon', pokemonNumber, startsNewPage: false })),
      created.version.revision,
    );
    result = await moveBinderEntryByOffset(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 1 },
      1,
      result.version.revision,
    );
    await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 1 },
      [{ kind: 'reserved', label: 'Future card' }],
      result.version.revision,
    );
    const slots = (await getBinderVersion(db, 'owner', created.version.id)).pages[0]!.slots;
    expect(slots[0]).toMatchObject({ pokemonNumber: 1 });
    expect(slots[1]).toMatchObject({ entryKind: 'reserved', label: 'Future card' });
    expect(slots[2]).toMatchObject({ pokemonNumber: 2 });
    expect(
      database
        .prepare(
          'SELECT is_manual_gap FROM binder_slots WHERE binder_page_id=? AND row_index=0 AND column_index=1',
        )
        .get(created.pages[0]!.id),
    ).toEqual({ is_manual_gap: 0 });
  });

  it('does not turn old automatic padding into a manual gap after removing a page break', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Padding',
      { kind: '2x2', rows: 2, columns: 2 },
      12,
    );
    let result = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [1, 2, 3, 4].map((pokemonNumber) => ({
        kind: 'pokemon',
        pokemonNumber,
        startsNewPage: pokemonNumber === 4,
      })),
      created.version.revision,
    );
    result = await setBinderEntryPageBreak(
      db,
      'owner',
      created.version.id,
      { page: 1, row: 0, column: 0 },
      false,
      result.version.revision,
    );
    await moveBinderEntryByOffset(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      1,
      result.version.revision,
    );
    const pages = (await getBinderVersion(db, 'owner', created.version.id, 0, 3)).pages;
    expect(pages[0]?.slots.map((slot) => slot.pokemonNumber)).toEqual([null, 1, 2, 3]);
    expect(pages[1]?.slots[0]).toMatchObject({ pokemonNumber: 4, startsNewPage: false });
  });

  it('remembers a deliberate gap directly before a page break through sort, shift, and clone', async () => {
    const { database, db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Gap provenance',
      { kind: '2x2', rows: 2, columns: 2 },
      16,
    );
    let result = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [1, 2, 3, 4].map((pokemonNumber) => ({
        kind: 'pokemon',
        pokemonNumber,
        startsNewPage: pokemonNumber === 4,
      })),
      created.version.revision,
    );
    result = await moveBinderEntryByOffset(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 1, column: 0 },
      1,
      result.version.revision,
    );
    result = await swapBinderSlots(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 1, column: 1 },
      { page: 0, row: 1, column: 0 },
      result.version.revision,
    );
    const pageId = created.pages[0]!.id;
    const manual = () =>
      database
        .prepare(
          'SELECT is_manual_gap FROM binder_slots WHERE binder_page_id=? AND row_index=1 AND column_index=1',
        )
        .get(pageId);
    expect(manual()).toEqual({ is_manual_gap: 1 });
    result = await arrangeBinderVersion(
      db,
      'owner',
      created.version.id,
      'pokedex-number',
      result.version.revision,
    );
    expect(manual()).toEqual({ is_manual_gap: 1 });
    const cloned = await cloneBinderVersion(
      db,
      'owner',
      created.version.id,
      result.version.revision,
    );
    expect(
      database
        .prepare(
          'SELECT is_manual_gap FROM binder_slots WHERE binder_page_id=? AND row_index=1 AND column_index=1',
        )
        .get(cloned.pages[0]!.id),
    ).toEqual({ is_manual_gap: 1 });
    result = await moveBinderEntryByOffset(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      1,
      result.version.revision,
    );
    let pages = (await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages;
    expect(pages[2]?.slots[0]).toMatchObject({ pokemonNumber: 4 });
    expect(
      database
        .prepare(
          'SELECT is_manual_gap FROM binder_slots WHERE binder_page_id=? AND row_index=0 AND column_index=0',
        )
        .get(pages[1]!.id),
    ).toEqual({ is_manual_gap: 1 });
    result = await moveBinderEntryByOffset(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 1 },
      1,
      result.version.revision,
    );
    pages = (await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages;
    expect(pages[2]?.slots[0]).toMatchObject({ pokemonNumber: 4 });
  });

  it.each(['occupied', 'reserved'] as const)(
    'includes completion of a %s partial tail in the capacity needed before a divider',
    async (kind) => {
      const { db } = setup();
      const created = await createBinder(
        db,
        'owner',
        'Partial tail',
        { kind: '2x2', rows: 2, columns: 2 },
        14,
      );
      let result = await reserveBinderPage(
        db,
        'owner',
        created.version.id,
        1,
        true,
        'Divider',
        created.version.revision,
      );
      result = await insertBinderEntries(
        db,
        'owner',
        created.version.id,
        { page: 0, row: 0, column: 0 },
        [1, 2, 3, 4].map((pokemonNumber) => ({
          kind: 'pokemon',
          pokemonNumber,
          startsNewPage: false,
        })),
        result.version.revision,
      );
      result =
        kind === 'occupied'
          ? await insertBinderEntries(
              db,
              'owner',
              created.version.id,
              { page: 3, row: 0, column: 0 },
              [{ kind: 'pokemon', pokemonNumber: 152, startsNewPage: true }],
              result.version.revision,
            )
          : await reserveBinderPage(
              db,
              'owner',
              created.version.id,
              3,
              true,
              'Last',
              result.version.revision,
            );
      await expect(
        moveBinderEntryByOffset(
          db,
          'owner',
          created.version.id,
          { page: 0, row: 0, column: 0 },
          1,
          result.version.revision,
        ),
      ).rejects.toMatchObject({
        code: 'binder_capacity_exceeded',
        details: { currentCapacity: 14, requiredCapacity: 20, additionalPockets: 6 },
      });
      result = await resizeBinderCapacity(
        db,
        'owner',
        created.version.id,
        20,
        result.version.revision,
      );
      await expect(
        moveBinderEntryByOffset(
          db,
          'owner',
          created.version.id,
          { page: 0, row: 0, column: 0 },
          1,
          result.version.revision,
        ),
      ).resolves.toMatchObject({ version: { capacity: 20 } });
    },
  );

  it('requires enough capacity for a full page before moving a divider', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Partial',
      { kind: '2x2', rows: 2, columns: 2 },
      14,
    );
    const reserved = await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      1,
      true,
      'Divider',
      created.version.revision,
    );
    let result = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [1, 2, 3, 4].map((pokemonNumber) => ({
        kind: 'pokemon',
        pokemonNumber,
        startsNewPage: false,
      })),
      reserved.version.revision,
    );
    result = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 2, row: 0, column: 0 },
      [{ kind: 'pokemon', pokemonNumber: 152, startsNewPage: true }],
      result.version.revision,
    );
    const before = await getBinderVersion(db, 'owner', created.version.id, 0, 4);
    await expect(
      moveBinderEntryByOffset(
        db,
        'owner',
        created.version.id,
        { page: 0, row: 0, column: 0 },
        1,
        result.version.revision,
      ),
    ).rejects.toMatchObject({
      code: 'binder_capacity_exceeded',
      details: { currentCapacity: 14, requiredCapacity: 16, additionalPockets: 2 },
    });
    expect(await getBinderVersion(db, 'owner', created.version.id, 0, 4)).toEqual(before);
  });

  it('keeps following targets behind a shifted page break and reports exact overflow', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Breaks',
      { kind: '2x2', rows: 2, columns: 2 },
      10,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [
        { kind: 'pokemon', pokemonNumber: 1, startsNewPage: false },
        { kind: 'pokemon', pokemonNumber: 2, startsNewPage: true },
        { kind: 'pokemon', pokemonNumber: 3, startsNewPage: false },
      ],
      created.version.revision,
    );
    const shifted = await moveBinderEntryByOffset(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      1,
      inserted.version.revision,
    );
    const result = await getBinderVersion(db, 'owner', created.version.id, 0, 4);
    const slots = result.pages.flatMap((page) => page.slots);
    expect(slots[1]).toMatchObject({ pokemonNumber: 1 });
    expect(slots[4]).toMatchObject({ pokemonNumber: 2, startsNewPage: true });
    expect(slots[5]).toMatchObject({ pokemonNumber: 3 });
    await expect(
      moveBinderEntryByOffset(
        db,
        'owner',
        created.version.id,
        { page: 0, row: 0, column: 1 },
        8,
        shifted.version.revision,
      ),
    ).rejects.toMatchObject({
      code: 'binder_capacity_exceeded',
      details: {
        currentCapacity: 10,
        requiredCapacity: 14,
        additionalPockets: 4,
      },
    });
    expect((await getBinderVersion(db, 'owner', created.version.id, 0, 4)).pages).toEqual(
      result.pages,
    );
  });

  it('arranges exact and Pokemon targets while anchoring reservations and assignments', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Arrange',
      { kind: '2x2', rows: 2, columns: 2 },
      12,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [
        { kind: 'exact-card', cardId: cardIdSchema.parse('ivy'), startsNewPage: false },
        { kind: 'reserved', label: 'Trade' },
        { kind: 'pokemon', pokemonNumber: 1, startsNewPage: true },
      ],
      created.version.revision,
    );
    const assigned = await setBinderEntryAssignment(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      'ivy',
      inserted.version.revision,
    );
    const reservedPage = await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      2,
      true,
      'Archive',
      assigned.version.revision,
    );
    await arrangeBinderVersion(
      db,
      'owner',
      created.version.id,
      'pokedex-number',
      reservedPage.version.revision,
    );
    const pages = await getBinderVersion(db, 'owner', created.version.id, 0, 3);
    expect(pages.pages[0]?.slots[0]).toMatchObject({
      entryKind: 'pokemon',
      pokemonNumber: 1,
      startsNewPage: true,
    });
    expect(pages.pages[0]?.slots[1]).toMatchObject({ entryKind: 'reserved', label: 'Trade' });
    expect(pages.pages[0]?.slots[2]).toMatchObject({
      entryKind: 'exact-card',
      cardId: 'ivy',
      assignedCardId: 'ivy',
    });
    expect(pages.pages[2]).toMatchObject({ kind: 'reserved', label: 'Archive' });
  });

  it('swaps complete entry payloads across ordinary and reserved pages', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Swap',
      { kind: '2x2', rows: 2, columns: 2 },
      12,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [
        { kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false },
        { kind: 'reserved', label: 'Trade' },
        { kind: 'pokemon', pokemonNumber: 2, startsNewPage: true },
      ],
      created.version.revision,
    );
    const exactAssigned = await setBinderEntryAssignment(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      'bulba',
      inserted.version.revision,
    );
    const pokemonAssigned = await setBinderEntryAssignment(
      db,
      'owner',
      created.version.id,
      { page: 1, row: 0, column: 0 },
      'ivy',
      exactAssigned.version.revision,
    );
    const swapped = await swapBinderSlots(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      { page: 1, row: 0, column: 0 },
      pokemonAssigned.version.revision,
    );
    const pages = await getBinderVersion(db, 'owner', created.version.id, 0, 3);
    expect(pages.pages[0]?.slots[0]).toMatchObject({
      entryKind: 'pokemon',
      pokemonNumber: 2,
      assignedCardId: 'ivy',
      startsNewPage: true,
    });
    expect(pages.pages[0]?.slots[1]).toMatchObject({ entryKind: 'reserved', label: 'Trade' });
    expect(pages.pages[1]?.slots[0]).toMatchObject({
      entryKind: 'exact-card',
      cardId: 'bulba',
      assignedCardId: 'bulba',
    });
    const reserved = await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      2,
      true,
      null,
      swapped.version.revision,
    );
    await expect(
      swapBinderSlots(
        db,
        'owner',
        created.version.id,
        { page: 0, row: 0, column: 0 },
        { page: 2, row: 0, column: 0 },
        reserved.version.revision,
      ),
    ).resolves.toMatchObject({ version: { revision: reserved.version.revision + 1 } });
  });

  it('keeps an occupied-to-empty swap at the requested physical destination', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Sparse swap',
      { kind: '2x2', rows: 2, columns: 2 },
      8,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [{ kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false }],
      created.version.revision,
    );
    const assigned = await setBinderEntryAssignment(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      'bulba',
      inserted.version.revision,
    );
    await swapBinderSlots(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      { page: 1, row: 0, column: 1 },
      assigned.version.revision,
    );
    const pages = await getBinderVersion(db, 'owner', created.version.id, 0, 2);
    expect(pages.pages[0]?.slots[0]).toMatchObject({
      entryKind: 'empty',
      cardId: null,
      assignedCardId: null,
    });
    expect(pages.pages[1]?.slots[1]).toMatchObject({
      entryKind: 'exact-card',
      cardId: 'bulba',
      assignedCardId: 'bulba',
      startsNewPage: false,
    });
  });

  it('bulk append uses only true empty pockets on regular pages', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Bulk',
      { kind: '2x2', rows: 2, columns: 2 },
      8,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [
        { kind: 'pokemon', pokemonNumber: 1, startsNewPage: false },
        { kind: 'reserved', label: 'Keep' },
      ],
      created.version.revision,
    );
    const reserved = await reserveBinderPage(
      db,
      'owner',
      created.version.id,
      1,
      true,
      null,
      inserted.version.revision,
    );
    const appended = await addCardsToBinderVersion(
      db,
      'owner',
      created.version.id,
      ['trainer'],
      reserved.version.revision,
    );
    const pages = await getBinderVersion(db, 'owner', created.version.id, 0, 2);
    expect(pages.pages[0]?.slots.slice(0, 3).map((slot) => slot.entryKind)).toEqual([
      'pokemon',
      'reserved',
      'exact-card',
    ]);
    expect(pages.pages[1]?.kind).toBe('reserved');
    await expect(
      addCardsToBinderVersion(
        db,
        'owner',
        created.version.id,
        ['bulba', 'ivy'],
        appended.binder.version.revision,
      ),
    ).rejects.toMatchObject({ code: 'binder_capacity_exceeded' });
  });

  it('subtracts assignments elsewhere from shortages, readiness, and candidates', async () => {
    const { db } = setup();
    const first = await createBinder(
      db,
      'owner',
      'Assigned',
      { kind: '2x2', rows: 2, columns: 2 },
      4,
    );
    const firstTarget = await insertBinderEntries(
      db,
      'owner',
      first.version.id,
      { page: 0, row: 0, column: 0 },
      [{ kind: 'exact-card', cardId: cardIdSchema.parse('ivy'), startsNewPage: false }],
      first.version.revision,
    );
    await setBinderEntryAssignment(
      db,
      'owner',
      first.version.id,
      { page: 0, row: 0, column: 0 },
      'ivy',
      firstTarget.version.revision,
    );
    const second = await createBinder(
      db,
      'owner',
      'Waiting',
      { kind: '2x2', rows: 2, columns: 2 },
      4,
    );
    const secondTarget = await insertBinderEntries(
      db,
      'owner',
      second.version.id,
      { page: 0, row: 0, column: 0 },
      [
        { kind: 'exact-card', cardId: cardIdSchema.parse('ivy'), startsNewPage: false },
        { kind: 'pokemon', pokemonNumber: 2, startsNewPage: false },
      ],
      second.version.revision,
    );
    const shortages = await getBinderVersionShortages(db, 'owner', second.version.id);
    expect(shortages.readyToPlace.exactTargets).toBe(0);
    expect(shortages.readyToPlace.pokemonTargets).toBe(0);
    expect(shortages.shortages).toEqual([
      {
        cardId: 'ivy',
        required: 1,
        owned: 1,
        assigned: 1,
        available: 0,
        missing: 1,
      },
    ]);
    expect(shortages.pokemonShortages).toEqual([
      {
        pokemonNumber: 2,
        required: 1,
        owned: 1,
        assigned: 1,
        available: 0,
        missing: 1,
      },
    ]);
    const candidates = await getBinderAssignmentCandidates(db, 'owner', second.version.id, {
      page: 0,
      row: 0,
      column: 0,
    });
    expect(candidates.candidates).toEqual([
      expect.objectContaining({ cardId: 'ivy', owned: 1, assigned: 1, available: 0 }),
    ]);
    const pokemonCandidates = await getBinderAssignmentCandidates(db, 'owner', second.version.id, {
      page: 0,
      row: 0,
      column: 1,
    });
    expect(pokemonCandidates.candidates).toEqual([
      expect.objectContaining({ cardId: 'ivy', owned: 1, assigned: 1, available: 0 }),
    ]);
    expect(secondTarget.version.revision).toBe(2);
  });

  it('rechecks draft assignment conflicts atomically at activation', async () => {
    const { database, db } = setup();
    const first = await createBinder(db, 'owner', 'First', { kind: '2x2', rows: 2, columns: 2 }, 4);
    const firstTarget = await insertBinderEntries(
      db,
      'owner',
      first.version.id,
      { page: 0, row: 0, column: 0 },
      [{ kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false }],
      first.version.revision,
    );
    const firstAssigned = await setBinderEntryAssignment(
      db,
      'owner',
      first.version.id,
      { page: 0, row: 0, column: 0 },
      'bulba',
      firstTarget.version.revision,
    );
    const draft = await cloneBinderVersion(
      db,
      'owner',
      first.version.id,
      firstAssigned.version.revision,
    );
    const draftTarget = await insertBinderEntries(
      db,
      'owner',
      draft.version.id,
      { page: 0, row: 0, column: 1 },
      [{ kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false }],
      draft.version.revision,
    );
    const draftAssigned = await setBinderEntryAssignment(
      db,
      'owner',
      draft.version.id,
      { page: 0, row: 0, column: 1 },
      'bulba',
      draftTarget.version.revision,
    );
    const second = await createBinder(
      db,
      'owner',
      'Second',
      { kind: '2x2', rows: 2, columns: 2 },
      4,
    );
    const secondTarget = await insertBinderEntries(
      db,
      'owner',
      second.version.id,
      { page: 0, row: 0, column: 0 },
      [{ kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false }],
      second.version.revision,
    );
    await setBinderEntryAssignment(
      db,
      'owner',
      second.version.id,
      { page: 0, row: 0, column: 0 },
      'bulba',
      secondTarget.version.revision,
    );
    await expect(
      activateBinderVersion(db, 'owner', draft.version.id, draftAssigned.version.revision),
    ).rejects.toMatchObject({ code: 'binder_assignment_quantity_exceeded' });
    expect(
      database.prepare('SELECT status FROM binder_versions WHERE id = ?1').get(first.version.id),
    ).toEqual({ status: 'active' });
    expect(
      database.prepare('SELECT status FROM binder_versions WHERE id = ?1').get(draft.version.id),
    ).toEqual({ status: 'draft' });
  });

  it('enforces assignment compatibility and the active collection floor', async () => {
    const { db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Owned',
      { kind: '2x2', rows: 2, columns: 2 },
      4,
    );
    const inserted = await insertBinderEntries(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      [
        { kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false },
        { kind: 'pokemon', pokemonNumber: 2, startsNewPage: false },
      ],
      created.version.revision,
    );
    await expect(
      setBinderEntryAssignment(
        db,
        'owner',
        created.version.id,
        { page: 0, row: 0, column: 1 },
        'bulba',
        inserted.version.revision,
      ),
    ).rejects.toThrow('binder_assignment_incompatible');
    const assigned = await setBinderEntryAssignment(
      db,
      'owner',
      created.version.id,
      { page: 0, row: 0, column: 0 },
      'bulba',
      inserted.version.revision,
    );
    const draft = await cloneBinderVersion(
      db,
      'owner',
      created.version.id,
      assigned.version.revision,
    );
    const draftTarget = await insertBinderEntries(
      db,
      'owner',
      draft.version.id,
      { page: 0, row: 0, column: 1 },
      [{ kind: 'pokemon', pokemonNumber: 2, startsNewPage: false }],
      draft.version.revision,
    );
    await expect(
      setBinderEntryAssignment(
        db,
        'owner',
        draft.version.id,
        { page: 0, row: 0, column: 1 },
        'bulba',
        draftTarget.version.revision,
      ),
    ).rejects.toMatchObject({ code: 'binder_assignment_incompatible' });
    await expect(
      setCollectionState(db, 'owner', {
        cardId: 'bulba',
        mutationId: '00000000-0000-4000-8000-000000000001',
        expectedRevision: 1,
        quantity: 0,
        notes: null,
      }),
    ).rejects.toMatchObject({
      code: 'collection_quantity_below_active_assignments',
      details: {
        activeAssignments: [
          {
            binderId: created.version.binderId,
            versionId: created.version.id,
            page: 0,
            row: 0,
            column: 0,
          },
        ],
      },
    });
    expect(assigned.version.revision).toBe(inserted.version.revision + 1);
  });

  it('rolls back a full Pokedex insert when fixed capacity is too small', async () => {
    const { database, db } = setup();
    const created = await createBinder(
      db,
      'owner',
      'Small',
      { kind: '2x2', rows: 2, columns: 2 },
      8,
    );
    await expect(
      insertFullPokedex(
        db,
        'owner',
        created.version.id,
        { page: 0, row: 0, column: 0 },
        true,
        created.version.revision,
      ),
    ).rejects.toMatchObject({ code: 'binder_capacity_exceeded' });
    expect(
      database
        .prepare('SELECT revision, capacity FROM binder_versions WHERE id = ?1')
        .get(created.version.id),
    ).toEqual({ revision: 1, capacity: 8 });
    expect(
      database
        .prepare("SELECT COUNT(*) AS count FROM binder_slots WHERE entry_kind <> 'empty'")
        .get(),
    ).toEqual({ count: 0 });
  });

  it('starts Kanto on the next page and keeps an undersized region insert atomic', async () => {
    const { database, db } = setup();
    const layout = { kind: '3x3' as const, rows: 3 as const, columns: 3 as const };
    const large = await createBinder(db, 'owner', 'Regional', layout, 1206);
    const largeFillers = await insertBinderEntries(
      db,
      'owner',
      large.version.id,
      { page: 0, row: 0, column: 0 },
      [
        { kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false },
        { kind: 'exact-card', cardId: cardIdSchema.parse('ivy'), startsNewPage: false },
      ],
      large.version.revision,
    );
    await insertFullPokedex(
      db,
      'owner',
      large.version.id,
      { page: 0, row: 0, column: 2 },
      true,
      largeFillers.version.revision,
    );
    const firstTwoPages = await getBinderVersion(db, 'owner', large.version.id, 0, 2);
    expect(firstTwoPages.pages[0]?.slots.slice(0, 2).map((slot) => slot.cardId)).toEqual([
      'bulba',
      'ivy',
    ]);
    expect(firstTwoPages.pages[0]?.slots.slice(2).every((slot) => slot.entryKind === 'empty')).toBe(
      true,
    );
    expect(firstTwoPages.pages[1]?.slots[0]).toMatchObject({
      entryKind: 'pokemon',
      pokemonNumber: 1,
      startsNewPage: true,
    });

    const small = await createBinder(db, 'owner', 'Regional small', layout, 1026);
    const smallFillers = await insertBinderEntries(
      db,
      'owner',
      small.version.id,
      { page: 0, row: 0, column: 0 },
      [
        { kind: 'exact-card', cardId: cardIdSchema.parse('bulba'), startsNewPage: false },
        { kind: 'exact-card', cardId: cardIdSchema.parse('ivy'), startsNewPage: false },
      ],
      small.version.revision,
    );
    await expect(
      insertFullPokedex(
        db,
        'owner',
        small.version.id,
        { page: 0, row: 0, column: 2 },
        true,
        smallFillers.version.revision,
      ),
    ).rejects.toMatchObject({ code: 'binder_capacity_exceeded' });
    expect(
      database.prepare('SELECT revision FROM binder_versions WHERE id = ?1').get(small.version.id),
    ).toEqual({ revision: smallFillers.version.revision });
    expect(
      database
        .prepare(
          `SELECT entry_kind, card_id FROM binder_slots slot
           JOIN binder_pages page ON page.id = slot.binder_page_id
           WHERE page.binder_version_id = ?1 AND slot.entry_kind <> 'empty'
           ORDER BY page.position, slot.row_index, slot.column_index`,
        )
        .all(small.version.id),
    ).toEqual([
      { entry_kind: 'exact-card', card_id: 'bulba' },
      { entry_kind: 'exact-card', card_id: 'ivy' },
    ]);
  }, 15_000);
});

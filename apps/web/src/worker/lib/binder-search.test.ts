import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createBinder, searchBinderSpaces } from './binders';
import { applyAllMigrations, sqliteD1 } from './d1-test-helper';

describe('binder space search', () => {
  it('finds Servine and Phantump without matching set names or generated reservation labels', async () => {
    const database = new DatabaseSync(':memory:');
    try {
      applyAllMigrations(database);
      database.exec(`
        INSERT INTO users(id,label,created_at) VALUES('owner','Owner',1);
        INSERT INTO catalogue_cards
          (id,name,language,category,set_id,set_name,number,pokedex_number,created_at,updated_at)
        VALUES
          ('servine','Servine','en','pokemon','por','Perfect Order','005',496,1,1),
          ('jigglypuff','Jigglypuff','en','pokemon','pfl','Phantasmal Flames','076',39,1,1),
          ('phantump','Phantump','en','pokemon','other','Other','078',708,1,1);
        UPDATE catalogue_cards SET artist='Aya',rarity='Illustration Rare' WHERE id='phantump';
        INSERT INTO catalogue_sets(set_id,language,set_name,abbreviation,updated_at)
        VALUES ('pfl','en','Phantasmal Flames','PFL',1) ON CONFLICT DO NOTHING;
      `);
      const db = sqliteD1(database);
      const { version } = await createBinder(
        db,
        'owner',
        'Search regression',
        { kind: '2x2', rows: 2, columns: 2 },
        8,
      );
      database
        .prepare(
          "UPDATE binder_pages SET kind='reserved',label='Unova' WHERE binder_version_id=? AND position=0",
        )
        .run(version.id);
      const pageId = '(SELECT id FROM binder_pages WHERE binder_version_id=? AND position=1)';
      database
        .prepare(
          `UPDATE binder_slots SET entry_kind='exact-card',card_id='servine' WHERE binder_page_id=${pageId} AND row_index=0 AND column_index=0`,
        )
        .run(version.id);
      database
        .prepare(
          `UPDATE binder_slots SET entry_kind='pokemon',pokemon_number=39,assigned_card_id='jigglypuff' WHERE binder_page_id=${pageId} AND row_index=0 AND column_index=1`,
        )
        .run(version.id);
      database
        .prepare(
          `UPDATE binder_slots SET entry_kind='reserved',label='Spare sleeves' WHERE binder_page_id=${pageId} AND row_index=1 AND column_index=0`,
        )
        .run(version.id);
      database
        .prepare(
          `UPDATE binder_slots SET entry_kind='exact-card',card_id='phantump' WHERE binder_page_id=${pageId} AND row_index=1 AND column_index=1`,
        )
        .run(version.id);

      const search = async (q: string) =>
        (await searchBinderSpaces(db, 'owner', version.id, { q })).matches;
      expect
        .soft(await search('serv'))
        .toEqual([expect.objectContaining({ targetCardId: 'servine' })]);
      expect
        .soft(await search('phant'))
        .toEqual([expect.objectContaining({ targetCardId: 'phantump' })]);
      expect.soft(await search('pfl')).toEqual([]);
      for (const q of ['aya', 'illustration rare'])
        expect(await search(q)).toEqual([expect.objectContaining({ targetCardId: 'phantump' })]);
      expect(await search('Unova')).toContainEqual(
        expect.objectContaining({ kind: 'reserved-page' }),
      );
    } finally {
      database.close();
    }
  });

  it('finds targets on later pages, named reservations and empty spaces within capacity', async () => {
    const database = new DatabaseSync(':memory:');
    try {
      applyAllMigrations(database);
      database.exec(
        "INSERT INTO users(id,label,created_at) VALUES('owner','Owner',1); INSERT INTO catalogue_cards(id,name,language,category,set_id,set_name,number,created_at,updated_at) VALUES('card','Pikachu','en','pokemon','base','Base Set','58',1,1);",
      );
      const db = sqliteD1(database);
      const { version } = await createBinder(
        db,
        'owner',
        'Search',
        { kind: '2x2', rows: 2, columns: 2 },
        13,
      );
      database
        .prepare(
          "UPDATE binder_slots SET entry_kind='pokemon',pokemon_number=25 WHERE binder_page_id=(SELECT id FROM binder_pages WHERE binder_version_id=? AND position=2) AND row_index=0 AND column_index=1",
        )
        .run(version.id);
      database
        .prepare(
          "UPDATE binder_slots SET entry_kind='reserved',label='Future promos' WHERE binder_page_id=(SELECT id FROM binder_pages WHERE binder_version_id=? AND position=0) AND row_index=0 AND column_index=0",
        )
        .run(version.id);
      database
        .prepare(
          "UPDATE binder_slots SET entry_kind='exact-card',card_id='card' WHERE binder_page_id=(SELECT id FROM binder_pages WHERE binder_version_id=? AND position=0) AND row_index=1 AND column_index=1",
        )
        .run(version.id);
      database
        .prepare(
          "UPDATE binder_pages SET kind='reserved',label='Future promos page' WHERE binder_version_id=? AND position=1",
        )
        .run(version.id);
      const name = await searchBinderSpaces(db, 'owner', version.id, { q: 'PIKACHU' });
      expect(name.matches.map((item) => item.page)).toEqual([0, 2]);
      expect(name.matches[1]).toMatchObject({ row: 0, column: 1, kind: 'pokemon', placed: false });
      // The results grid draws each match from these: the exact card asked for, or the
      // Pokémon whose printings an unfilled pocket can take.
      expect(name.matches[0]).toMatchObject({
        kind: 'exact-card',
        targetCardId: 'card',
        assignedCardId: null,
        pokemonNumber: null,
      });
      expect(name.matches[1]).toMatchObject({
        targetCardId: null,
        assignedCardId: null,
        pokemonNumber: 25,
      });
      expect(
        (await searchBinderSpaces(db, 'owner', version.id, { q: '#0025' })).matches,
      ).toHaveLength(1);
      expect(
        (await searchBinderSpaces(db, 'owner', version.id, { q: '#25' })).matches,
      ).toHaveLength(1);
      expect((await searchBinderSpaces(db, 'owner', version.id, { q: '25' })).matches).toHaveLength(
        1,
      );
      expect(
        (await searchBinderSpaces(db, 'owner', version.id, { q: 'Base Set' })).matches,
      ).toEqual([]);
      expect(
        (await searchBinderSpaces(db, 'owner', version.id, { q: 'Future promos' })).matches.map(
          (item) => item.kind,
        ),
      ).toEqual(['reserved', 'reserved-page']);
      const empty = await searchBinderSpaces(db, 'owner', version.id, { q: 'empty' });
      expect(empty.matches).toHaveLength(10);
      expect(empty.matches.filter((item) => item.page === 3)).toEqual([
        expect.objectContaining({ row: 0, column: 0 }),
      ]);
      expect((await searchBinderSpaces(db, 'owner', version.id, { q: '%' })).matches).toEqual([]);
      database.exec(
        "UPDATE catalogue_cards SET name='Évoli',set_name='Éclats' WHERE id='card'; UPDATE binder_slots SET label='ÜBER promos' WHERE entry_kind='reserved'; UPDATE binder_pages SET label='ÜBER page' WHERE kind='reserved';",
      );
      expect(
        (await searchBinderSpaces(db, 'owner', version.id, { q: 'évoli' })).matches,
      ).toHaveLength(1);
      expect((await searchBinderSpaces(db, 'owner', version.id, { q: 'éclats' })).matches).toEqual(
        [],
      );
      expect(
        (await searchBinderSpaces(db, 'owner', version.id, { q: 'über' })).matches,
      ).toHaveLength(2);
      await expect(
        searchBinderSpaces(db, 'someone-else', version.id, { q: 'Pikachu' }),
      ).rejects.toMatchObject({ code: 'binder_version_not_found' });
    } finally {
      database.close();
    }
  });
  it('paginates large binders without fetching their artwork', async () => {
    const database = new DatabaseSync(':memory:');
    try {
      applyAllMigrations(database);
      database.exec("INSERT INTO users(id,label,created_at) VALUES('owner','Owner',1)");
      const db = sqliteD1(database);
      const { version } = await createBinder(
        db,
        'owner',
        'Large',
        { kind: '3x3', rows: 3, columns: 3 },
        1200,
      );
      const first = await searchBinderSpaces(db, 'owner', version.id, { q: 'empty' });
      const second = await searchBinderSpaces(db, 'owner', version.id, { q: 'empty', offset: 48 });
      expect(first.matches).toHaveLength(48);
      expect(first.nextOffset).toBe(48);
      expect(second.matches[0]).toMatchObject({ page: 5, row: 1, column: 0 });
      const last = await searchBinderSpaces(db, 'owner', version.id, { q: 'empty', offset: 1152 });
      expect(last.matches).toHaveLength(48);
      expect(last.nextOffset).toBeNull();
    } finally {
      database.close();
    }
  });

  it('finds a pocket by the card placed in it, and names it by that card', async () => {
    const database = new DatabaseSync(':memory:');
    try {
      applyAllMigrations(database);
      database.exec(`
        INSERT INTO users(id,label,created_at) VALUES('owner','Owner',1);
        INSERT INTO catalogue_cards
          (id,name,language,category,set_id,set_name,number,pokedex_number,artist,created_at,updated_at)
        VALUES ('celebration','Pikachu','en','pokemon','30th','30th Celebration','014',25,'Mitsuhiro Arita',1,1);
        INSERT INTO catalogue_sets(set_id,language,set_name,abbreviation,updated_at)
        VALUES ('30th','en','30th Celebration','30C',1)
        ON CONFLICT(set_id,language) DO UPDATE SET abbreviation='30C';
      `);
      const db = sqliteD1(database);
      const { version } = await createBinder(
        db,
        'owner',
        'Placed',
        { kind: '2x2', rows: 2, columns: 2 },
        4,
      );
      database
        .prepare(
          "UPDATE binder_slots SET entry_kind='pokemon',pokemon_number=25,assigned_card_id='celebration' WHERE binder_page_id=(SELECT id FROM binder_pages WHERE binder_version_id=? AND position=0) AND row_index=0 AND column_index=1",
        )
        .run(version.id);
      for (const q of ['pikachu', 'arita', '014'])
        expect((await searchBinderSpaces(db, 'owner', version.id, { q })).matches).toEqual([
          expect.objectContaining({
            row: 0,
            column: 1,
            kind: 'pokemon',
            placed: true,
            label: 'Pikachu · 30th Celebration · 014',
          }),
        ]);
      for (const q of ['celebration', '30c'])
        expect((await searchBinderSpaces(db, 'owner', version.id, { q })).matches).toEqual([]);
    } finally {
      database.close();
    }
  });
});

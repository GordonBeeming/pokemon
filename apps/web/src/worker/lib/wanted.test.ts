import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { cardIdSchema, wantedQuerySchema } from '@pokedex/shared';
import { applyAllMigrations, sqliteD1 } from './d1-test-helper';
import { createBinder, insertBinderEntries, setBinderSlot } from './binders';
import { setWanted, wantedScopes, listWanted } from './wanted';
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
async function setup() {
  const database = new DatabaseSync(':memory:');
  databases.push(database);
  database.exec('PRAGMA foreign_keys=ON');
  applyAllMigrations(database);
  database.exec(`INSERT INTO users(id,label,created_at) VALUES('a','A',1),('b','B',1);
 INSERT INTO catalogue_cards(id,name,language,category,set_id,set_name,number,pokedex_number,owner_id,created_at,updated_at) VALUES
 ('squirtle','Squirtle','en','pokemon','base','Base','63',7,NULL,1,1),('chikorita','Chikorita','en','pokemon','neo','Neo','54',152,NULL,1,1),('private','Private','en','pokemon','custom','Custom','1',1,'b',1,1);
 INSERT INTO collection_cards(owner_id,card_id,quantity,revision,updated_at) VALUES('a','squirtle',3,1,1);`);
  const db = sqliteD1(database);
  const binder = await createBinder(db, 'a', 'National', { kind: '2x2', rows: 2, columns: 2 }, 12);
  const other = await createBinder(db, 'b', 'Other', { kind: '2x2', rows: 2, columns: 2 }, 4);
  const list = (query: Record<string, string> = {}) =>
    listWanted(db, 'a', wantedQuerySchema.parse(query));
  return { database, db, binder, other, list };
}
it('keeps explicit general and per-binder wants separate, idempotent and independent of ownership', async () => {
  const { db, binder, list, database } = await setup();
  await setWanted(db, 'a', 'squirtle', null, true);
  await setWanted(db, 'a', 'squirtle', null, true);
  await setWanted(db, 'a', 'squirtle', binder.version.binderId, true);
  expect((await list()).total).toBe(2);
  expect((await list({ scope: 'general' })).entries[0]?.ownedQuantity).toBe(3);
  await setBinderSlot(db, 'a', binder.version.id, 0, 0, 0, 'squirtle', binder.version.revision, {
    action: 'existing',
  });
  expect((await list()).total).toBe(2);
  expect(await wantedScopes(db, 'a', 'squirtle')).toHaveLength(2);
  await setWanted(db, 'a', 'squirtle', null, false);
  expect((await list()).entries[0]?.binderId).toBe(binder.version.binderId);
  database.prepare('DELETE FROM binders WHERE id=?').run(binder.version.binderId);
  expect((await list()).total).toBe(0);
});
it('only includes unfilled targets when requested, groups duplicate pockets, and deduplicates manual binder wants', async () => {
  const { db, binder, list } = await setup();
  await insertBinderEntries(
    db,
    'a',
    binder.version.id,
    { page: 0, row: 0, column: 0 },
    [
      { kind: 'exact-card', cardId: cardIdSchema.parse('squirtle'), startsNewPage: false },
      { kind: 'exact-card', cardId: cardIdSchema.parse('squirtle'), startsNewPage: false },
      { kind: 'pokemon', pokemonNumber: 152, startsNewPage: false },
      { kind: 'reserved', label: 'Divider' },
    ],
    binder.version.revision,
  );
  expect((await list()).total).toBe(0);
  const auto = await list({ scope: binder.version.binderId, includeUnfilled: 'true' });
  expect(auto.total).toBe(2);
  expect(auto.entries.find((e) => e.cardId === 'squirtle')?.unfilled).toBe(2);
  expect(auto.entries.find((e) => e.targetKind === 'pokemon')?.name).toBe('Chikorita');
  await setWanted(db, 'a', 'squirtle', binder.version.binderId, true);
  const combined = await list({ scope: binder.version.binderId, includeUnfilled: 'true' });
  expect(combined.total).toBe(2);
  expect(combined.entries.find((e) => e.cardId === 'squirtle')).toMatchObject({
    manual: true,
    unfilled: 2,
  });
  expect((await list({ scope: 'general', includeUnfilled: 'true' })).total).toBe(0);
});
it('isolates owners, private cards and binders on reads and writes', async () => {
  const { db, other, list } = await setup();
  await setWanted(db, 'b', 'private', null, true);
  await setWanted(db, 'b', 'chikorita', other.version.binderId, true);
  expect((await list()).total).toBe(0);
  await expect(setWanted(db, 'a', 'private', null, true)).rejects.toMatchObject({
    code: 'card_not_found',
  });
  await expect(wantedScopes(db, 'a', 'private')).rejects.toMatchObject({ code: 'card_not_found' });
  await expect(setWanted(db, 'a', 'squirtle', other.version.binderId, true)).rejects.toMatchObject({
    code: 'binder_not_found',
  });
  await expect(list({ scope: other.version.binderId })).rejects.toMatchObject({
    code: 'binder_not_found',
  });
});
it('supports searching, stable sorting and pagination without losing later wants', async () => {
  const { db, binder, list } = await setup();
  await setWanted(db, 'a', 'squirtle', null, true);
  await setWanted(db, 'a', 'chikorita', binder.version.binderId, true);
  expect((await list({ q: 'Neo' })).entries.map((e) => e.cardId)).toEqual(['chikorita']);
  expect((await list({ sort: 'pokedex' })).entries.map((e) => e.cardId)).toEqual([
    'squirtle',
    'chikorita',
  ]);
  expect((await list({ offset: '1' })).entries).toHaveLength(1);
});

it('provides the standard catalogue metadata for wanted printings without assigning or adding copies', async () => {
  const { db, database, binder, list } = await setup();
  database.exec(`UPDATE catalogue_cards SET types='["Water"]',rarity='Common' WHERE id='squirtle';
 INSERT INTO catalogue_sets(set_id,language,set_name,abbreviation,abbreviation_source,updated_at) VALUES('base','en','Base','BS','tcgdex',1);
 INSERT INTO card_current_prices(card_id,source,native_amount_micros,native_currency,source_captured_at,amount_aud_micros,updated_at) VALUES('squirtle','tcgplayer',1000000,'USD',1,1500000,1);`);
  await setWanted(db, 'a', 'squirtle', binder.version.binderId, true);
  const wanted = await list();
  expect(wanted.entries[0]?.card).toMatchObject({
    id: 'squirtle',
    setCode: 'BS',
    frameType: 'water',
    rarityKey: 'C',
    pokedexNumber: 7,
    collection: { quantity: 3 },
    price: { amountAud: 1.5 },
  });
  expect(
    database
      .prepare('SELECT COUNT(*) AS n FROM binder_slots WHERE assigned_card_id IS NOT NULL')
      .get(),
  ).toEqual({ n: 0 });
  expect(
    database
      .prepare("SELECT quantity FROM collection_cards WHERE owner_id='a' AND card_id='squirtle'")
      .get(),
  ).toEqual({ quantity: 3 });
});

it('filters placed wants against their own binder and General wants against any active owned binder', async () => {
  const { db, database, binder, list } = await setup();
  const second = await createBinder(db, 'a', 'Second', { kind: '2x2', rows: 2, columns: 2 }, 4);
  await setWanted(db, 'a', 'squirtle', binder.version.binderId, true);
  await setWanted(db, 'a', 'squirtle', second.version.binderId, true);
  await setWanted(db, 'a', 'squirtle', null, true);
  // Owned copies alone must not count as placements.
  expect((await list({ placement: 'placed' })).total).toBe(0);
  await setBinderSlot(db, 'a', second.version.id, 0, 0, 0, 'squirtle', second.version.revision, {
    action: 'existing',
  });
  const placed = await list({ placement: 'placed' });
  expect(placed.total).toBe(2);
  expect(placed.entries.map((e) => e.scope).sort()).toEqual(
    ['general', second.version.binderId].sort(),
  );
  expect(placed.entries.every((e) => e.placedCount === 1)).toBe(true);
  const unplaced = await list({ placement: 'not-placed' });
  expect(unplaced.total).toBe(1);
  expect(unplaced.entries[0]?.binderId).toBe(binder.version.binderId);
  expect((await list({ scope: binder.version.binderId, placement: 'placed' })).total).toBe(0);
  // Placing never deletes a manual want; the user reviews/removes it on Wanted.
  expect((await list()).total).toBe(3);
  database
    .prepare('UPDATE binders SET active_version_id=NULL WHERE id=?')
    .run(second.version.binderId);
  expect((await list({ placement: 'placed' })).total).toBe(0);
});
it('uses 48-card pages with no gaps or duplicates', async () => {
  const { database, list } = await setup();
  for (let i = 0; i < 52; i++) {
    const id = `page-card-${String(i).padStart(2, '0')}`;
    database
      .prepare(
        "INSERT INTO catalogue_cards(id,name,language,category,set_id,set_name,number,created_at,updated_at) VALUES(?,?,'en','trainer','base','Base',?,1,1)",
      )
      .run(id, id, String(i));
    database
      .prepare(
        "INSERT INTO wanted_cards(owner_id,scope,card_id,binder_id,created_at) VALUES('a','general',?,NULL,1)",
      )
      .run(id);
  }
  const first = await list();
  expect(first.entries).toHaveLength(48);
  expect(first.nextOffset).toBe(48);
  const last = await list({ offset: '48' });
  expect(last.entries).toHaveLength(4);
  expect(last.nextOffset).toBeNull();
  expect(new Set([...first.entries, ...last.entries].map((e) => e.cardId)).size).toBe(52);
});

it('uses only matching unplaced wants in the same binder before Pokédex picks and defaults', async () => {
  const { db, database, binder, other, list } = await setup();
  const second = await createBinder(db, 'a', 'Second', { kind: '2x2', rows: 2, columns: 2 }, 4);
  database.exec(`INSERT INTO catalogue_cards(id,name,language,category,set_id,set_name,number,pokedex_number,created_at,updated_at)
 VALUES('pick','Squirtle','en','pokemon','x','X','2',7,1,1),('want','Squirtle','en','pokemon','y','Y','3',7,1,1);`);
  for (const [owner, book] of [
    ['a', binder],
    ['a', second],
    ['b', other],
  ] as const) {
    await insertBinderEntries(
      db,
      owner,
      book.version.id,
      { page: 0, row: 0, column: 0 },
      [{ kind: 'pokemon', pokemonNumber: 7, startsNewPage: false }],
      book.version.revision,
    );
  }
  const scope = binder.version.binderId;
  const missing = 'true';
  expect((await list({ missing, scope })).entries[0]?.card?.id).toBe('squirtle');
  database.exec(
    "INSERT INTO species_representatives(owner_id,pokedex_number,card_id,updated_at) VALUES('a',7,'pick',1)",
  );
  await setWanted(db, 'a', 'want', null, true);
  await setWanted(db, 'a', 'want', second.version.binderId, true);
  await setWanted(db, 'a', 'chikorita', scope, true);
  const all = await list({ missing });
  expect(all.total).toBe(2);
  expect(all.entries.find((e) => e.binderId === scope)).toMatchObject({
    cardId: null,
    name: 'Squirtle',
    card: { id: 'pick' },
    manual: false,
  });
  expect(all.entries.find((e) => e.binderId === second.version.binderId)?.card?.id).toBe('want');
  await expect(list({ missing, scope: other.version.binderId })).rejects.toMatchObject({
    code: 'binder_not_found',
  });
  expect((await list({ missing, scope: 'general' })).total).toBe(0);
  database.prepare('UPDATE binders SET active_version_id=NULL WHERE id=?').run(scope);
  expect((await list({ missing })).total).toBe(1);
});

it('keeps open, ordered and received copies separate before grouping by target', async () => {
  const { db, database, binder, list } = await setup();
  const scope = binder.version.binderId;
  const exact = {
    kind: 'exact-card',
    cardId: cardIdSchema.parse('squirtle'),
    startsNewPage: false,
  } as const;
  const generic = { kind: 'pokemon', pokemonNumber: 7, startsNewPage: false } as const;
  await insertBinderEntries(
    db,
    'a',
    binder.version.id,
    { page: 0, row: 0, column: 0 },
    [exact, exact, exact, exact, generic, generic, { kind: 'reserved', label: 'Divider' }],
    binder.version.revision,
  );
  database
    .prepare(
      `UPDATE binder_slots SET assigned_card_id='squirtle' WHERE binder_page_id IN (SELECT id FROM binder_pages WHERE binder_version_id=? AND position=0) AND row_index=0 AND column_index=0`,
    )
    .run(binder.version.id);
  database
    .prepare(
      `UPDATE binder_slots SET ordered_card_id='squirtle',ordered_at=2 WHERE binder_page_id IN (SELECT id FROM binder_pages WHERE binder_version_id=? AND position<2) AND row_index=0 AND column_index=1`,
    )
    .run(binder.version.id);
  await setWanted(db, 'a', 'squirtle', scope, true);
  const criteria = { scope, missing: 'true' };
  const result = await list(criteria);
  expect(result.total).toBe(4);
  expect(new Set(result.entries.map((e) => e.key)).size).toBe(4);
  const orders = await list({ ...criteria, placement: 'ordered' });
  expect(orders.total).toBe(2);
  expect(orders.entries.every((e) => e.orderedCount === 1 && e.card?.id === 'squirtle')).toBe(true);
  const gaps = await list({ ...criteria, placement: 'not-placed' });
  expect(gaps.total).toBe(2);
  expect(gaps.entries.find((e) => e.cardId)).toMatchObject({
    unfilled: 2,
    page: 1,
    card: { id: 'squirtle' },
  });
  expect(gaps.entries.find((e) => !e.cardId)).toMatchObject({ unfilled: 1, page: 2 });
  expect((await list({ scope })).entries[0]).toMatchObject({ placedCount: 1, orderedCount: 2 });
});

it('returns searchable directory names, representative art and destination keys for generic targets', async () => {
  const { db, database, binder, list } = await setup();
  database.exec(`INSERT INTO catalogue_sets(set_id,language,set_name,abbreviation,abbreviation_source,updated_at) VALUES('base','en','Base','BS','tcgdex',1);
 UPDATE catalogue_cards SET artist='Asako Ito',artist_key='asakoito' WHERE id='squirtle';
 UPDATE catalogue_cards SET name='Lillie''s Chikorita',trainer_key='lillie' WHERE id='chikorita';`);
  await insertBinderEntries(
    db,
    'a',
    binder.version.id,
    { page: 0, row: 0, column: 0 },
    [
      { kind: 'illustrator', key: 'asakoito', startsNewPage: false },
      { kind: 'trainer', key: 'lillie', startsNewPage: false },
      { kind: 'set', setId: 'base', setLanguage: 'en', startsNewPage: false },
      { kind: 'energy', key: 'fire', startsNewPage: false },
    ],
    binder.version.revision,
  );
  const find = async (q: string) => (await list({ missing: 'true', q })).entries;
  expect(await find('Asako Ito')).toMatchObject([
    {
      name: 'Asako Ito',
      groupKey: 'asakoito',
      targetKind: 'illustrator',
      card: { id: 'squirtle' },
      cardId: null,
    },
  ]);
  expect(await find('Lillie')).toMatchObject([
    { name: 'Lillie', groupKey: 'lillie', targetKind: 'trainer', card: { id: 'chikorita' } },
  ]);
  expect(await find('Base')).toMatchObject([
    { name: 'Base', setId: 'base', language: 'en', targetKind: 'set', card: { id: 'squirtle' } },
  ]);
  expect(await find('Fire Energy')).toMatchObject([
    { name: 'Fire Energy', groupKey: 'fire', targetKind: 'energy', card: null, page: 1 },
  ]);
  database
    .prepare(
      `UPDATE binder_slots SET ordered_card_id='squirtle',ordered_at=2
     WHERE binder_page_id IN (SELECT id FROM binder_pages WHERE binder_version_id=?) AND group_kind='illustrator'`,
    )
    .run(binder.version.id);
  expect(await find('Asako Ito')).toMatchObject([{ cardId: 'squirtle', orderedCount: 1 }]);
  expect(await find('63')).toMatchObject([{ cardId: 'squirtle' }]);
});

it('pages species by Pokédex number without dropping entries', async () => {
  const { db, list } = await setup();
  const book = await createBinder(db, 'a', 'Species', { kind: '2x2', rows: 2, columns: 2 }, 52);
  await insertBinderEntries(
    db,
    'a',
    book.version.id,
    { page: 0, row: 0, column: 0 },
    Array.from({ length: 52 }, (_, i) => ({
      kind: 'pokemon' as const,
      pokemonNumber: i + 1,
      startsNewPage: false,
    })),
    book.version.revision,
  );
  const criteria = { missing: 'true', sort: 'pokedex' };
  const first = await list(criteria);
  const last = await list({ ...criteria, offset: '48' });
  expect(first.nextOffset).toBe(48);
  expect(last.nextOffset).toBeNull();
  expect([...first.entries, ...last.entries].map((e) => e.pokedexNumber)).toEqual(
    Array.from({ length: 52 }, (_, i) => i + 1),
  );
  expect((await list({ ...criteria, offset: '52' })).total).toBe(52);
  for (const q of ['7', '007', '#7', '#007']) {
    expect((await list({ ...criteria, q })).entries).toMatchObject([{ pokedexNumber: 7 }]);
  }
});

it('previews energy with a visible representative or a compatible same-binder want', async () => {
  const { db, database, binder, list } = await setup();
  database.exec(`INSERT INTO catalogue_cards(id,name,language,category,set_id,set_name,number,number_sort,energy_key,owner_id,created_at,updated_at) VALUES
 ('private-fire','Fire Energy','en','energy','base','Base','0',0,'fire','b',1,1),
 ('fire','Fire Energy','en','energy','base','Base','2',2,'fire',NULL,1,1),
 ('fire-want','Fire Energy','en','energy','base','Base','10',10,'fire',NULL,1,1),
 ('water','Water Energy','en','energy','base','Base','11',11,'water',NULL,1,1);`);
  await insertBinderEntries(
    db,
    'a',
    binder.version.id,
    { page: 0, row: 0, column: 0 },
    [
      { kind: 'energy', key: 'fire', startsNewPage: false },
      { kind: 'energy', key: 'all', startsNewPage: false },
      { kind: 'exact-card', cardId: cardIdSchema.parse('fire-want'), startsNewPage: false },
      { kind: 'exact-card', cardId: cardIdSchema.parse('fire'), startsNewPage: false },
    ],
    binder.version.revision,
  );
  const missing = { missing: 'true', sort: 'set' };
  const initial = await list(missing);
  expect(initial.entries.filter((e) => e.cardId).map((e) => e.number)).toEqual(['2', '10']);
  expect(initial.entries.filter((e) => !e.cardId).map((e) => e.card?.id)).toEqual(['fire', 'fire']);
  await setWanted(db, 'a', 'water', binder.version.binderId, true);
  const water = await list(missing);
  expect(water.entries.find((e) => e.groupKey === 'all')?.card?.id).toBe('water');
  expect(water.entries.find((e) => e.groupKey === 'fire')?.card?.id).toBe('fire');
  await setWanted(db, 'a', 'fire-want', binder.version.binderId, true);
  expect((await list(missing)).entries.find((e) => e.groupKey === 'fire')?.card?.id).toBe(
    'fire-want',
  );
});

it('keeps Missing in pocket order and allows an explicit binder sort on Wanted', async () => {
  const { db, binder, list } = await setup();
  const scope = binder.version.binderId;
  await insertBinderEntries(
    db,
    'a',
    binder.version.id,
    { page: 0, row: 0, column: 0 },
    [7, 152, 1, 4, 152, 25].map((pokemonNumber) => ({
      kind: 'pokemon' as const,
      pokemonNumber,
      startsNewPage: false,
    })),
    binder.version.revision,
  );
  await setWanted(db, 'a', 'chikorita', scope, true);
  await setWanted(db, 'a', 'squirtle', scope, true);
  await setWanted(db, 'a', 'chikorita', null, true);
  const missing = { missing: 'true', scope };
  expect((await list(missing)).entries.map((e) => e.pokedexNumber)).toEqual([7, 152, 1, 4, 25]);
  expect((await list({ ...missing, sort: 'name' })).entries[0]?.name).toBe('Bulbasaur');
  expect((await list({ ...missing, offset: '3' })).entries.map((e) => e.pokedexNumber)).toEqual([
    4, 25,
  ]);
  expect((await list({ sort: 'binder' })).entries.map((e) => [e.scope, e.cardId])).toEqual([
    [scope, 'squirtle'],
    [scope, 'chikorita'],
    ['general', 'chikorita'],
  ]);
  expect((await list({ scope, sort: 'name' })).entries.map((e) => e.cardId)).toEqual([
    'chikorita',
    'squirtle',
  ]);
});

it('sorts a replacement by Pokédex number even when its pocket holds another printing', async () => {
  const { db, database, binder, list } = await setup();
  const scope = binder.version.binderId;
  database.exec(`INSERT INTO catalogue_cards(id,name,language,category,set_id,set_name,number,pokedex_number,created_at,updated_at)
    VALUES ('replacement','Squirtle','en','pokemon','other','Other','1',7,1,1)`);
  await insertBinderEntries(
    db,
    'a',
    binder.version.id,
    { page: 0, row: 0, column: 0 },
    [
      { kind: 'exact-card', cardId: cardIdSchema.parse('chikorita'), startsNewPage: false },
      { kind: 'exact-card', cardId: cardIdSchema.parse('squirtle'), startsNewPage: false },
    ],
    binder.version.revision,
  );
  database
    .prepare("UPDATE binder_slots SET assigned_card_id=card_id WHERE card_id='squirtle'")
    .run();
  await setWanted(db, 'a', 'chikorita', scope, true);
  await setWanted(db, 'a', 'replacement', scope, true);
  const queries: Record<string, string>[] = [{}, { scope }];
  for (const query of queries) {
    expect((await list(query)).entries.map((e) => e.cardId)).toEqual(['replacement', 'chikorita']);
  }
  expect((await list({ scope, sort: 'binder' })).entries.map((e) => e.cardId)).toEqual([
    'chikorita',
    'replacement',
  ]);
});

import {
  ENERGY_GROUPS,
  energyGroupName,
  GALLERY_PAGE_SIZE,
  NATIONAL_POKEDEX,
  trainerOf,
  wantedListSchema,
  type WantedQuery,
} from '@pokedex/shared';
import { preferredArtistName, type ArtistSpelling } from './artists';
import { listNationalPokedexCoverage, resolveCatalogueCards } from './catalogue';
import { rankedGroups } from './groups';
import { listIllustrators } from './illustrators';

const activePockets = `
 FROM binders b
 JOIN binder_pages p ON p.binder_version_id=b.active_version_id
 JOIN binder_slots s ON s.binder_page_id=p.id
 WHERE b.owner_id=?1 AND (?2='all' OR b.id=?2) AND s.assigned_card_id IS NULL`;

// Resolve names before applying search and pagination, including trainer aliases and
// alternate spellings that only the shared TypeScript normalisers understand.
async function groupNames(db: D1Database, ownerId: string, scope: string) {
  const rows = await db
    .prepare(
      `
    WITH targets AS (SELECT DISTINCT s.group_kind, s.group_key ${activePockets} AND s.group_kind IS NOT NULL)
    SELECT 'illustrator' AS kind, c.artist_key AS key, c.artist AS name, count(*) AS cards
    FROM catalogue_cards c WHERE c.is_active=1 AND c.is_custom=0 AND c.artist IS NOT NULL
      AND (c.owner_id IS NULL OR c.owner_id=?1)
      AND c.artist_key IN (SELECT group_key FROM targets WHERE group_kind='illustrator')
    GROUP BY c.artist_key, c.artist
    UNION ALL
    SELECT 'trainer', c.trainer_key, min(c.name), count(*)
    FROM catalogue_cards c WHERE c.is_active=1 AND (c.owner_id IS NULL OR c.owner_id=?1)
      AND c.trainer_key IN (SELECT group_key FROM targets WHERE group_kind='trainer')
    GROUP BY c.trainer_key`,
    )
    .bind(ownerId, scope)
    .all<{ kind: string; key: string; name: string; cards: number }>();
  const names = new Map(ENERGY_GROUPS.map((key) => ['energy:' + key, energyGroupName(key)]));
  const artists = new Map<string, ArtistSpelling[]>();
  for (const row of rows.results) {
    if (row.kind === 'trainer')
      names.set('trainer:' + row.key, trainerOf(row.name)?.name ?? row.key);
    else artists.set(row.key, [...(artists.get(row.key) ?? []), row]);
  }
  for (const [key, spellings] of artists)
    names.set('illustrator:' + key, preferredArtistName(spellings));
  return JSON.stringify(Object.fromEntries(names));
}

const speciesNames = JSON.stringify(NATIONAL_POKEDEX.map((p) => p.name));

// A received copy in a different pocket must never hide a gap. Filter the
// physical pockets first, then count identical targets within each binder.
// The pocket address uses the same 20 × 20 stride as Activity.
// Include the incoming printing in the key so it cannot absorb an open gap.
const listing = `WITH gaps AS (
 SELECT b.id AS binderId, b.name AS binderName, min(p.position)+1 AS page,
   b.updated_at AS binderUpdated, min(p.position*400+s.row_index*20+s.column_index) AS pocket,
   json_array(b.id,s.entry_kind,s.card_id,s.pokemon_number,s.set_id,s.set_language,
     s.group_kind,s.group_key,s.energy_group,s.ordered_card_id) AS key,
   CASE WHEN s.set_id IS NOT NULL THEN 'set' WHEN s.energy_group IS NOT NULL THEN 'energy'
        ELSE coalesce(s.group_kind,s.entry_kind) END AS targetKind,
   coalesce(s.ordered_card_id,s.card_id) AS cardId,s.pokemon_number,s.set_id,
   s.set_language,coalesce(s.group_key,s.energy_group) AS groupKey,
   count(*) AS unfilled,count(s.ordered_card_id) AS orderedCount
 ${activePockets}
   AND (s.entry_kind IN ('pokemon','exact-card') OR s.set_id IS NOT NULL OR s.group_kind IS NOT NULL OR s.energy_group IS NOT NULL)
   AND (?3='all' OR (?3='ordered' AND s.ordered_card_id IS NOT NULL)
        OR (?3='not-placed' AND s.ordered_card_id IS NULL))
 GROUP BY key
), targets AS (
 SELECT g.binderUpdated,g.pocket,g.key,g.binderId,g.binderName,g.page,g.cardId,CASE WHEN g.cardId IS NOT NULL THEN 'exact-card' ELSE g.targetKind END AS targetKind,g.unfilled,g.orderedCount,g.groupKey,
   coalesce(c.pokedex_number,g.pokemon_number) AS pokedexNumber,
   coalesce(c.set_id,g.set_id) AS setId,coalesce(c.language,g.set_language) AS language,
   c.number,c.number_sort,coalesce(cc.quantity,0) AS ownedQuantity,
   coalesce(c.set_name,m.set_name,(SELECT min(sc.set_name) FROM catalogue_cards sc
     WHERE g.set_id IS NOT NULL AND sc.set_id=g.set_id AND sc.language=g.set_language
       AND (sc.owner_id IS NULL OR sc.owner_id=?1)),g.set_id) AS setName,
   CASE WHEN g.pokemon_number IS NOT NULL THEN json_extract(?4,'$['||(g.pokemon_number-1)||']')
     ELSE coalesce(n.value,g.groupKey) END AS targetName, c.name AS cardName
 FROM gaps g
 LEFT JOIN catalogue_cards c ON c.id=g.cardId AND (c.owner_id IS NULL OR c.owner_id=?1)
 LEFT JOIN collection_cards cc ON cc.card_id=c.id AND cc.owner_id=?1
 LEFT JOIN catalogue_sets m ON m.set_id=g.set_id AND m.language=g.set_language
 LEFT JOIN json_each(?5) n ON g.groupKey IS NOT NULL AND n.key=g.targetKind||':'||g.groupKey
 WHERE g.cardId IS NULL OR c.id IS NOT NULL
), filtered AS (
 SELECT *,coalesce(cardName,targetName,setName,'Unavailable card') AS name FROM targets
 WHERE instr(lower(coalesce(cardName,'')||' '||coalesce(targetName,'')||' '||coalesce(setName,'')||' '||
   coalesce(number,'')||' '||binderName),lower(?6))>0 OR pokedexNumber=?7
)`;

interface Gap {
  key: string;
  binderId: string;
  cardId: string | null;
  groupKey: string | null;
  targetKind: string;
  setId: string | null;
  language: string | null;
  pokedexNumber: number | null;
}

// Only a mark in this binder can override a directory preview. Already placed
// and incoming cards remain on Wanted until removed, but are poor suggestions.
async function matchingWants(db: D1Database, ownerId: string, gaps: Gap[]) {
  const rows = await db
    .prepare(
      `
 WITH targets AS (
   SELECT value->>'$.key' AS key,value->>'$.binderId' AS binderId,value->>'$.targetKind' AS kind,
     value->>'$.pokedexNumber' AS dex,value->>'$.setId' AS setId,value->>'$.language' AS language,
     value->>'$.groupKey' AS groupKey FROM json_each(?2)
 ), taken AS MATERIALIZED (
   SELECT b.id AS binderId,coalesce(s.assigned_card_id,s.ordered_card_id) AS cardId
   FROM binders b JOIN binder_pages p ON p.binder_version_id=b.active_version_id
   JOIN binder_slots s ON s.binder_page_id=p.id
   WHERE b.owner_id=?1 AND b.id IN (SELECT binderId FROM targets)
     AND (s.assigned_card_id IS NOT NULL OR s.ordered_card_id IS NOT NULL)
 ), ranked AS (
   SELECT t.key,c.id,row_number() OVER(PARTITION BY t.key ORDER BY w.created_at DESC,c.id) AS rank
   FROM targets t JOIN wanted_cards w ON w.owner_id=?1 AND w.scope=t.binderId
   JOIN catalogue_cards c ON c.id=w.card_id AND (c.owner_id IS NULL OR c.owner_id=?1)
   LEFT JOIN taken ON taken.binderId=t.binderId AND taken.cardId=c.id
   WHERE taken.cardId IS NULL AND c.is_active=1 AND (
     (t.kind='pokemon' AND c.category='pokemon' AND c.pokedex_number=t.dex)
     OR (t.kind='set' AND c.set_id=t.setId AND c.language=t.language)
     OR (t.kind='illustrator' AND c.artist_key=t.groupKey)
     OR (t.kind='energy' AND c.category='energy' AND (t.groupKey='all' OR c.energy_key=t.groupKey))
     OR (t.kind='trainer' AND c.trainer_key=t.groupKey))
 ) SELECT key,id FROM ranked WHERE rank=1`,
    )
    .bind(ownerId, JSON.stringify(gaps))
    .all<{ key: string; id: string }>();
  return new Map(rows.results.map((r) => [r.key, r.id]));
}

async function previews(db: D1Database, ownerId: string, gaps: Gap[]) {
  const generic = gaps.filter((g) => !g.cardId);
  if (!generic.length) return new Map<string, string>();
  const ids = await matchingWants(db, ownerId, generic);
  const remaining = generic.filter((g) => !ids.has(g.key));
  const numbers = remaining.flatMap((g) => (g.pokedexNumber ? [g.pokedexNumber] : []));
  const artists = remaining.flatMap((g) =>
    g.targetKind === 'illustrator' && g.groupKey ? [g.groupKey] : [],
  );
  const trainers = remaining.flatMap((g) =>
    g.targetKind === 'trainer' && g.groupKey ? [g.groupKey] : [],
  );
  const sets = remaining.flatMap((g) => (g.setId ? [`${g.language}:${g.setId}`] : []));
  const energy = remaining.flatMap((g) =>
    g.targetKind === 'energy' && g.groupKey ? [g.groupKey] : [],
  );
  const specificEnergy = energy.filter((key) => key !== 'all');
  const [dex, illustrators, trainerCards, setCards, energyCards, anyEnergy] = await Promise.all([
    numbers.length ? listNationalPokedexCoverage(db, ownerId, numbers) : [],
    artists.length ? listIllustrators(db, ownerId, artists) : [],
    trainers.length ? rankedGroups(db, ownerId, 'trainer', trainers) : [],
    sets.length ? rankedGroups(db, ownerId, 'set', sets) : [],
    specificEnergy.length ? rankedGroups(db, ownerId, 'energy', specificEnergy) : [],
    energy.includes('all') ? rankedGroups(db, ownerId, 'any-energy') : [],
  ]);
  for (const gap of remaining) {
    let id: string | undefined;
    switch (gap.targetKind) {
      case 'pokemon':
        id = dex.find((d) => d.number === gap.pokedexNumber)?.representative.cardId;
        break;
      case 'illustrator':
        id = illustrators.find((a) => a.key === gap.groupKey)?.representative.id;
        break;
      case 'trainer':
        id = trainerCards.find((t) => t.group_key === gap.groupKey)?.id;
        break;
      case 'energy':
        id =
          gap.groupKey === 'all'
            ? anyEnergy[0]?.id
            : energyCards.find((e) => e.group_key === gap.groupKey)?.id;
        break;
      case 'set':
        id = setCards.find((s) => s.group_key === `${gap.language}:${gap.setId}`)?.id;
        break;
    }
    if (id) ids.set(gap.key, id);
  }
  return ids;
}

export async function listMissing(db: D1Database, ownerId: string, query: WantedQuery) {
  const order =
    query.sort === 'binder'
      ? 'binderUpdated DESC,binderId,pocket,'
      : query.sort === 'set'
        ? 'setName IS NULL,setName COLLATE NOCASE,number_sort IS NULL,number_sort,number,'
        : query.sort === 'pokedex'
          ? 'pokedexNumber IS NULL,pokedexNumber,'
          : '';
  const dexQuery = /^#?0*([1-9]\d{0,3})$/.exec(query.q)?.[1];
  const values = [
    ownerId,
    query.scope,
    query.placement,
    speciesNames,
    await groupNames(db, ownerId, query.scope),
    query.q,
    dexQuery ? Number(dexQuery) : null,
  ];
  const page = await db
    .prepare(
      `${listing} SELECT *,count(*) OVER() AS total FROM filtered ORDER BY ${order}name COLLATE NOCASE,key LIMIT ${GALLERY_PAGE_SIZE} OFFSET ?8`,
    )
    .bind(...values, query.offset)
    .all<Gap & { total: number }>();
  const rows = page.results;
  const total =
    rows[0]?.total ??
    (query.offset
      ? await db
          .prepare(`${listing} SELECT count(*) AS total FROM filtered`)
          .bind(...values)
          .first<number>('total')
      : 0) ??
    0;
  const ids = await previews(db, ownerId, rows);
  const cardIds = [
    ...new Set(rows.flatMap((g) => (g.cardId ? [g.cardId] : [])).concat([...ids.values()])),
  ];
  const cards = new Map(
    (await resolveCatalogueCards(db, ownerId, cardIds, true, true)).map((c) => [String(c.id), c]),
  );
  return wantedListSchema.parse({
    entries: rows.map((g) => {
      const id = g.cardId ?? ids.get(g.key);
      const card = id ? (cards.get(id) ?? null) : null;
      return {
        ...g,
        scope: g.binderId,
        manual: false,
        placedCount: 0,
        createdAt: 0,
        card,
        imageLowUrl: card?.imageLowUrl ?? null,
      };
    }),
    total,
    nextOffset: query.offset + rows.length < total ? query.offset + rows.length : null,
  });
}

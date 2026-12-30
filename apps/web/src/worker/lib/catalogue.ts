import { trainerCharacterCardIds } from './trainer-dex';
import { catalogueRestartPending, restoreUnappliedCatalogueRun } from './catalogue-recovery';
import { catalogueWorkflowId } from './catalogue-workflow-id';
import {
  cardIdSchema,
  FRAME_TYPE_RAW_NAMES,
  frameTypeFor,
  languageSchema,
  NATIONAL_POKEDEX,
  NATIONAL_POKEDEX_SIZE,
  artistKey,
  energyOf,
  pokedexNumberFromCardName,
  normalizePokemonSearchText,
  trainerOf,
  RARITY_KEY_RAW_VALUES,
  rarityKeyFor,
  type CatalogueBrief,
  type CatalogueCardView,
  type CatalogueDetailView,
  type CatalogueSet,
  type IllustratorRepresentative,
  type FrameType,
  type LanguageCode,
  type RarityKey,
  type Region,
  type SetCodeClash,
  type SetCodeSource,
} from '@pokedex/shared';
import { z } from 'zod';
import { artistSpellings } from './artists';
import { groupRepresentative, rankedGroups } from './groups';
import { getFavorites, setFavoriteKey } from './settings';
import { base64UrlDecode, base64UrlEncode } from './crypto';
import { escapedFtsQuery, isoFromSeconds, newId, nowSeconds, scalarCount } from './db';
import { ApplicationError, describeError } from './log';

interface CardRow {
  pokedex_number: number | null;
  id: string;
  name: string;
  language: LanguageCode;
  category: CatalogueBrief['category'];
  set_id: string;
  set_name: string;
  release_date: string | null;
  number: string;
  number_sort: number | null;
  supertype: string | null;
  subtype: string | null;
  species: string | null;
  rarity: string | null;
  artist: string | null;
  types: string | null;
  set_abbreviation: string | null;
  is_active: number;
  is_custom: number;
  updated_at: number;
  source_provider: string | null;
  source_id: string | null;
  source_updated_at: number | null;
  notes: string | null;
  quantity: number | null;
  has_order: number;
  collection_updated_at: number | null;
  collection_revision: number | null;
  collection_added_order: number | null;
  low_key: string | null;
  high_key: string | null;
  price_source: 'tcgplayer' | 'cardmarket' | null;
  price_native_micros: number | null;
  price_native_currency: string | null;
  price_source_captured_at: number | null;
  price_fx_date: string | null;
  price_aud_micros: number | null;
}

export function catalogueSyncLanguage(value: unknown): LanguageCode {
  const requested = languageSchema.safeParse(value);
  return requested.success ? requested.data : 'en';
}

export interface CatalogueFilters {
  sort?: 'release';
  query?: string;
  language?: LanguageCode;
  category?: CatalogueBrief['category'];
  owned?: boolean;
  limit: number;
  offset: number;
  setId?: string;
  species?: string;
  artist?: string;
  /** A trainer's Pokémon, by trainer key (see trainerOf). */
  trainer?: string;
  character?: string;
  /** Energy cards: 'all', 'special' or a basic type (see energyOf). */
  energy?: string;
  /** The printed card number, matched like a numeric search (leading zeros and any
   * set total ignored), so it narrows a name search to one printing. */
  cardNumber?: string;
  pokedexNumber?: number;
  cursor?: string | null;
  includePokemonNumber?: boolean;
  includeArtRevision?: boolean;
  includeOrdered?: boolean;
  frameTypes?: FrameType[];
  region?: Region;
  rarityKeys?: RarityKey[];
  setIds?: string[];
}

const catalogueCursorSchema = z
  .object({
    ownershipRank: z.union([z.literal(0), z.literal(1)]),
    additionRank: z.number().int().nonpositive(),
    releaseMissing: z.union([z.literal(0), z.literal(1)]),
    releaseDate: z.string(),
    setName: z.string(),
    setId: z.string(),
    numberSortMissing: z.union([z.literal(0), z.literal(1)]),
    numberSort: z.number().int(),
    number: z.string(),
    name: z.string(),
    id: z.string().min(1).max(128),
    filterKey: z.string(),
    total: z.number().int().nonnegative(),
  })
  .strict();
type CatalogueCursor = z.infer<typeof catalogueCursorSchema>;

function encodeCatalogueCursor(row: CardRow, filterKey: string, total: number): string {
  return base64UrlEncode(
    new TextEncoder().encode(
      JSON.stringify({
        ownershipRank: (row.quantity ?? 0) > 0 ? 0 : 1,
        additionRank: (row.quantity ?? 0) > 0 ? -(row.collection_added_order ?? 0) : 0,
        releaseMissing: row.release_date ? 0 : 1,
        releaseDate: row.release_date || '',
        setName: row.set_name,
        setId: row.set_id,
        numberSortMissing: row.number_sort === null ? 1 : 0,
        numberSort: row.number_sort ?? 0,
        number: row.number,
        name: row.name,
        id: row.id,
        filterKey,
        total,
      } satisfies CatalogueCursor),
    ),
  );
}

function decodeCatalogueCursor(value: string | null | undefined): CatalogueCursor | null {
  if (!value) return null;
  try {
    const decoded: unknown = JSON.parse(new TextDecoder().decode(base64UrlDecode(value)));
    const parsed = catalogueCursorSchema.safeParse(decoded);
    if (!parsed.success) throw new ApplicationError('invalid_catalogue_cursor', 400);
    return parsed.data;
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw new ApplicationError('invalid_catalogue_cursor', 400);
  }
}

export interface ImportedCard {
  sourceId: string;
  checksum: string;
  sourceUpdatedAt: number;
  name: string;
  language: LanguageCode;
  category: CatalogueBrief['category'];
  setId: string;
  setName: string;
  number: string;
  numberSort?: number | null;
  supertype?: string | null;
  subtype?: string | null;
  species?: string | null;
  rarity?: string | null;
  artist?: string | null;
  releaseDate?: string | null;
  pokedexNumber?: number | null;
  types?: string[] | null;
  /** The illustrator and trainer groups the card belongs to (see artistKey, trainerOf). */
  artistKey?: string | null;
  trainerKey?: string | null;
  /** The energy group an energy card belongs to (see energyOf). */
  energyKey?: string | null;
}

/** The group keys a card is matched on, from its illustrator and name. */
export function cardGroupKeys(card: { artist?: string | null; name: string; category: string }): {
  artistKey: string | null;
  trainerKey: string | null;
  energyKey: string | null;
} {
  const artist = card.artist?.trim() ? artistKey(card.artist) : '';
  return {
    artistKey: artist || null,
    trainerKey: card.category === 'pokemon' ? (trainerOf(card.name)?.key ?? null) : null,
    energyKey: energyOf(card.name, card.category),
  };
}

const tcgdexCardSchema = z
  .object({
    id: z.string().trim().min(1).max(256),
    localId: z.union([z.string(), z.number()]).transform(String),
    name: z.string().trim().min(1).max(200),
    category: z.enum(['Pokemon', 'Trainer', 'Energy']),
    illustrator: z.string().trim().max(200).nullable().optional(),
    rarity: z.string().trim().max(120).nullable().optional(),
    updated: z.string().datetime({ offset: true }).optional(),
    updatedAt: z.string().datetime({ offset: true }).optional(),
    dexId: z.array(z.number().int().positive()).optional(),
    types: z.array(z.string()).optional(),
    trainerType: z.string().nullable().optional(),
    energyType: z.string().nullable().optional(),
    set: z
      .object({
        id: z.string().trim().min(1).max(128),
        name: z.string().trim().min(1).max(200),
        logo: z.string().url().nullable().optional(),
        symbol: z.string().url().nullable().optional(),
        releaseDate: z.string().date().nullable().optional(),
        serie: z
          .object({ id: z.string().trim().min(1).max(128) })
          .passthrough()
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

// TCG Pocket is out of scope (PRODUCT.md); its sets slip past the logo/symbol
// check when the CDN doesn't resolve, so the id shape and serie id back it up.
const POCKET_SET_ID_PATTERN = /^[AB]\d+[a-z]?$/u;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Text(value: string): Promise<string> {
  return hex(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
  );
}

function numericCardNumber(value: string): number | null {
  const matched = value.match(/\d+/u)?.at(0);
  if (!matched) return null;
  const parsed = Number.parseInt(matched, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function isPocketCard(card: z.infer<typeof tcgdexCardSchema>): boolean {
  return (
    [card.set.logo, card.set.symbol].some((value) => value?.includes('/tcgp/') === true) ||
    card.set.serie?.id === 'tcgp' ||
    POCKET_SET_ID_PATTERN.test(card.set.id)
  );
}

export async function transformTcgdexCard(
  value: unknown,
  language: LanguageCode,
  releaseDate?: string | null,
): Promise<ImportedCard | null> {
  const parsed = tcgdexCardSchema.safeParse(value);
  if (!parsed.success) throw new Error('tcgdex_card_invalid');
  const card = parsed.data;
  if (isPocketCard(card)) return null;
  const category =
    card.category === 'Pokemon' ? 'pokemon' : card.category === 'Trainer' ? 'trainer' : 'energy';
  const sourceUpdated = card.updated ?? card.updatedAt;
  const sourceUpdatedAt = sourceUpdated ? Math.floor(Date.parse(sourceUpdated) / 1000) : 0;
  // Some sets arrive with no Pokédex ids at all; without one a card can't be found
  // from its Pokémon, so the name stands in.
  const pokedexNumber = card.dexId?.length
    ? Math.min(...card.dexId)
    : category === 'pokemon'
      ? pokedexNumberFromCardName(card.name)
      : null;
  const effectiveReleaseDate = releaseDate ?? card.set.releaseDate ?? null;
  const checksum = await sha256Text(
    JSON.stringify({ provider: 'tcgdex', language, card, releaseDate: effectiveReleaseDate }),
  );
  return {
    sourceId: card.id,
    checksum,
    sourceUpdatedAt,
    name: card.name,
    language,
    category,
    setId: card.set.id,
    setName: card.set.name,
    number: card.localId,
    numberSort: numericCardNumber(card.localId),
    supertype: card.category,
    subtype:
      category === 'pokemon'
        ? card.types?.join(', ') || null
        : category === 'trainer'
          ? (card.trainerType ?? null)
          : (card.energyType ?? null),
    species: category === 'pokemon' ? card.name : null,
    rarity: card.rarity ?? null,
    artist: card.illustrator ?? null,
    releaseDate: effectiveReleaseDate,
    pokedexNumber,
    types: card.types?.length ? card.types : null,
    ...cardGroupKeys({ artist: card.illustrator, name: card.name, category }),
  };
}

export async function setImportedCardReleaseDate(
  card: ImportedCard,
  releaseDate: string | null,
): Promise<ImportedCard> {
  return {
    ...card,
    releaseDate,
    checksum: await sha256Text(JSON.stringify({ ...card, checksum: null, releaseDate })),
  };
}

export interface SyncInput {
  provider: 'tcgdex';
  language: LanguageCode;
  cards: ImportedCard[];
  allowDestructiveDrop?: boolean;
  complete?: boolean;
}

export interface CatalogueSourceEntry {
  cardId: string;
  provider: 'tcgdex';
  sourceId: string;
  language: LanguageCode;
  sourceUpdatedAt: number;
  sourceChecksum: string;
}

const sourceCursorSchema = z
  .object({
    cardId: z.string().min(1).max(128),
    language: languageSchema,
    sourceId: z.string().min(1).max(256),
  })
  .strict();
type SourceCursor = z.infer<typeof sourceCursorSchema>;

function encodeSourceCursor(cursor: SourceCursor): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(cursor)));
}

function decodeSourceCursor(cursor: string | null): SourceCursor | null {
  if (!cursor) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(base64UrlDecode(cursor)));
    const result = sourceCursorSchema.safeParse(parsed);
    if (!result.success) throw new ApplicationError('invalid_catalogue_source_cursor', 400);
    return result.data;
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw new ApplicationError('invalid_catalogue_source_cursor', 400);
  }
}

// Custom cards are filtered by owner even though only tcgdex sources are
// listed: nothing stops a custom card from carrying a tcgdex source row, and
// its id alone would reveal that another user's private card exists.
export async function listCatalogueSources(
  db: D1Database,
  ownerId: string,
  cursor: string | null,
  limit: number,
): Promise<{ entries: CatalogueSourceEntry[]; cursor: string | null }> {
  const decoded = decodeSourceCursor(cursor);
  const query = decoded
    ? `SELECT s.card_id, s.provider, s.source_id, s.language, s.source_updated_at, s.checksum
       FROM card_sources s JOIN catalogue_cards c ON c.id = s.card_id
       WHERE s.provider = 'tcgdex' AND s.active = 1 AND c.is_active = 1
         AND (c.owner_id IS NULL OR c.owner_id = ?5)
         AND (s.card_id > ?1 OR (s.card_id = ?1 AND s.language > ?2) OR (s.card_id = ?1 AND s.language = ?2 AND s.source_id > ?3))
       ORDER BY s.card_id, s.language, s.source_id LIMIT ?4`
    : `SELECT s.card_id, s.provider, s.source_id, s.language, s.source_updated_at, s.checksum
       FROM card_sources s JOIN catalogue_cards c ON c.id = s.card_id
       WHERE s.provider = 'tcgdex' AND s.active = 1 AND c.is_active = 1
         AND (c.owner_id IS NULL OR c.owner_id = ?2)
       ORDER BY s.card_id, s.language, s.source_id LIMIT ?1`;
  const statement = decoded
    ? db.prepare(query).bind(decoded.cardId, decoded.language, decoded.sourceId, limit + 1, ownerId)
    : db.prepare(query).bind(limit + 1, ownerId);
  const rows = await statement.all<{
    card_id: string;
    provider: string;
    source_id: string;
    language: LanguageCode;
    source_updated_at: number;
    checksum: string;
  }>();
  const hasNext = rows.results.length > limit;
  const page = rows.results.slice(0, limit);
  const entries = page.map((row) => ({
    cardId: row.card_id,
    provider: 'tcgdex' as const,
    sourceId: row.source_id,
    language: row.language,
    sourceUpdatedAt: row.source_updated_at,
    sourceChecksum: row.checksum,
  }));
  const last = entries.at(-1);
  return {
    entries,
    cursor:
      hasNext && last
        ? encodeSourceCursor({
            cardId: last.cardId,
            language: last.language,
            sourceId: last.sourceId,
          })
        : null,
  };
}

export async function resolveStagedCardId(
  existing: ReadonlyMap<string, string>,
  sourceId: string,
  language: LanguageCode,
): Promise<string> {
  return (
    existing.get(`${language}\u0000${sourceId}`) ??
    `card_${await sha256Text(`tcgdex\u0000${language}\u0000${sourceId}`)}`
  );
}

export async function beginStagedCatalogueRun(
  db: D1Database,
  language: LanguageCode,
  options: { runId?: string; complete?: boolean; objectKey?: string | null } = {},
): Promise<string> {
  const runId = options.runId ?? newId('sync');
  await db
    .prepare(
      `INSERT INTO sync_runs (id, provider, language, started_at, status, complete_source, object_key)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(id) DO NOTHING`,
    )
    .bind(
      runId,
      'tcgdex',
      language,
      nowSeconds(),
      'running',
      options.complete === false ? 0 : 1,
      options.objectKey ?? null,
    )
    .run();
  return runId;
}

const MAX_STAGE_JSON_BYTES = 1_500_000;
const MAX_STAGE_ROWS = 500;

interface StagedCard extends ImportedCard {
  cardId: string;
}

function physicalPrintingKey(card: {
  language: string;
  setName: string;
  number: string;
  name: string;
}): string {
  return [
    card.language,
    card.setName.toLocaleLowerCase('en'),
    card.number,
    card.name.toLocaleLowerCase('en'),
  ].join('\u0000');
}

function stageChunks(rows: StagedCard[]): StagedCard[][] {
  const chunks: StagedCard[][] = [];
  let current: StagedCard[] = [];
  let currentBytes = 2;
  for (const row of rows) {
    const rowBytes = new TextEncoder().encode(JSON.stringify(row)).byteLength + 1;
    if (rowBytes > MAX_STAGE_JSON_BYTES)
      throw new ApplicationError('catalogue_stage_row_too_large', 413);
    if (
      current.length > 0 &&
      (current.length >= MAX_STAGE_ROWS || currentBytes + rowBytes > MAX_STAGE_JSON_BYTES)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 2;
    }
    current.push(row);
    currentBytes += rowBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export async function stageCatalogueCards(
  db: D1Database,
  runId: string,
  cards: ImportedCard[],
): Promise<void> {
  const run = await db
    .prepare('SELECT language, status FROM sync_runs WHERE id = ?1')
    .bind(runId)
    .first<{ language: LanguageCode; status: string }>();
  if (!run || run.status !== 'running') throw new ApplicationError('staged_sync_not_running', 409);
  if (cards.some((card) => card.language !== run.language))
    throw new ApplicationError('language_mismatch', 400);
  const sourceIds = new Set<string>();
  for (const card of cards) {
    const key = `${card.language}\u0000${card.sourceId}`;
    if (sourceIds.has(key)) throw new ApplicationError('invalid_or_duplicate_source_id', 400);
    sourceIds.add(key);
  }
  const noExistingIds = new Map<string, string>();
  const physicalIds = new Map<string, string>();
  for (let offset = 0; offset < cards.length; offset += MAX_STAGE_ROWS) {
    const input = cards.slice(offset, offset + MAX_STAGE_ROWS);
    const existing = await db
      .prepare(
        `WITH candidate(value) AS (SELECT value FROM json_each(?1))
         SELECT card.id, card.language, card.set_name, card.number, card.name
         FROM catalogue_cards card
         WHERE card.is_custom = 0
           AND (card.language, lower(card.set_name), card.number, lower(card.name)) IN
             (SELECT json_extract(value, '$.language'), lower(json_extract(value, '$.setName')),
                     json_extract(value, '$.number'), lower(json_extract(value, '$.name'))
              FROM candidate)
         UNION ALL
         SELECT staged.card_id AS id, staged.language, staged.set_name, staged.number, staged.name
         FROM catalogue_stage_cards staged
         WHERE staged.run_id = ?2
           AND (staged.language, lower(staged.set_name), staged.number, lower(staged.name)) IN
             (SELECT json_extract(value, '$.language'), lower(json_extract(value, '$.setName')),
                     json_extract(value, '$.number'), lower(json_extract(value, '$.name'))
              FROM candidate)`,
      )
      .bind(
        JSON.stringify(
          input.map((card) => ({
            language: card.language,
            setName: card.setName,
            number: card.number,
            name: card.name,
          })),
        ),
        runId,
      )
      .all<{ id: string; language: string; set_name: string; number: string; name: string }>();
    for (const card of existing.results) {
      physicalIds.set(
        physicalPrintingKey({
          language: card.language,
          setName: card.set_name,
          number: card.number,
          name: card.name,
        }),
        card.id,
      );
    }
    const prepared = await Promise.all(
      input.map(async (card) => {
        const key = physicalPrintingKey(card);
        const cardId =
          physicalIds.get(key) ??
          (await resolveStagedCardId(noExistingIds, card.sourceId, card.language));
        physicalIds.set(key, cardId);
        return { ...card, cardId };
      }),
    );
    for (const chunk of stageChunks(prepared))
      await db
        .prepare(
          `INSERT INTO catalogue_stage_cards
          (run_id, source_id, card_id, checksum, source_updated_at, name, language, category,
           set_id, set_name, number, number_sort, supertype, subtype, species, rarity, artist,
           release_date, pokedex_number, types, artist_key, trainer_key, energy_key)
         SELECT ?1,
           json_extract(value, '$.sourceId'),
           COALESCE(
             (SELECT source.card_id FROM card_sources source
              WHERE source.provider = 'tcgdex'
                AND source.source_id = json_extract(value, '$.sourceId')
                AND source.language = json_extract(value, '$.language')),
             json_extract(value, '$.cardId')),
           json_extract(value, '$.checksum'), json_extract(value, '$.sourceUpdatedAt'),
           json_extract(value, '$.name'), json_extract(value, '$.language'),
           json_extract(value, '$.category'), json_extract(value, '$.setId'),
           json_extract(value, '$.setName'), json_extract(value, '$.number'),
           json_extract(value, '$.numberSort'), json_extract(value, '$.supertype'),
           json_extract(value, '$.subtype'), json_extract(value, '$.species'),
           json_extract(value, '$.rarity'), json_extract(value, '$.artist'),
           json_extract(value, '$.releaseDate'), json_extract(value, '$.pokedexNumber'),
           json_extract(value, '$.types'),
           json_extract(value, '$.artistKey'), json_extract(value, '$.trainerKey'),
           json_extract(value, '$.energyKey')
         FROM json_each(?2) WHERE true
         ON CONFLICT(run_id, source_id) DO UPDATE SET
           card_id = excluded.card_id, checksum = excluded.checksum,
           source_updated_at = excluded.source_updated_at, name = excluded.name,
           language = excluded.language, category = excluded.category, set_id = excluded.set_id,
           set_name = excluded.set_name, number = excluded.number,
           number_sort = excluded.number_sort, supertype = excluded.supertype,
           subtype = excluded.subtype, species = excluded.species, rarity = excluded.rarity,
           artist = excluded.artist, release_date = excluded.release_date,
           pokedex_number = excluded.pokedex_number, types = excluded.types,
           artist_key = excluded.artist_key, trainer_key = excluded.trainer_key,
           energy_key = excluded.energy_key`,
        )
        .bind(runId, JSON.stringify(chunk))
        .run();
  }
}

export async function failCatalogueSyncRun(
  db: D1Database,
  runId: string,
  message: string,
): Promise<void> {
  // Applying cards is atomic, but a later set-code or cleanup step can still fail.
  // Preserve the committed cards and mark the overall Workflow outcome accurately.
  await db
    .prepare(
      `UPDATE sync_runs SET completed_at=?1, status='failed', refusal_reason=COALESCE(refusal_reason,?2)
    WHERE id=?3 AND status IN ('running','complete')`,
    )
    .bind(nowSeconds(), message, runId)
    .run();
}

export async function latestCatalogueSyncRun(db: D1Database) {
  const row = await db
    .prepare(
      `SELECT id, status, started_at, completed_at, refusal_reason FROM sync_runs
     WHERE provider='tcgdex' AND language='en' AND complete_source=1
     ORDER BY started_at DESC, id DESC LIMIT 1`,
    )
    .first<{
      id: string;
      status: string;
      started_at: number;
      completed_at: number | null;
      refusal_reason: string | null;
    }>();
  if (!row) return null;
  const reason = row.refusal_reason ?? '';
  return {
    runId: row.id,
    workflowId: catalogueWorkflowId(row.id),
    status: row.status,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    failure: /overloaded|resources consumed/iu.test(reason)
      ? 'database_busy'
      : /timeout|aborted/iu.test(reason)
        ? 'provider_timeout'
        : /drop|reject/iu.test(reason)
          ? 'source_rejected'
          : 'sync_failed',
  };
}

export async function catalogueSyncHealth(
  db: D1Database,
  workflowStatus: (id: string) => Promise<string>,
) {
  const run = await latestCatalogueSyncRun(db);
  if (!run) return null;
  const { runId, ...latest } = run;
  if (latest.workflowId && ['running', 'complete', 'failed'].includes(latest.status)) {
    try {
      const engineStatus = await workflowStatus(latest.workflowId);
      if (engineStatus === 'errored' && (await catalogueRestartPending(db, runId)))
        return { ...latest, status: 'queued' };
      if (
        latest.status === 'failed' &&
        ['queued', 'running', 'waiting', 'paused', 'waitingForPause'].includes(engineStatus)
      ) {
        try {
          await restoreUnappliedCatalogueRun(db, runId, null);
        } catch (error) {
          // Superseded or already-applied tracking is not safe to reopen.
          if (!(error instanceof ApplicationError && error.status === 409)) throw error;
        }
      }
      if (
        ['errored', 'terminated'].includes(engineStatus) &&
        ['running', 'complete'].includes(latest.status)
      ) {
        await failCatalogueSyncRun(db, runId, `workflow_${engineStatus}`);
      }
      if (latest.status !== 'failed' || engineStatus !== 'complete') latest.status = engineStatus;
    } catch (error) {
      if (!/instance.not_found|not found|does not exist/iu.test(describeError(error))) throw error;
      if (latest.status !== 'complete') {
        latest.status = 'failed';
        latest.failure = 'sync_failed';
      }
    }
  }
  return latest;
}

export async function latestFullEnglishCatalogueSync(db: D1Database): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT MAX(completed_at) AS completed_at FROM sync_runs
       WHERE status = 'complete' AND provider = 'tcgdex' AND language = 'en'
         AND complete_source = 1`,
    )
    .first<{ completed_at: number | null }>();
  return row?.completed_at ?? null;
}

export async function applyStagedCatalogueRun(
  db: D1Database,
  runId: string,
  allowDestructiveDrop: boolean,
): Promise<{ imported: number; inactive: number }> {
  const run = await db
    .prepare(
      `SELECT provider, language, complete_source, started_at
       FROM sync_runs WHERE id = ?1 AND status = ?2`,
    )
    .bind(runId, 'running')
    .first<{
      provider: string;
      language: LanguageCode;
      complete_source: number;
      started_at: number;
    }>();
  if (!run || run.provider !== 'tcgdex') throw new ApplicationError('staged_sync_not_running', 409);
  try {
    const staged = await scalarCount(
      db,
      'SELECT COUNT(*) AS count FROM catalogue_stage_cards WHERE run_id = ?1',
      runId,
    );
    if (staged === 0) throw new ApplicationError('staged_sync_empty', 400);
    const superseded = await db
      .prepare(
        `SELECT 1 AS found FROM sync_runs
         WHERE provider = ?1 AND language = ?2 AND complete_source = 1
           AND started_at > ?3 AND status IN ('running', 'complete') LIMIT 1`,
      )
      .bind(run.provider, run.language, run.started_at)
      .first<{ found: number }>();
    if (run.complete_source === 1 && superseded) throw new ApplicationError('sync_superseded', 409);
    const existing = await scalarCount(
      db,
      'SELECT COUNT(*) AS count FROM card_sources WHERE provider = ?1 AND language = ?2 AND active = 1',
      'tcgdex',
      run.language,
    );
    if (
      run.complete_source === 1 &&
      existing > 0 &&
      staged * 5 < existing * 4 &&
      !allowDestructiveDrop
    )
      throw new ApplicationError('sync_count_drop_rejected', 409);
    const inactive =
      run.complete_source === 1
        ? await scalarCount(
            db,
            'SELECT COUNT(*) AS count FROM card_sources s WHERE s.provider = ?1 AND s.language = ?2 AND s.active = 1 AND NOT EXISTS (SELECT 1 FROM catalogue_stage_cards st WHERE st.run_id = ?3 AND st.source_id = s.source_id)',
            'tcgdex',
            run.language,
            runId,
          )
        : 0;
    const claimToken = crypto.randomUUID();
    const conflictingDates = await scalarCount(
      db,
      `SELECT COUNT(*) AS count FROM (
      SELECT set_id,language FROM catalogue_stage_cards WHERE run_id=?1 GROUP BY set_id,language
      HAVING COUNT(DISTINCT NULLIF(release_date,''))>1)`,
      runId,
    );
    if (conflictingDates) throw new ApplicationError('set_release_date_conflict', 409);
    const now = nowSeconds();
    const results = await db.batch([
      db
        .prepare(
          `SELECT CASE WHEN ?1 = 0 OR NOT EXISTS (
            SELECT 1 FROM sync_runs newer JOIN sync_runs current ON current.id = ?2
            WHERE newer.provider = current.provider AND newer.language = current.language
              AND newer.complete_source = 1 AND newer.started_at > current.started_at
              AND newer.status IN ('running', 'complete')
          ) THEN 1 ELSE json_extract('sync_superseded', '$') END AS valid`,
        )
        .bind(run.complete_source, runId),
      db
        .prepare(
          'INSERT INTO sync_run_claims (run_id, claim_token, claimed_at) VALUES (?1, ?2, ?3) ON CONFLICT(run_id) DO NOTHING',
        )
        .bind(runId, claimToken, now),
      db
        .prepare(
          `INSERT INTO catalogue_sets(set_id,language,set_name,release_date,updated_at)
        SELECT set_id,language,MIN(set_name),MIN(NULLIF(release_date,'')),?1
        FROM catalogue_stage_cards WHERE run_id=?2
          AND EXISTS(SELECT 1 FROM sync_run_claims WHERE run_id=?2 AND claim_token=?3)
        GROUP BY set_id,language
        ON CONFLICT(set_id,language) DO UPDATE SET
          set_name=excluded.set_name,
          release_date=CASE WHEN ?4=1 THEN COALESCE(excluded.release_date,catalogue_sets.release_date)
            ELSE COALESCE(catalogue_sets.release_date,excluded.release_date) END,
          updated_at=excluded.updated_at`,
        )
        .bind(now, runId, claimToken, run.complete_source),
      db
        .prepare(
          `INSERT INTO catalogue_cards
            (id, name, language, category, set_id, set_name, number, number_sort, supertype,
             subtype, species, rarity, artist, pokedex_number, types, artist_key, trainer_key,
             energy_key, created_at, updated_at)
           SELECT card_id, name, language, category, set_id, set_name, number, number_sort,
             supertype, subtype, species, rarity, artist, pokedex_number, types, artist_key,
             trainer_key, energy_key, ?1, ?1
           FROM catalogue_stage_cards
           WHERE run_id = ?2
             AND EXISTS (SELECT 1 FROM sync_run_claims WHERE run_id = ?2 AND claim_token = ?3)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, language = excluded.language,
             category = excluded.category, set_id = excluded.set_id, set_name = excluded.set_name,
             number = excluded.number, number_sort = excluded.number_sort,
             supertype = excluded.supertype, subtype = excluded.subtype, species = excluded.species,
             rarity = excluded.rarity, artist = excluded.artist,
             pokedex_number = excluded.pokedex_number,
             types = COALESCE(excluded.types, catalogue_cards.types),
             artist_key = excluded.artist_key, trainer_key = excluded.trainer_key,
             energy_key = excluded.energy_key,
             is_active = 1, updated_at = excluded.updated_at
           WHERE catalogue_cards.is_custom = 0`,
        )
        .bind(now, runId, claimToken),
      db
        .prepare(
          `INSERT INTO card_sources (provider, source_id, card_id, language, source_updated_at, checksum, active, imported_at)
           SELECT 'tcgdex', source_id, card_id, language, source_updated_at, checksum, 1, ?1
           FROM catalogue_stage_cards
           WHERE run_id = ?2
             AND EXISTS (SELECT 1 FROM sync_run_claims WHERE run_id = ?2 AND claim_token = ?3)
           ON CONFLICT(provider, source_id, language) DO UPDATE SET
             checksum = excluded.checksum, source_updated_at = excluded.source_updated_at,
             active = 1, imported_at = excluded.imported_at`,
        )
        .bind(now, runId, claimToken),
      db
        .prepare(
          `DELETE FROM catalogue_search
           WHERE card_id IN (SELECT card_id FROM catalogue_stage_cards WHERE run_id = ?1)
             AND EXISTS (SELECT 1 FROM sync_run_claims WHERE run_id = ?1 AND claim_token = ?2)`,
        )
        .bind(runId, claimToken),
      db
        .prepare(
          `INSERT INTO catalogue_search (card_id, name, set_name, number, species, rarity, artist)
           SELECT card_id, name, set_name, number, COALESCE(species, ''),
             COALESCE(rarity, ''), COALESCE(artist, '')
           FROM catalogue_stage_cards
           WHERE run_id = ?1
             AND EXISTS (SELECT 1 FROM sync_run_claims WHERE run_id = ?1 AND claim_token = ?2)`,
        )
        .bind(runId, claimToken),
      db
        .prepare(
          `UPDATE card_sources SET active = 0, imported_at = ?1
           WHERE ?2 = 1 AND provider = 'tcgdex' AND language = ?3 AND active = 1
             AND NOT EXISTS (SELECT 1 FROM catalogue_stage_cards st WHERE st.run_id = ?4 AND st.source_id = card_sources.source_id)
             AND EXISTS (SELECT 1 FROM sync_run_claims WHERE run_id = ?4 AND claim_token = ?5)`,
        )
        .bind(now, run.complete_source, run.language, runId, claimToken),
      db
        .prepare(
          `UPDATE catalogue_cards SET is_active = 0, updated_at = ?1
           WHERE ?2 = 1 AND is_custom = 0 AND language = ?3 AND is_active = 1
             AND NOT EXISTS (SELECT 1 FROM card_sources source WHERE source.card_id = catalogue_cards.id AND source.active = 1)
             AND EXISTS (SELECT 1 FROM sync_run_claims WHERE run_id = ?4 AND claim_token = ?5)`,
        )
        .bind(now, run.complete_source, run.language, runId, claimToken),
      db
        .prepare(
          `DELETE FROM catalogue_search
           WHERE card_id IN (
             SELECT id FROM catalogue_cards WHERE ?1 = 1 AND language = ?2 AND is_active = 0
           )
             AND EXISTS (SELECT 1 FROM sync_run_claims WHERE run_id = ?3 AND claim_token = ?4)`,
        )
        .bind(run.complete_source, run.language, runId, claimToken),
      db
        .prepare(
          `DELETE FROM catalogue_stage_cards WHERE run_id = ?1
           AND EXISTS (SELECT 1 FROM sync_run_claims WHERE run_id = ?1 AND claim_token = ?2)`,
        )
        .bind(runId, claimToken),
      db
        .prepare(
          `UPDATE sync_runs SET completed_at = ?1, source_count = ?2, imported_count = ?2,
             inactive_count = ?3, status = 'complete', refusal_reason = NULL
           WHERE id = ?4 AND status = 'running'
             AND EXISTS (SELECT 1 FROM sync_run_claims WHERE run_id = ?4 AND claim_token = ?5)`,
        )
        .bind(now, staged, inactive, runId, claimToken),
    ]);
    if (results.at(-1)?.meta.changes !== 1) {
      const completed = await db
        .prepare("SELECT status FROM sync_runs WHERE id = ?1 AND status = 'complete'")
        .bind(runId)
        .first<{ status: 'complete' }>();
      if (completed) return { imported: staged, inactive };
      throw new ApplicationError('staged_sync_already_applied', 409);
    }
    return { imported: staged, inactive };
  } catch (error) {
    const message = error instanceof ApplicationError ? error.code : String(error);
    const status =
      message === 'sync_count_drop_rejected' ||
      message === 'staged_sync_empty' ||
      message === 'sync_superseded'
        ? 'rejected'
        : 'failed';
    await db
      .prepare(
        `UPDATE sync_runs SET completed_at = ?1, status = ?2, refusal_reason = ?3
         WHERE id = ?4 AND status = 'running'`,
      )
      .bind(nowSeconds(), status, message, runId)
      .run();
    throw error;
  }
}

function artUrl(
  cardId: string,
  variant: 'high' | 'low',
  key: string | null,
  sourceProvider: string | null,
  includeArtRevision = false,
): string | null {
  const path = `/api/art/${encodeURIComponent(cardId)}/${variant}`;
  if (includeArtRevision && key && sourceProvider === 'fan-art') {
    const revision = key.slice(key.lastIndexOf('/') + 1);
    return `${path}?v=${encodeURIComponent(revision)}`;
  }
  return key || sourceProvider === 'tcgdex' ? path : null;
}

export interface NationalPokedexCoverage {
  number: number;
  totalCards: number;
  ownedCards: number;
  types: string[];
  representative: {
    cardId: string;
    cardName: string;
    setName: string;
    setCode: string;
    number: string;
    rarityKey: RarityKey | null;
    imageLowUrl: string | null;
    imageHighUrl: string | null;
    explicit: boolean;
  };
}

export async function listNationalPokedexCoverage(
  db: D1Database,
  ownerId: string,
  numbers?: readonly number[],
): Promise<NationalPokedexCoverage[]> {
  const restriction = numbers ? `AND c.pokedex_number IN (SELECT value FROM json_each(?2))` : '';
  const result = await db
    .prepare(
      `WITH coverage AS (
         SELECT c.pokedex_number,
           COUNT(DISTINCT c.id) AS total_cards,
           COUNT(DISTINCT CASE WHEN cc.quantity > 0 THEN c.id END) AS owned_cards,
           GROUP_CONCAT(DISTINCT c.subtype) AS types
         FROM catalogue_cards c
         LEFT JOIN collection_cards cc ON cc.card_id = c.id AND cc.owner_id = ?1
         WHERE c.is_active = 1 AND c.category = 'pokemon'
           AND c.pokedex_number BETWEEN 1 AND 1025
           AND (c.owner_id IS NULL OR c.owner_id = ?1)
           ${restriction}
         GROUP BY c.pokedex_number
       ), ranked AS (
         SELECT c.pokedex_number, c.id, c.name, c.set_name, c.number, c.rarity,
           COALESCE(set_meta.abbreviation, upper(c.set_id)) AS set_code,
           low.object_key AS low_key, high.object_key AS high_key,
           EXISTS (
             SELECT 1 FROM card_sources source
             WHERE source.card_id = c.id AND source.provider = 'tcgdex' AND source.active = 1
           ) AS has_tcgdex_source,
           ROW_NUMBER() OVER (
             PARTITION BY c.pokedex_number
             ORDER BY CASE WHEN set_meta.release_date IS NULL THEN 1 ELSE 0 END, set_meta.release_date,
               c.set_name, CASE WHEN c.number_sort IS NULL THEN 1 ELSE 0 END,
               c.number_sort, c.number, c.id
           ) AS rank
         FROM catalogue_cards c
         LEFT JOIN catalogue_sets set_meta ON set_meta.set_id=c.set_id AND set_meta.language=c.language
         LEFT JOIN art_manifest low ON low.card_id = c.id AND low.variant = 'low'
         LEFT JOIN art_manifest high ON high.card_id = c.id AND high.variant = 'high'
         WHERE c.is_active = 1 AND c.category = 'pokemon'
           AND c.pokedex_number BETWEEN 1 AND 1025
           AND (c.owner_id IS NULL OR c.owner_id = ?1)
           ${restriction}
       ), preferred AS (
         SELECT choice.pokedex_number, card.id, card.name, card.set_name, card.number, card.rarity,
           COALESCE(preferred_set.abbreviation, upper(card.set_id)) AS set_code,
           low.object_key AS low_key, high.object_key AS high_key,
           EXISTS (
             SELECT 1 FROM card_sources source
             WHERE source.card_id = card.id AND source.provider = 'tcgdex' AND source.active = 1
           ) AS has_tcgdex_source
         FROM species_representatives choice
         JOIN catalogue_cards card ON card.id = choice.card_id
           AND card.is_active = 1 AND card.category = 'pokemon'
           AND (card.owner_id IS NULL OR card.owner_id = ?1)
         LEFT JOIN catalogue_sets preferred_set
           ON preferred_set.set_id = card.set_id AND preferred_set.language = card.language
         LEFT JOIN art_manifest low ON low.card_id = card.id AND low.variant = 'low'
         LEFT JOIN art_manifest high ON high.card_id = card.id AND high.variant = 'high'
         WHERE choice.owner_id = ?1
           ${numbers ? 'AND choice.pokedex_number IN (SELECT value FROM json_each(?2))' : ''}
       )
       SELECT coverage.pokedex_number, coverage.total_cards, coverage.owned_cards, coverage.types,
         CASE WHEN preferred.id IS NOT NULL THEN preferred.id ELSE ranked.id END AS id,
         CASE WHEN preferred.id IS NOT NULL THEN preferred.name ELSE ranked.name END AS name,
         CASE WHEN preferred.id IS NOT NULL THEN preferred.set_name ELSE ranked.set_name END AS set_name,
         CASE WHEN preferred.id IS NOT NULL THEN preferred.number ELSE ranked.number END AS number,
         CASE WHEN preferred.id IS NOT NULL THEN preferred.set_code ELSE ranked.set_code END AS set_code,
         CASE WHEN preferred.id IS NOT NULL THEN preferred.rarity ELSE ranked.rarity END AS rarity,
         CASE WHEN preferred.id IS NOT NULL THEN preferred.low_key ELSE ranked.low_key END AS low_key,
         CASE WHEN preferred.id IS NOT NULL THEN preferred.high_key ELSE ranked.high_key END AS high_key,
         CASE WHEN preferred.id IS NOT NULL THEN preferred.has_tcgdex_source
           ELSE ranked.has_tcgdex_source END AS has_tcgdex_source,
         CASE WHEN preferred.id IS NOT NULL THEN 1 ELSE 0 END AS is_explicit
       FROM coverage JOIN ranked
         ON ranked.pokedex_number = coverage.pokedex_number AND ranked.rank = 1
       LEFT JOIN preferred ON preferred.pokedex_number = coverage.pokedex_number
       ORDER BY coverage.pokedex_number`,
    )
    .bind(ownerId, ...(numbers ? [JSON.stringify(numbers)] : []))
    .all<{
      pokedex_number: number;
      total_cards: number;
      owned_cards: number;
      types: string | null;
      id: string;
      name: string;
      set_name: string;
      set_code: string;
      number: string;
      rarity: string | null;
      low_key: string | null;
      high_key: string | null;
      has_tcgdex_source: number;
      is_explicit: number;
    }>();
  return result.results.map((row) => ({
    number: row.pokedex_number,
    totalCards: row.total_cards,
    ownedCards: row.owned_cards,
    types: Array.from(
      new Set(
        (row.types ?? '')
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean),
      ),
    ).sort((left, right) => left.localeCompare(right, 'en-AU')),
    representative: {
      cardId: row.id,
      cardName: row.name,
      setName: row.set_name,
      setCode: row.set_code,
      number: row.number,
      rarityKey: rarityKeyFor(row.rarity),
      imageLowUrl:
        row.low_key || row.has_tcgdex_source === 1
          ? `/api/art/${encodeURIComponent(row.id)}/low`
          : null,
      imageHighUrl:
        row.high_key || row.has_tcgdex_source === 1
          ? `/api/art/${encodeURIComponent(row.id)}/high`
          : null,
      explicit: row.is_explicit === 1,
    },
  }));
}

export async function setNationalPokedexRepresentative(
  db: D1Database,
  ownerId: string,
  pokedexNumber: number,
  cardId: string,
): Promise<void> {
  const matching = await db
    .prepare(
      `SELECT id FROM catalogue_cards
       WHERE id = ?1 AND pokedex_number = ?2 AND category = 'pokemon' AND is_active = 1
         AND (owner_id IS NULL OR owner_id = ?3)`,
    )
    .bind(cardId, pokedexNumber, ownerId)
    .first<{ id: string }>();
  if (!matching) throw new ApplicationError('national_representative_mismatch', 400);
  await db
    .prepare(
      `INSERT INTO species_representatives (owner_id, pokedex_number, card_id, updated_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(owner_id, pokedex_number) DO UPDATE SET
         card_id = excluded.card_id, updated_at = excluded.updated_at`,
    )
    .bind(ownerId, pokedexNumber, cardId, nowSeconds())
    .run();
}

export async function setNationalRepresentativesFromSources(
  db: D1Database,
  ownerId: string,
  choices: Array<{ number: number; name: string; sourceId: string }>,
): Promise<Array<{ number: number; cardId: string }>> {
  if (new Set(choices.map((choice) => choice.number)).size !== choices.length)
    throw new ApplicationError('national_representatives_invalid', 400);
  const encoded = JSON.stringify(choices);
  const resolved = await db
    .prepare(
      `SELECT CAST(json_extract(choice.value, '$.number') AS INTEGER) AS pokedex_number,
        source.card_id
       FROM json_each(?1) choice
       JOIN card_sources source
         ON source.provider = 'tcgdex' AND source.language = 'en' AND source.active = 1
        AND source.source_id = json_extract(choice.value, '$.sourceId')
       JOIN catalogue_cards card ON card.id = source.card_id AND card.is_active = 1
        AND card.category = 'pokemon'
        AND lower(card.name) = lower(json_extract(choice.value, '$.name'))
       ORDER BY pokedex_number`,
    )
    .bind(encoded)
    .all<{ pokedex_number: number; card_id: string }>();
  if (resolved.results.length !== choices.length)
    throw new ApplicationError('national_representatives_incomplete', 409);
  await db
    .prepare(
      `INSERT INTO species_representatives (owner_id, pokedex_number, card_id, updated_at)
       SELECT ?1, CAST(json_extract(choice.value, '$.number') AS INTEGER), source.card_id, ?3
       FROM json_each(?2) choice
       JOIN card_sources source
         ON source.provider = 'tcgdex' AND source.language = 'en' AND source.active = 1
        AND source.source_id = json_extract(choice.value, '$.sourceId')
       JOIN catalogue_cards card ON card.id = source.card_id AND card.is_active = 1
        AND card.category = 'pokemon'
        AND lower(card.name) = lower(json_extract(choice.value, '$.name'))
       WHERE true
       ON CONFLICT(owner_id, pokedex_number) DO UPDATE SET
         card_id = excluded.card_id, updated_at = excluded.updated_at`,
    )
    .bind(ownerId, encoded, nowSeconds())
    .run();
  return resolved.results.map((row) => ({ number: row.pokedex_number, cardId: row.card_id }));
}

type TypeFields = Pick<CardRow, 'types' | 'category' | 'subtype'>;

function rowTypes(row: TypeFields): string[] | null {
  if (!row.types) return null;
  try {
    const parsed: unknown = JSON.parse(row.types);
    return Array.isArray(parsed) && parsed.every((value) => typeof value === 'string')
      ? parsed
      : null;
  } catch {
    return null;
  }
}

interface FrameFields {
  frameType: FrameType | null;
  setCode: string | null;
  rarityKey: RarityKey | null;
}

// Cards imported before the `types` column carry a Pokémon's elemental types in
// `subtype` ("Water", or "Fire, Water" for dual types), so frames and the type
// filter fall back to it until a catalogue sync fills `types`.
function pokemonSubtypeTypes(row: TypeFields): string[] | null {
  if (row.category !== 'pokemon' || !row.subtype) return null;
  const types = row.subtype
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return types.length > 0 ? types : null;
}

/** A card's energy types: the stored TCGdex types, or the Pokémon's subtype when those
 * were never filled in. */
export function cardTypes(row: TypeFields): string[] | null {
  return rowTypes(row) ?? pokemonSubtypeTypes(row);
}

function frameFields(row: CardRow): FrameFields {
  return {
    frameType: frameTypeFor({
      category: row.category,
      types: cardTypes(row),
      subtype: row.subtype,
      name: row.name,
    }),
    // Every card shows its set; a set TCGdex gives no abbreviation (mostly promos)
    // falls back to its id until someone sets a code for it on the Sets page.
    setCode: row.set_abbreviation ?? row.set_id.toUpperCase(),
    rarityKey: rarityKeyFor(row.rarity),
  };
}

function brief(row: CardRow, includeArtRevision: boolean): CatalogueBrief {
  return {
    id: cardIdSchema.parse(row.id),
    name: row.name,
    language: row.language,
    category: row.category,
    setId: row.set_id,
    setName: row.set_name,
    number: row.number,
    imageLowUrl: artUrl(row.id, 'low', row.low_key, row.source_provider, includeArtRevision),
  };
}

function collection(row: CardRow): CatalogueCardView['collection'] {
  if (
    row.quantity === null ||
    row.collection_updated_at === null ||
    row.collection_revision === null
  )
    return null;
  return {
    cardId: cardIdSchema.parse(row.id),
    quantity: row.quantity,
    notes: row.notes,
    updatedAt: isoFromSeconds(row.collection_updated_at),
    revision: row.collection_revision,
  };
}

function cardPrice(row: CardRow): CatalogueCardView['price'] {
  if (
    !row.price_source ||
    row.price_native_micros === null ||
    !row.price_native_currency ||
    row.price_source_captured_at === null
  ) {
    return {
      amountAud: null,
      nativeAmount: null,
      nativeCurrency: null,
      source: null,
      sourceCapturedAt: null,
      fxDate: null,
    };
  }
  return {
    amountAud: row.price_aud_micros === null ? null : row.price_aud_micros / 1_000_000,
    nativeAmount: row.price_native_micros / 1_000_000,
    nativeCurrency: row.price_native_currency,
    source: row.price_source,
    sourceCapturedAt: isoFromSeconds(row.price_source_captured_at),
    fxDate: row.price_fx_date,
  };
}

function pokemonNumber(row: CardRow): number | null {
  return row.pokedex_number !== null &&
    Number.isInteger(row.pokedex_number) &&
    row.pokedex_number >= 1 &&
    row.pokedex_number <= NATIONAL_POKEDEX_SIZE
    ? row.pokedex_number
    : null;
}

function detail(
  row: CardRow,
  includePokemonNumber = false,
  includeArtRevision = false,
): CatalogueDetailView {
  const source =
    row.source_provider && row.source_id && row.source_updated_at !== null
      ? {
          provider: row.source_provider,
          sourceId: row.source_id,
          updatedAt: isoFromSeconds(row.source_updated_at),
        }
      : row.is_custom === 1
        ? { provider: 'manual', sourceId: row.id, updatedAt: isoFromSeconds(row.updated_at) }
        : null;
  if (!source) throw new Error('card_provenance_missing');
  return {
    ...brief(row, includeArtRevision),
    ...(includePokemonNumber ? { pokedexNumber: pokemonNumber(row) } : {}),
    supertype: row.supertype,
    subtype: row.subtype,
    species: row.species,
    rarity: row.rarity,
    artist: row.artist,
    imageHighUrl: artUrl(row.id, 'high', row.high_key, row.source_provider, includeArtRevision),
    source,
    notes: row.notes,
    collection: collection(row),
    ...(row.has_order === 1 ? { ordered: true } : {}),
    price: cardPrice(row),
    ...frameFields(row),
  };
}

function view(
  row: CardRow,
  includePokemonNumber = false,
  includeArtRevision = false,
): CatalogueCardView {
  return {
    ...brief(row, includeArtRevision),
    ...(includePokemonNumber ? { pokedexNumber: pokemonNumber(row) } : {}),
    imageHighUrl: artUrl(row.id, 'high', row.high_key, row.source_provider, includeArtRevision),
    collection: collection(row),
    ...(row.has_order === 1 ? { ordered: true } : {}),
    price: cardPrice(row),
    ...frameFields(row),
  };
}

const hasActiveOrder = `EXISTS (
  SELECT 1 FROM binder_slots slot
  JOIN binder_pages page ON page.id = slot.binder_page_id
  JOIN binder_versions version ON version.id = page.binder_version_id AND version.status = 'active'
  JOIN binders binder ON binder.active_version_id = version.id
  WHERE slot.ordered_card_id = c.id AND binder.owner_id = ?1
)`;

const cardSelect = (includeOrdered = false) => `
  SELECT c.pokedex_number, c.id, c.name, c.language, c.category, c.set_id, c.set_name, c.number, c.number_sort,
    c.supertype, c.subtype, c.species, c.rarity, c.artist, c.types, c.is_active, c.is_custom, c.updated_at,
    set_meta.release_date, set_meta.abbreviation AS set_abbreviation,
    s.provider AS source_provider, s.source_id, s.source_updated_at,
    ${includeOrdered ? hasActiveOrder : '0'} AS has_order, cc.notes, cc.quantity, cc.updated_at AS collection_updated_at,
    cc.revision AS collection_revision, cc.last_added_order AS collection_added_order,
    low.object_key AS low_key, high.object_key AS high_key,
    price.source AS price_source, price.native_amount_micros AS price_native_micros,
    price.native_currency AS price_native_currency,
    price.source_captured_at AS price_source_captured_at, price.fx_date AS price_fx_date,
    price.amount_aud_micros AS price_aud_micros
  FROM catalogue_cards c
  LEFT JOIN catalogue_sets set_meta ON set_meta.set_id=c.set_id AND set_meta.language=c.language
  LEFT JOIN card_sources s ON s.rowid = (
    SELECT source.rowid FROM card_sources source
    WHERE source.card_id = c.id AND source.active = 1
    ORDER BY source.imported_at DESC, source.provider, source.source_id
    LIMIT 1
  )
  LEFT JOIN collection_cards cc ON cc.card_id = c.id AND cc.owner_id = ?1
  LEFT JOIN art_manifest low ON low.card_id = c.id AND low.variant = 'low'
  LEFT JOIN art_manifest high ON high.card_id = c.id AND high.variant = 'high'
  LEFT JOIN card_current_prices price ON price.card_id = c.id`;

export async function resolveCatalogueCards(
  db: D1Database,
  ownerId: string,
  cardIds: string[],
  includePokemonNumber = false,
  includeArtRevision = false,
): Promise<CatalogueCardView[]> {
  if (cardIds.length === 0) return [];
  if (cardIds.length > 200 || new Set(cardIds).size !== cardIds.length)
    throw new ApplicationError('invalid_card_ids', 400);
  const result = await db
    .prepare(
      `${cardSelect()}
       WHERE c.id IN (SELECT value FROM json_each(?2))
         AND (c.owner_id IS NULL OR c.owner_id = ?1)
       ORDER BY c.set_name, CASE WHEN c.number_sort IS NULL THEN 1 ELSE 0 END,
         c.number_sort, c.number, c.name, c.id`,
    )
    .bind(ownerId, JSON.stringify(cardIds))
    .all<CardRow>();
  return result.results.map((row) => view(row, includePokemonNumber, includeArtRevision));
}

const ALL_FRAME_TYPE_RAW_NAMES = Object.values(FRAME_TYPE_RAW_NAMES).flat();

// Mirrors frameTypeFor (packages/shared/src/frame.ts) so the search filter agrees
// with the frameType every card view already reports. Elemental types read the
// stored `types` column first, then fall back to parsing "X Energy" card names
// the way basic energy cards (which rarely carry a `types` array) are framed.
function frameTypeWhere(types: FrameType[], values: unknown[]): string {
  const clauses: string[] = [];
  if (types.includes('trainer')) clauses.push("c.category = 'trainer'");
  const elemental = types.filter(
    (type): type is keyof typeof FRAME_TYPE_RAW_NAMES =>
      type !== 'trainer' && type !== 'energy' && type !== 'special-energy',
  );
  if (elemental.length > 0) {
    const rawNames = [...new Set(elemental.flatMap((type) => FRAME_TYPE_RAW_NAMES[type]))];
    const typedPlaceholders = rawNames.map((_, index) => `?${values.length + index + 1}`);
    values.push(...rawNames.map((name) => name.toLowerCase()));
    clauses.push(
      `(c.category = 'pokemon' AND lower(trim(COALESCE(json_extract(c.types, '$[0]'),
         CASE WHEN instr(c.subtype, ',') > 0 THEN substr(c.subtype, 1, instr(c.subtype, ',') - 1)
           ELSE c.subtype END))) IN (${typedPlaceholders.join(',')}))`,
    );
    const energyTypedPlaceholders = rawNames.map((_, index) => `?${values.length + index + 1}`);
    values.push(...rawNames.map((name) => name.toLowerCase()));
    clauses.push(
      `(c.category = 'energy' AND lower(COALESCE(c.subtype, '')) <> 'special'
        AND lower(json_extract(c.types, '$[0]')) IN (${energyTypedPlaceholders.join(',')}))`,
    );
    const energyNamePlaceholders = rawNames.map((_, index) => `?${values.length + index + 1}`);
    values.push(...rawNames.map((name) => name.toLowerCase()));
    clauses.push(
      `(c.category = 'energy' AND lower(COALESCE(c.subtype, '')) <> 'special'
        AND c.types IS NULL AND c.name LIKE '% Energy'
        AND lower(substr(c.name, 1, length(c.name) - 7)) IN (${energyNamePlaceholders.join(',')}))`,
    );
  }
  if (types.includes('special-energy'))
    clauses.push("(c.category = 'energy' AND lower(COALESCE(c.subtype, '')) = 'special')");
  if (types.includes('energy')) {
    const fallbackPlaceholders = ALL_FRAME_TYPE_RAW_NAMES.map(
      (_, index) => `?${values.length + index + 1}`,
    );
    values.push(...ALL_FRAME_TYPE_RAW_NAMES.map((name) => name.toLowerCase()));
    clauses.push(
      `(c.category = 'energy' AND lower(COALESCE(c.subtype, '')) <> 'special'
        AND (c.types IS NULL OR lower(json_extract(c.types, '$[0]')) NOT IN (${fallbackPlaceholders.join(',')}))
        AND NOT (c.name LIKE '% Energy' AND lower(substr(c.name, 1, length(c.name) - 7)) IN (${fallbackPlaceholders.join(',')})))`,
    );
  }
  return clauses.length > 0 ? `(${clauses.join(' OR ')})` : '0';
}

function rarityWhere(keys: RarityKey[], values: unknown[]): string {
  const rawValues = [...new Set(keys.flatMap((key) => RARITY_KEY_RAW_VALUES[key]))];
  if (rawValues.length === 0) return '0';
  const placeholders = rawValues.map((_, index) => `?${values.length + index + 1}`);
  values.push(...rawValues);
  return `lower(c.rarity) IN (${placeholders.join(',')})`;
}

// Regions are contiguous runs of the National Pokedex, so a min/max bound is
// enough; an unrecognised region (shouldn't happen once the schema validates
// the query param) returns null so the caller can exclude everything instead
// of silently ignoring the filter.
function regionDexRange(region: Region): { min: number; max: number } | null {
  let min: number | null = null;
  let max: number | null = null;
  for (const entry of NATIONAL_POKEDEX) {
    if (entry.discoveryCategory !== region) continue;
    if (min === null || entry.number < min) min = entry.number;
    if (max === null || entry.number > max) max = entry.number;
  }
  return min !== null && max !== null ? { min, max } : null;
}

export async function searchCards(
  db: D1Database,
  ownerId: string,
  filters: CatalogueFilters,
): Promise<{ total: number; cards: CatalogueCardView[]; cursor: string | null }> {
  // A custom card belongs to whoever made it (migration 025); NULL owner_id
  // is every shared, non-custom card. ownerId is already bound as ?1 for the
  // collection_cards join below, so this filter is free.
  const where = ['c.is_active = 1', '(c.owner_id IS NULL OR c.owner_id = ?1)'];
  const values: unknown[] = [ownerId];
  const normalizedQuery = normalizePokemonSearchText(filters.query ?? '');
  const numberQuery = normalizedQuery.trim().match(/^#?(\d+)$/u)?.[1];
  const cardNumber = numberQuery === undefined ? null : numberQuery.replace(/^0+/u, '');
  const fts = cardNumber === null && normalizedQuery ? escapedFtsQuery(normalizedQuery) : null;
  if (cardNumber !== null) {
    // Printed numbers can include a set total; only the numerator identifies the card.
    const numerator = "trim(substr(c.number, 1, instr(c.number || '/', '/') - 1))";
    where.push(`(${numerator} <> '' AND ${numerator} NOT GLOB '*[^0-9]*'
      AND ltrim(${numerator}, '0') = ?2)`);
    values.push(cardNumber);
  } else if (fts) {
    where.push('c.id IN (SELECT card_id FROM catalogue_search WHERE catalogue_search MATCH ?2)');
    values.push(fts);
  }
  // FTS drops the gender symbols. Keep an explicit Nidoran gender as a separate
  // constraint rather than letting male and female searches become identical.
  const female = normalizedQuery.includes('nidoran♀');
  const male = normalizedQuery.includes('nidoran♂');
  if (female !== male) {
    const dex = female ? 29 : 32;
    const parameter = values.length + 1;
    where.push(`(c.category='pokemon' AND (c.pokedex_number=?${parameter}
      OR (c.pokedex_number IS NULL AND instr(replace(lower(c.name),' ',''),?${parameter + 1})>0)))`);
    values.push(dex, female ? 'nidoran♀' : 'nidoran♂');
  }
  if (filters.language) {
    where.push(`c.language = ?${values.length + 1}`);
    values.push(filters.language);
  }
  if (filters.category) {
    where.push(`c.category = ?${values.length + 1}`);
    values.push(filters.category);
  }
  if (filters.setId) {
    where.push(`c.set_id = ?${values.length + 1}`);
    values.push(filters.setId);
  }
  if (filters.setIds?.length) {
    const placeholders = filters.setIds.map((_, index) => `?${values.length + index + 1}`);
    where.push(`c.set_id IN (${placeholders.join(',')})`);
    values.push(...filters.setIds);
  }
  if (filters.species) {
    where.push(`c.species = ?${values.length + 1}`);
    values.push(filters.species);
  }
  const cardNumberFilter = filters.cardNumber?.trim().replace(/^#/u, '').toUpperCase();
  if (cardNumberFilter) {
    const numerator = "trim(substr(c.number, 1, instr(c.number || '/', '/') - 1))";
    where.push(`upper(ltrim(${numerator}, '0')) = ltrim(?${values.length + 1}, '0')`);
    values.push(cardNumberFilter);
  }
  if (filters.character) {
    const ids = await trainerCharacterCardIds(db, ownerId, filters.character);
    where.push(`c.id IN(SELECT value FROM json_each(?${values.length + 1}))`);
    values.push(JSON.stringify(ids));
  }
  if (filters.trainer) {
    where.push(`c.trainer_key = ?${values.length + 1}`);
    values.push(filters.trainer);
  }
  if (filters.energy === 'all') where.push("c.category = 'energy'");
  else if (filters.energy) {
    where.push(`c.energy_key = ?${values.length + 1}`);
    values.push(filters.energy);
  }
  if (filters.artist) {
    const spellings = await artistSpellings(db, filters.artist);
    const placeholders = spellings.map((_, index) => `?${values.length + index + 1}`);
    where.push(`c.artist IN (${placeholders.join(',')})`);
    values.push(...spellings);
  }
  if (filters.pokedexNumber !== undefined) {
    const numberParameter = values.length + 1;
    const species = NATIONAL_POKEDEX.find((entry) => entry.number === filters.pokedexNumber);
    values.push(filters.pokedexNumber);
    if (species) {
      const phrase = `name : "${species.name.replaceAll('"', '""')}"`;
      // Custom Pokémon printings can predate dex metadata. Resolve exact names
      // after the indexed lookup so Porygon-Z does not become Porygon, for example.
      const unindexed = await db
        .prepare(
          `SELECT c.id, c.name FROM catalogue_cards c
         WHERE c.pokedex_number IS NULL AND c.category='pokemon' AND c.is_active=1
           AND (c.owner_id IS NULL OR c.owner_id=?1)
           AND c.id IN (SELECT card_id FROM catalogue_search WHERE catalogue_search MATCH ?2)`,
        )
        .bind(ownerId, phrase)
        .all<{ id: string; name: string }>();
      const inferred = unindexed.results
        .filter((card) => pokedexNumberFromCardName(card.name) === filters.pokedexNumber)
        .map((card) => card.id);
      // Multi-Pokémon printings retain the first dex number in catalogue metadata.
      // An exact name phrase also finds the partner, without Mew matching Mewtwo.
      where.push(`(c.pokedex_number = ?${numberParameter} OR
        (c.category = 'pokemon' AND instr(c.name, '&') > 0 AND c.id IN
          (SELECT card_id FROM catalogue_search WHERE catalogue_search MATCH ?${values.length + 1})) OR
        c.id IN (SELECT value FROM json_each(?${values.length + 2})))`);
      values.push(phrase, JSON.stringify(inferred));
    } else where.push(`c.pokedex_number = ?${numberParameter}`);
  }
  if (filters.region) {
    const range = regionDexRange(filters.region);
    // An unknown region has no dex numbers, so the filter must exclude everything
    // rather than silently ignoring itself.
    where.push(
      range
        ? `(c.category = 'pokemon' AND c.pokedex_number BETWEEN ?${values.length + 1} AND ?${values.length + 2})`
        : '0',
    );
    if (range) values.push(range.min, range.max);
  }
  if (filters.frameTypes?.length) where.push(frameTypeWhere(filters.frameTypes, values));
  if (filters.rarityKeys?.length) where.push(rarityWhere(filters.rarityKeys, values));
  if (filters.owned !== undefined) {
    where.push(
      filters.owned
        ? 'COALESCE(cc.quantity, 0) > 0'
        : `COALESCE(cc.quantity, 0) = 0 AND NOT ${hasActiveOrder}`,
    );
  }
  const ownedFirst =
    filters.sort !== 'release' &&
    (filters.owned === true ||
      !filters.setId ||
      fts !== null ||
      cardNumber !== null ||
      Boolean(filters.species) ||
      filters.pokedexNumber !== undefined);
  const ownershipOrder = 'CASE WHEN COALESCE(cc.quantity, 0) > 0 THEN 0 ELSE 1 END';
  const additionOrder =
    'CASE WHEN COALESCE(cc.quantity, 0) > 0 THEN -COALESCE(cc.last_added_order,0) ELSE 0 END';
  const leadingOrder = ownedFirst ? `${ownershipOrder}, ${additionOrder}, ` : '';
  const releaseOrder = `set_meta.release_date IS NULL,COALESCE(set_meta.release_date,''),c.set_name,c.set_id,c.number_sort IS NULL,COALESCE(c.number_sort,0),c.number,c.name,c.id`;
  const predicate = where.join(' AND ');
  const cursor = decodeCatalogueCursor(filters.cursor);
  if (cursor && filters.offset !== 0) throw new ApplicationError('invalid_catalogue_cursor', 400);
  const filterKey = JSON.stringify({
    query: fts,
    ...(cardNumber !== null ? { cardNumber } : {}),
    language: filters.language ?? null,
    category: filters.category ?? null,
    setId: filters.setId ?? null,
    setIds: filters.setIds?.slice().sort() ?? null,
    species: filters.species ?? null,
    artist: filters.artist ?? null,
    trainer: filters.trainer ?? null,
    character: filters.character ?? null,
    energy: filters.energy ?? null,
    numberFilter: cardNumberFilter || null,
    pokedexNumber: filters.pokedexNumber ?? null,
    region: filters.region ?? null,
    frameTypes: filters.frameTypes?.slice().sort() ?? null,
    rarityKeys: filters.rarityKeys?.slice().sort() ?? null,
    owned: filters.owned ?? null,
    ownedFirst,
    order: 'owned-addition-set-release-v4',
    sort: filters.sort ?? null,
  });
  if (cursor && cursor.filterKey !== filterKey)
    throw new ApplicationError('invalid_catalogue_cursor', 400);
  const total = cursor
    ? cursor.total
    : await scalarCount(
        db,
        `SELECT COUNT(*) AS count FROM catalogue_cards c
          LEFT JOIN collection_cards cc ON cc.card_id = c.id AND cc.owner_id = ?1
          WHERE ${predicate}`,
        ...values,
      );
  const pageWhere = [...where];
  if (cursor) {
    const ownershipIndex = values.length + 1;
    if (ownedFirst) values.push(cursor.ownershipRank, cursor.additionRank);
    const cursorIndex = values.length + 1;
    pageWhere.push(
      `(${leadingOrder}${releaseOrder}) >
       (${ownedFirst ? `?${ownershipIndex}, ?${ownershipIndex + 1}, ` : ''}${Array.from({ length: 9 }, (_, index) => `?${cursorIndex + index}`).join(',')})`,
    );
    values.push(
      cursor.releaseMissing,
      cursor.releaseDate,
      cursor.setName,
      cursor.setId,
      cursor.numberSortMissing,
      cursor.numberSort,
      cursor.number,
      cursor.name,
      cursor.id,
    );
  }
  const limitIndex = values.length + 1;
  const offsetIndex = values.length + 2;
  const result = await db
    .prepare(
      `${cardSelect(filters.includeOrdered)} WHERE ${pageWhere.join(' AND ')}
       ORDER BY ${leadingOrder}${releaseOrder}
       LIMIT ?${limitIndex} OFFSET ?${offsetIndex}`,
    )
    .bind(...values, filters.limit + 1, cursor ? 0 : filters.offset)
    .all<CardRow>();
  const page = result.results.slice(0, filters.limit);
  const last = page.at(-1);
  return {
    total,
    cards: page.map((row) => view(row, filters.includePokemonNumber, filters.includeArtRevision)),
    cursor:
      result.results.length > filters.limit && last
        ? encodeCatalogueCursor(last, filterKey, total)
        : null,
  };
}

export async function getCardDetail(
  db: D1Database,
  ownerId: string,
  cardId: string,
  includePokemonNumber = false,
  includeArtRevision = false,
  includeOrdered = false,
): Promise<CatalogueDetailView | null> {
  // A custom card belongs to whoever made it; a guessed or previously-seen id
  // for another user's custom card must 404 like it never existed, not leak
  // its detail.
  const row = await db
    .prepare(
      `${cardSelect(includeOrdered)} WHERE c.id = ?2 AND (c.owner_id IS NULL OR c.owner_id = ?1)`,
    )
    .bind(ownerId, cardId)
    .first<CardRow>();
  return row ? detail(row, includePokemonNumber, includeArtRevision) : null;
}

export interface SetFacet {
  setId: string;
  setName: string;
  language: LanguageCode;
  total: number;
  owned: number;
  favorite: boolean;
  /** A card to show for the set; only asked for by the Sets page. */
  representative?: IllustratorRepresentative;
}

export async function listSetFacets(
  db: D1Database,
  ownerId: string,
  language?: LanguageCode,
  withPreview = false,
): Promise<SetFacet[]> {
  const [favorites, previews] = await Promise.all([
    getFavorites(db, ownerId, 'sets'),
    withPreview ? rankedGroups(db, ownerId, 'set') : Promise.resolve([]),
  ]);
  const previewByKey = new Map(previews.map((row) => [row.group_key, row]));
  const result = await db
    .prepare(
      `SELECT c.set_id, c.set_name, c.language, COUNT(*) AS total, COUNT(CASE WHEN COALESCE(cc.quantity, 0) > 0 THEN 1 END) AS owned
    FROM catalogue_cards c LEFT JOIN collection_cards cc ON cc.card_id = c.id AND cc.owner_id = ?1
    LEFT JOIN catalogue_sets set_meta ON set_meta.set_id=c.set_id AND set_meta.language=c.language
    WHERE c.is_active = 1 AND (?2 IS NULL OR c.language = ?2)
      AND (c.owner_id IS NULL OR c.owner_id = ?1)
    GROUP BY c.set_id, c.set_name, c.language ORDER BY set_meta.release_date IS NULL,set_meta.release_date,c.set_name COLLATE NOCASE,c.set_id,c.language`,
    )
    .bind(ownerId, language ?? null)
    .all<{
      set_id: string;
      set_name: string;
      language: LanguageCode;
      total: number;
      owned: number;
    }>();
  return result.results.map((row) => {
    const key = setFavoriteKey(row.set_id, row.language);
    const preview = previewByKey.get(key);
    return {
      setId: row.set_id,
      setName: row.set_name,
      language: row.language,
      total: row.total,
      owned: row.owned,
      favorite: favorites.has(key),
      ...(preview ? { representative: groupRepresentative(preview) } : {}),
    };
  });
}

const tcgdexSetAbbreviationSchema = z
  .object({
    abbreviation: z
      .object({ official: z.string().trim().min(1).max(16) })
      .partial()
      .optional(),
  })
  .passthrough();

// Best-effort: "clear" on the Codes page means "go back to whatever TCGdex
// says", which this repo doesn't keep around once an owner override replaces
// it, so it re-fetches. A failure here just leaves the set with no code
// rather than blocking the clear.
async function fetchTcgdexSetAbbreviation(setId: string): Promise<string | null> {
  try {
    const response = await fetch(`https://api.tcgdex.net/v2/en/sets/${encodeURIComponent(setId)}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const parsed = tcgdexSetAbbreviationSchema.safeParse(await response.json());
    return parsed.success ? (parsed.data.abbreviation?.official ?? null) : null;
  } catch {
    return null;
  }
}

// Pocket sets have no active cards (021_pocket_inactive.sql), so the INNER
// join against is_active=1 cards naturally drops them from this list without
// needing a separate Pocket check here.
export async function listCatalogueSets(
  db: D1Database,
): Promise<{ sets: CatalogueSet[]; codeClashes: SetCodeClash[] }> {
  const result = await db
    .prepare(
      `SELECT set_meta.set_id, set_meta.set_name, set_meta.language, set_meta.release_date,
        set_meta.abbreviation, set_meta.abbreviation_source, COUNT(c.id) AS card_count
       FROM catalogue_sets set_meta
       JOIN catalogue_cards c ON c.set_id = set_meta.set_id AND c.language = set_meta.language
       WHERE c.is_active = 1 AND c.owner_id IS NULL
       GROUP BY set_meta.set_id, set_meta.set_name, set_meta.language, set_meta.release_date,
        set_meta.abbreviation, set_meta.abbreviation_source
       ORDER BY set_meta.release_date IS NULL, set_meta.release_date,
        set_meta.set_name COLLATE NOCASE, set_meta.set_id, set_meta.language`,
    )
    .all<{
      set_id: string;
      set_name: string;
      language: LanguageCode;
      release_date: string | null;
      abbreviation: string | null;
      abbreviation_source: SetCodeSource | null;
      card_count: number;
    }>();
  const sets = result.results.map((row) => ({
    setId: row.set_id,
    setName: row.set_name,
    language: row.language,
    releaseDate: row.release_date,
    cardCount: row.card_count,
    code: row.abbreviation,
    codeSource: row.abbreviation_source,
  }));
  const setIdsByCode = new Map<string, string[]>();
  for (const set of sets) {
    if (!set.code) continue;
    const setIds = setIdsByCode.get(set.code) ?? [];
    if (!setIds.includes(set.setId)) setIds.push(set.setId);
    setIdsByCode.set(set.code, setIds);
  }
  const codeClashes = [...setIdsByCode.entries()]
    .filter(([, setIds]) => setIds.length > 1)
    .map(([code, setIds]) => ({ code, setIds }));
  return { sets, codeClashes };
}

export async function setCatalogueSetCode(
  db: D1Database,
  setId: string,
  code: string | null,
): Promise<void> {
  const resolvedCode = code ?? (await fetchTcgdexSetAbbreviation(setId));
  const resolvedSource: SetCodeSource | null =
    code !== null ? 'owner' : resolvedCode ? 'tcgdex' : null;
  const updated = await db
    .prepare(
      'UPDATE catalogue_sets SET abbreviation = ?1, abbreviation_source = ?2, updated_at = ?3 WHERE set_id = ?4',
    )
    .bind(resolvedCode, resolvedSource, nowSeconds(), setId)
    .run();
  if (updated.meta.changes < 1) throw new ApplicationError('catalogue_set_not_found', 404);
}

// Called from the live catalogue sync (never the staged-object-key replay
// path, which has no set fetch to draw from). Only ever writes the TCGdex
// value, and only over a prior TCGdex value or an unset one - an owner's
// override on the Codes page must survive every future sync.
export async function syncSetAbbreviations(
  db: D1Database,
  language: LanguageCode,
  entries: Array<{ setId: string; abbreviation: string }>,
): Promise<void> {
  if (entries.length === 0) return;
  const now = nowSeconds();
  await db.batch(
    entries.map((entry) =>
      db
        .prepare(
          `UPDATE catalogue_sets SET abbreviation = ?1, abbreviation_source = 'tcgdex', updated_at = ?2
           WHERE set_id = ?3 AND language = ?4
             AND (abbreviation_source IS NULL OR abbreviation_source = 'tcgdex')
             AND (abbreviation_source IS NULL OR abbreviation IS NOT ?1)`,
        )
        .bind(entry.abbreviation, now, entry.setId, language),
    ),
  );
}

export async function listSpeciesFacets(
  db: D1Database,
  ownerId: string,
  language?: LanguageCode,
): Promise<Array<{ species: string; total: number; owned: number; languages: LanguageCode[] }>> {
  const result = await db
    .prepare(
      `SELECT c.species, COUNT(*) AS total, COUNT(CASE WHEN COALESCE(cc.quantity, 0) > 0 THEN 1 END) AS owned, GROUP_CONCAT(DISTINCT c.language) AS languages
    FROM catalogue_cards c LEFT JOIN collection_cards cc ON cc.card_id = c.id AND cc.owner_id = ?1
    WHERE c.is_active = 1 AND c.species IS NOT NULL AND (?2 IS NULL OR c.language = ?2)
      AND (c.owner_id IS NULL OR c.owner_id = ?1)
    GROUP BY c.species ORDER BY c.species COLLATE NOCASE`,
    )
    .bind(ownerId, language ?? null)
    .all<{ species: string; total: number; owned: number; languages: string }>();
  return result.results.map((row) => ({
    species: row.species,
    total: row.total,
    owned: row.owned,
    languages: row.languages
      .split(',')
      .filter((item): item is LanguageCode =>
        [
          'en',
          'fr',
          'es',
          'es-mx',
          'it',
          'pt',
          'pt-br',
          'pt-pt',
          'de',
          'nl',
          'pl',
          'ru',
          'ja',
          'ko',
          'zh-tw',
          'id',
          'th',
          'zh-cn',
        ].includes(item),
      ),
  }));
}

export async function createCustomCard(
  db: D1Database,
  ownerId: string,
  input: Omit<ImportedCard, 'sourceId' | 'checksum' | 'sourceUpdatedAt'>,
): Promise<string> {
  if (
    input.pokedexNumber !== undefined &&
    input.pokedexNumber !== null &&
    (!Number.isInteger(input.pokedexNumber) ||
      input.pokedexNumber < 1 ||
      input.pokedexNumber > NATIONAL_POKEDEX_SIZE)
  )
    throw new ApplicationError('invalid_pokedex_number', 400);
  const id = newId('custom');
  const now = nowSeconds();
  await db.batch([
    db
      .prepare(
        'INSERT INTO catalogue_sets(set_id,language,set_name,release_date,updated_at) VALUES(?1,?2,?3,NULL,?4) ON CONFLICT(set_id,language) DO NOTHING',
      )
      .bind(input.setId, input.language, input.setName, now),
    db
      .prepare(
        `INSERT INTO catalogue_cards
          (id, name, language, category, set_id, set_name, number, number_sort, supertype,
           subtype, species, rarity, artist, is_custom, owner_id, created_at, updated_at,
           artist_key, trainer_key, energy_key, pokedex_number)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 1, ?14, ?15, ?15, ?16, ?17, ?18, ?19)`,
      )
      .bind(
        id,
        input.name,
        input.language,
        input.category,
        input.setId,
        input.setName,
        input.number,
        input.numberSort ?? numericCardNumber(input.number),
        input.supertype ?? null,
        input.subtype ?? null,
        input.species ?? null,
        input.rarity ?? null,
        input.artist ?? null,
        ownerId,
        now,
        cardGroupKeys(input).artistKey,
        cardGroupKeys(input).trainerKey,
        cardGroupKeys(input).energyKey,
        input.category === 'pokemon'
          ? (input.pokedexNumber ??
              pokedexNumberFromCardName(input.species ?? '') ??
              pokedexNumberFromCardName(input.name))
          : null,
      ),
    db
      .prepare(
        `INSERT INTO catalogue_search
          (card_id, name, set_name, number, species, rarity, artist)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
      .bind(
        id,
        input.name,
        input.setName,
        input.number,
        input.species ?? '',
        input.rarity ?? '',
        input.artist ?? '',
      ),
  ]);
  return id;
}

export async function importCatalogueLanguage(
  db: D1Database,
  input: SyncInput,
): Promise<{ runId: string; imported: number; inactive: number }> {
  const sourceIds = new Set<string>();
  for (const card of input.cards) {
    if (!card.sourceId || sourceIds.has(card.sourceId))
      throw new ApplicationError('invalid_or_duplicate_source_id', 400);
    sourceIds.add(card.sourceId);
  }
  const runId = await beginStagedCatalogueRun(db, input.language, {
    complete: input.complete ?? false,
  });
  try {
    await stageCatalogueCards(db, runId, input.cards);
    const result = await applyStagedCatalogueRun(db, runId, input.allowDestructiveDrop ?? false);
    return { runId, ...result };
  } catch (error) {
    await db
      .prepare(
        `UPDATE sync_runs SET completed_at = ?1, status = 'failed', refusal_reason = ?2
         WHERE id = ?3 AND status = 'running'`,
      )
      .bind(nowSeconds(), error instanceof Error ? error.message : String(error), runId)
      .run();
    throw error;
  }
}

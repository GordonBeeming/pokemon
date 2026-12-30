import { GALLERY_PAGE_SIZE } from '@pokedex/shared';
import { createHash } from 'node:crypto';
import { activitySnapshot, activityChanges } from './binder-activity';
import {
  type BinderAssignmentCandidate,
  binderAssignmentCandidatesSchema,
  type BinderBookmark,
  binderBookmarkSchema,
  type BinderBookmarkSetRequest,
  type BinderCapacityError,
  type BinderCopyChoice,
  type BinderEntry,
  type BinderInsertDestinations,
  type BinderLayout,
  binderLayoutSchema,
  binderRotationSchema,
  type BinderRotation,
  type BinderMutationResult,
  binderMutationResultSchema,
  type BinderPage,
  binderPageSchema,
  type BinderPastePreview,
  type BinderPasteRequest,
  binderPasteRequestSchema,
  type BinderPocketPasteRequest,
  type BinderPokemonShortage,
  type BinderReadyToPlace,
  binderSearchQuerySchema,
  type BinderSearchResult,
  binderSearchResultSchema,
  type BinderShortage,
  type BinderSlotLocation,
  type BinderVersionPages,
  binderVersionPagesSchema,
  type BinderVersionSummary,
  binderVersionSummarySchema,
  type BinderView,
  type PageSection,
  cardIdSchema,
  languageSchema,
  formatDexNumber,
  NATIONAL_POKEDEX,
  normalizePokemonSearchText,
  energyGroupName,
  energyGroupSchema,
  trainerOf,
} from '@pokedex/shared';
import { decodeSlotId, encodeSlotId, newId, nowSeconds } from './db';
import {
  appliedEventInsert,
  cancelledOrderCopyStatements,
  CollectionDomainError,
  getCollectionState,
  ownedOrderCopyAvailable,
  incrementQuantityStatement,
  quantityCapAssertion,
} from './collection';

const MAX_BINDER_PAGES = 300;
const MAX_BINDER_CARDS = 2000;
const MAX_PAGE_WINDOW = 4;
const MAX_SHORTAGE_PAGE = 100;
const CARD_QUERY_CHUNK = 80;
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export interface ReflowEntry {
  entry: BinderEntry;
  assignedCardId?: string | null;
  orderedCardId?: string | null;
  orderedAddCopy?: number;
  orderedAt?: number | null;
  rotation?: BinderRotation;
  originalIndex?: number;
}

export function reflowBinderEntries(
  capacity: number,
  pageSize: number,
  entries: readonly (ReflowEntry | null)[],
  options: {
    anchorReservations?: boolean;
    startIndex?: number;
    gapIndices?: readonly number[];
    manualGapOutput?: Set<number>;
  } = {},
): Array<ReflowEntry | null> {
  const placed: Array<ReflowEntry | null> = Array.from({ length: capacity }, () => null);
  // An arrange sorts card targets; reserved sleeves and group targets mark space, so
  // they hold their pockets while everything else flows round them.
  const anchored = (item: ReflowEntry): boolean =>
    options.anchorReservations === true && holdsItsPocket(item.entry);
  if (options.anchorReservations)
    for (const item of entries) {
      if (!item || !anchored(item)) continue;
      const index = item.originalIndex;
      if (index === undefined || index < 0 || index >= capacity || placed[index] !== null)
        domainError('binder_slot_out_of_bounds');
      placed[index] = item;
    }
  const gaps = new Set(options.gapIndices ?? []);
  let requiredCapacity = 0;
  for (const index of gaps) requiredCapacity = Math.max(requiredCapacity, index + 1);
  let cursor = options.startIndex ?? 0;
  for (const item of entries) {
    if (!item) {
      options.manualGapOutput?.add(cursor);
      requiredCapacity = Math.max(requiredCapacity, cursor + 1);
      cursor += 1;
      continue;
    }
    if (anchored(item)) continue;
    if ('startsNewPage' in item.entry && item.entry.startsNewPage) {
      if (cursor % pageSize !== 0) cursor += pageSize - (cursor % pageSize);
      while (cursor < capacity && (placed[cursor] !== null || gaps.has(cursor))) cursor += pageSize;
    } else {
      while (cursor < capacity && (placed[cursor] !== null || gaps.has(cursor))) cursor += 1;
    }
    requiredCapacity = Math.max(requiredCapacity, cursor + 1);
    if (cursor < capacity) placed[cursor] = item;
    cursor += 1;
  }
  if (requiredCapacity > capacity)
    throw new BinderDomainError('binder_capacity_exceeded', {
      currentCapacity: capacity,
      requiredCapacity,
      additionalPockets: requiredCapacity - capacity,
      pageIncrement: pageSize,
    });
  return placed;
}

interface BinderRow {
  id: string;
  name: string;
  active_version_id: string | null;
  updated_at: number;
  latest_version_id: string | null;
  peek_columns: number;
  show_frame: number;
  page_section: string;
}

interface VersionRow {
  id: string;
  binder_id: string;
  version_number: number;
  status: 'draft' | 'active' | 'archived';
  layout_kind: BinderLayout['kind'];
  rows: number;
  columns: number;
  revision: number;
  page_count: number;
  capacity: number;
}

interface PageRow {
  id: string;
  position: number;
  kind?: 'slots' | 'reserved';
  label?: string | null;
}

interface SlotRow {
  binder_page_id: string;
  row_index: number;
  column_index: number;
  card_id: string | null;
  /** As read through slotKindSql: a stored 'reserved' pocket naming a group reads as it. */
  entry_kind?: 'empty' | 'reserved' | 'exact-card' | 'pokemon' | GroupKind;
  is_manual_gap?: number | null;
  label?: string | null;
  pokemon_number?: number | null;
  assigned_card_id?: string | null;
  ordered_card_id?: string | null;
  ordered_add_copy?: number;
  ordered_at?: number | null;
  rotation?: BinderRotation;
  starts_new_page?: number;
  set_id?: string | null;
  set_language?: string | null;
  group_kind?: 'illustrator' | 'trainer' | null;
  group_key?: string | null;
  energy_group?: string | null;
}

type GroupKind = 'set' | 'illustrator' | 'trainer' | 'energy';

/** Pockets that ask for a card: one card, any printing of a Pokémon, or any of a group. */
function isTargetKind(kind: string | undefined): boolean {
  return (
    kind === 'exact-card' ||
    kind === 'pokemon' ||
    kind === 'set' ||
    kind === 'illustrator' ||
    kind === 'trainer' ||
    kind === 'energy'
  );
}

/** Reserved sleeves and group targets keep their place when targets are arranged. */
function holdsItsPocket(entry: BinderEntry): boolean {
  return (
    entry.kind === 'reserved' ||
    entry.kind === 'set' ||
    entry.kind === 'illustrator' ||
    entry.kind === 'trainer' ||
    entry.kind === 'energy'
  );
}

/** A sample of the group's cards: an illustrator's own spelling, or a trainer card's
 * name that trainerOf() turns back into the trainer. */
function groupSampleSql(alias: string): string {
  return `CASE ${alias}.group_kind
    WHEN 'illustrator' THEN (SELECT MIN(g.artist) FROM catalogue_cards g WHERE g.artist_key = ${alias}.group_key)
    WHEN 'trainer' THEN (SELECT MIN(g.name) FROM catalogue_cards g WHERE g.trainer_key = ${alias}.group_key)
    END`;
}

function energyName(group: string): string {
  const parsed = energyGroupSchema.safeParse(group);
  return parsed.success ? energyGroupName(parsed.data) : group;
}

function groupDisplayName(
  kind: string | null | undefined,
  sample: string | null,
  key: string,
): string {
  if (!sample) return key;
  return kind === 'trainer' ? (trainerOf(sample)?.name ?? key) : sample;
}

/** SQL for "this pocket asks for a card", over the stored columns. */
const ASSIGNABLE_SQL =
  "(entry_kind IN ('exact-card', 'pokemon') OR (entry_kind = 'reserved' AND (set_id IS NOT NULL OR group_kind IS NOT NULL OR energy_group IS NOT NULL)))";

/**
 * A set target is stored as a 'reserved' pocket that names a set (the table's CHECK
 * predates the kind and can't be widened without rebuilding it). Everything above the
 * SQL treats it as its own kind: reads go through this expression and writes through
 * storedKind().
 */
function slotKindSql(alias: string): string {
  return `CASE WHEN ${alias}.entry_kind = 'reserved' AND ${alias}.set_id IS NOT NULL THEN 'set'
    WHEN ${alias}.entry_kind = 'reserved' AND ${alias}.group_kind IS NOT NULL THEN ${alias}.group_kind
    WHEN ${alias}.entry_kind = 'reserved' AND ${alias}.energy_group IS NOT NULL THEN 'energy'
    ELSE ${alias}.entry_kind END`;
}

export interface OrderingRow {
  id: string;
  set_name: string;
  number: string;
  name: string;
  language: string;
  release_date: string | null;
  pokedex_number: number | null;
}

export type ArrangementMode = 'set-number' | 'release-date' | 'pokedex-number' | 'language';

export type BinderErrorCode =
  | 'binder_rotation_invalid'
  | 'binder_rotation_unavailable'
  | 'binder_order_copy_unavailable'
  | 'binder_order_cancel_copy_unavailable'
  | 'binder_order_active_only'
  | 'binder_order_not_found'
  | 'binder_version_not_found'
  | 'binder_not_found'
  | 'binder_version_not_draft'
  | 'binder_version_archived'
  | 'binder_revision_conflict'
  | 'binder_page_not_found'
  | 'binder_last_page'
  | 'binder_page_order_invalid'
  | 'binder_page_limit_reached'
  | 'binder_page_window_invalid'
  | 'binder_slot_not_found'
  | 'binder_slot_out_of_bounds'
  | 'binder_arrangement_card_missing'
  | 'binder_set_not_found'
  | 'binder_page_no_empty_pockets'
  | 'binder_group_not_found'
  | 'binder_capacity_exceeded'
  | 'binder_capacity_invalid'
  | 'binder_shrink_occupied'
  | 'binder_shift_occupied'
  | 'binder_shift_page_break'
  | 'binder_assignment_incompatible'
  | 'binder_assignment_quantity_exceeded'
  | 'binder_page_contains_targets'
  | 'binder_reserved_page_not_empty'
  | 'reserved_page_full'
  | 'binder_paste_no_space'
  | 'binder_paste_confirmation_required'
  | 'binder_bookmark_reserved_page'
  | 'binder_display_patch_empty'
  | 'card_not_found';

export class BinderDomainError extends Error {
  constructor(
    public readonly code: BinderErrorCode,
    public readonly details?: BinderCapacityError | { locations: BinderSlotLocation[] },
  ) {
    super(code);
    this.name = 'BinderDomainError';
  }
}

function domainError(code: BinderErrorCode): never {
  throw new BinderDomainError(code);
}

function toLayout(row: VersionRow): BinderLayout {
  return binderLayoutSchema.parse({
    kind: row.layout_kind,
    rows: row.rows,
    columns: row.columns,
  });
}

function pagesForCapacity(capacity: number, pageSize: number): number {
  return Math.ceil(capacity / pageSize);
}

function toBinder(row: BinderRow): BinderView {
  const peekColumns =
    row.peek_columns === 0 || row.peek_columns === 1 || row.peek_columns === 2
      ? row.peek_columns
      : 1;
  return {
    id: row.id,
    name: row.name,
    activeVersionId: row.active_version_id,
    updatedAt: new Date(row.updated_at * 1000).toISOString(),
    latestVersionId: row.latest_version_id,
    peekColumns,
    showFrame: row.show_frame === 1,
    pageSection:
      row.page_section === 'bookmark' || row.page_section === 'none'
        ? row.page_section
        : 'reserved',
  };
}

function toSummary(row: VersionRow): BinderVersionSummary {
  return binderVersionSummarySchema.parse({
    id: row.id,
    binderId: row.binder_id,
    versionNumber: row.version_number,
    status: row.status,
    layout: toLayout(row),
    revision: row.revision,
    pageCount: row.page_count,
    capacity: row.capacity,
  });
}

async function readVersion(
  db: D1Database,
  ownerId: string,
  versionId: string,
): Promise<VersionRow> {
  const row = await db
    .prepare(
      `SELECT v.id, v.binder_id, v.version_number, v.status, v.layout_kind,
        v.rows, v.columns, v.revision, v.capacity, COUNT(p.id) AS page_count
       FROM binder_versions v
       JOIN binders b ON b.id = v.binder_id
       LEFT JOIN binder_pages p ON p.binder_version_id = v.id
       WHERE v.id = ?1 AND b.owner_id = ?2
       GROUP BY v.id, v.binder_id, v.version_number, v.status, v.layout_kind,
        v.rows, v.columns, v.revision, v.capacity`,
    )
    .bind(versionId, ownerId)
    .first<VersionRow>();
  if (!row) domainError('binder_version_not_found');
  return row;
}

function expectedRevision(row: VersionRow, expected?: number): number {
  if (expected !== undefined && expected !== row.revision) domainError('binder_revision_conflict');
  return row.revision;
}

function requireEditable(row: VersionRow): void {
  if (row.status === 'archived') domainError('binder_version_archived');
}

function requirePageWindow(page: number, limit: number): void {
  if (
    !Number.isInteger(page) ||
    page < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_PAGE_WINDOW
  )
    domainError('binder_page_window_invalid');
}

function versionAssertion(
  db: D1Database,
  ownerId: string,
  versionId: string,
  revision: number,
  draftOnly: boolean,
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT CASE WHEN EXISTS (
        SELECT 1 FROM binder_versions v JOIN binders b ON b.id = v.binder_id
        WHERE v.id = ?1 AND b.owner_id = ?2 AND v.revision = ?3
          AND (?4 = 0 OR v.status = 'draft')
       ) THEN 1 ELSE json_extract('binder_revision_conflict', '$') END AS valid`,
    )
    .bind(versionId, ownerId, revision, draftOnly ? 1 : 0);
}

async function runVersionBatch(
  db: D1Database,
  ownerId: string,
  versionId: string,
  revision: number,
  draftOnly: boolean,
  statements: D1PreparedStatement[],
): Promise<void> {
  try {
    const mutationId = newId('activity');
    await db.batch([
      versionAssertion(db, ownerId, versionId, revision, draftOnly),
      activitySnapshot(db, versionId, mutationId),
      ...statements,
      ...activityChanges(db, versionId, mutationId),
    ]);
  } catch (error) {
    const current = await readVersion(db, ownerId, versionId);
    if (draftOnly && current.status !== 'draft')
      throw new BinderDomainError('binder_version_not_draft');
    if (current.revision !== revision) throw new BinderDomainError('binder_revision_conflict');
    const message = error instanceof Error ? error.message : String(error);
    for (const code of [
      'binder_order_cancel_copy_unavailable',
      'binder_shrink_occupied',
      'binder_page_limit_reached',
      'binder_assignment_quantity_exceeded',
      'binder_assignment_incompatible',
      'binder_reserved_page_not_empty',
      'binder_slot_not_found',
    ] as const)
      if (message.includes(code)) throw new BinderDomainError(code);
    throw error;
  }
}

async function readPages(
  db: D1Database,
  versionId: string,
  page: number,
  limit: number,
): Promise<BinderPage[]> {
  const pageRows = await db
    .prepare(
      'SELECT id, position, kind, label FROM binder_pages WHERE binder_version_id = ?1 ORDER BY position LIMIT ?2 OFFSET ?3',
    )
    .bind(versionId, limit, page)
    .all<PageRow>();
  if (pageRows.results.length === 0) return [];
  const placeholders = pageRows.results.map((_item, index) => `?${index + 1}`).join(',');
  const slotRows = await db
    .prepare(
      `SELECT slot.binder_page_id, slot.row_index, slot.column_index, slot.card_id,
        ${slotKindSql('slot')} AS entry_kind, slot.label, slot.pokemon_number,
        slot.assigned_card_id, slot.ordered_card_id, slot.ordered_add_copy, slot.ordered_at, slot.rotation, slot.starts_new_page, slot.set_id, slot.set_language,
        target_set.set_name AS set_name,
        COALESCE(target_set.abbreviation, upper(slot.set_id)) AS set_code,
        slot.group_kind, slot.group_key, ${groupSampleSql('slot')} AS group_sample,
        slot.energy_group
       FROM binder_slots slot
       LEFT JOIN catalogue_sets target_set
         ON target_set.set_id = slot.set_id AND target_set.language = slot.set_language
       WHERE slot.binder_page_id IN (${placeholders})
       ORDER BY slot.binder_page_id, slot.row_index, slot.column_index`,
    )
    .bind(...pageRows.results.map((item) => item.id))
    .all<
      SlotRow & { set_name: string | null; set_code: string | null; group_sample: string | null }
    >();
  const slotsByPage = new Map<string, typeof slotRows.results>();
  for (const slot of slotRows.results) {
    const slots = slotsByPage.get(slot.binder_page_id) ?? [];
    slots.push(slot);
    slotsByPage.set(slot.binder_page_id, slots);
  }
  return pageRows.results.map((item) =>
    binderPageSchema.parse({
      id: item.id,
      position: item.position,
      kind: item.kind ?? 'slots',
      label: item.label ?? null,
      slots: (slotsByPage.get(item.id) ?? []).map((slot) => ({
        pageId: slot.binder_page_id,
        row: slot.row_index,
        column: slot.column_index,
        cardId: slot.card_id,
        entryKind: slot.entry_kind ?? (slot.card_id === null ? 'empty' : 'exact-card'),
        label: slot.label ?? null,
        pokemonNumber: slot.pokemon_number ?? null,
        assignedCardId: slot.assigned_card_id ?? null,
        orderedCardId: slot.ordered_card_id ?? null,
        ...(slot.rotation ? { rotation: slot.rotation } : {}),
        startsNewPage: slot.starts_new_page === 1,
        ...(slot.entry_kind === 'set'
          ? {
              setId: slot.set_id,
              setLanguage: slot.set_language,
              setName: slot.set_name ?? slot.set_id,
              setCode: slot.set_code,
            }
          : {}),
        ...((slot.entry_kind === 'illustrator' || slot.entry_kind === 'trainer') && slot.group_key
          ? {
              groupKey: slot.group_key,
              groupName: groupDisplayName(slot.group_kind, slot.group_sample, slot.group_key),
            }
          : {}),
        ...(slot.entry_kind === 'energy' && slot.energy_group
          ? { groupKey: slot.energy_group, groupName: energyName(slot.energy_group) }
          : {}),
      })),
    }),
  );
}

async function mutationResult(
  db: D1Database,
  ownerId: string,
  versionId: string,
  pagePositions: number[],
): Promise<BinderMutationResult> {
  const row = await readVersion(db, ownerId, versionId);
  const unique = [...new Set(pagePositions)]
    .filter((position) => position >= 0 && position < row.page_count)
    .slice(0, 2);
  const pages: BinderPage[] = [];
  for (const position of unique) pages.push(...(await readPages(db, versionId, position, 1)));
  return binderMutationResultSchema.parse({ version: toSummary(row), pages });
}

async function listPageRows(db: D1Database, versionId: string): Promise<PageRow[]> {
  const result = await db
    .prepare(
      'SELECT id, position, kind, label FROM binder_pages WHERE binder_version_id = ?1 ORDER BY position, id LIMIT ?2',
    )
    .bind(versionId, MAX_BINDER_PAGES + 1)
    .all<PageRow>();
  if (result.results.length > MAX_BINDER_PAGES) domainError('binder_page_limit_reached');
  return result.results;
}

function revisionStatements(
  db: D1Database,
  version: VersionRow,
  now: number,
): D1PreparedStatement[] {
  return [
    db
      .prepare('UPDATE binder_versions SET revision = revision + 1 WHERE id = ?1 AND revision = ?2')
      .bind(version.id, version.revision),
    db.prepare('UPDATE binders SET updated_at = ?1 WHERE id = ?2').bind(now, version.binder_id),
  ];
}

export async function createBinder(
  db: D1Database,
  ownerId: string,
  name: string,
  inputLayout: BinderLayout,
  requestedCapacity?: number,
): Promise<BinderMutationResult> {
  const layout = binderLayoutSchema.parse(inputLayout);
  const pageSize = layout.rows * layout.columns;
  const capacity = requestedCapacity ?? pageSize;
  if (!Number.isInteger(capacity) || capacity < 1) domainError('binder_capacity_invalid');
  const pageCount = pagesForCapacity(capacity, pageSize);
  if (pageCount > MAX_BINDER_PAGES) domainError('binder_page_limit_reached');
  const now = nowSeconds();
  const binderId = newId('binder');
  const versionId = newId('binder_version');
  const pages = Array.from({ length: pageCount }, (_unused, position) => ({
    id: newId('page'),
    position,
  }));
  await db.batch([
    db
      .prepare(
        `INSERT INTO binders (id, owner_id, name, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?4)`,
      )
      .bind(binderId, ownerId, name, now),
    db
      .prepare(
        `INSERT INTO binder_versions
          (id, binder_id, version_number, status, layout_kind, rows, columns, revision, capacity, created_at)
         VALUES (?1, ?2, 1, 'active', ?3, ?4, ?5, 1, ?6, ?7)`,
      )
      .bind(versionId, binderId, layout.kind, layout.rows, layout.columns, capacity, now),
    db.prepare('UPDATE binders SET active_version_id = ?1 WHERE id = ?2').bind(versionId, binderId),
    db
      .prepare(
        `INSERT INTO binder_pages (id, binder_version_id, position)
         SELECT json_extract(value, '$.id'), ?1, CAST(json_extract(value, '$.position') AS INTEGER)
         FROM json_each(?2)`,
      )
      .bind(versionId, JSON.stringify(pages)),
    db
      .prepare(
        `WITH RECURSIVE rows(value) AS (
           SELECT 0 UNION ALL SELECT value + 1 FROM rows WHERE value + 1 < ?2
         ), columns(value) AS (
           SELECT 0 UNION ALL SELECT value + 1 FROM columns WHERE value + 1 < ?3
         )
         INSERT INTO binder_slots (binder_page_id, row_index, column_index, card_id)
         SELECT json_extract(page.value, '$.id'), rows.value, columns.value, NULL
         FROM json_each(?1) page CROSS JOIN rows CROSS JOIN columns
         WHERE CAST(json_extract(page.value, '$.position') AS INTEGER) * (?2 * ?3)
           + rows.value * ?3 + columns.value < ?4`,
      )
      .bind(JSON.stringify(pages), layout.rows, layout.columns, capacity),
  ]);
  return mutationResult(db, ownerId, versionId, [0]);
}

export async function listBinders(db: D1Database, ownerId: string): Promise<BinderView[]> {
  const result = await db
    .prepare(
      `SELECT b.id, b.name, b.active_version_id, b.updated_at, b.peek_columns, b.show_frame, b.page_section,
        (SELECT v.id FROM binder_versions v WHERE v.binder_id = b.id
         ORDER BY v.version_number DESC LIMIT 1) AS latest_version_id
       FROM binders b WHERE b.owner_id = ?1 ORDER BY b.updated_at DESC`,
    )
    .bind(ownerId)
    .all<BinderRow>();
  return result.results.map(toBinder);
}

export async function patchBinderDisplay(
  db: D1Database,
  ownerId: string,
  binderId: string,
  patch: { peekColumns?: 0 | 1 | 2; showFrame?: boolean; pageSection?: PageSection },
): Promise<BinderView> {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.peekColumns !== undefined) {
    sets.push(`peek_columns = ?${values.length + 1}`);
    values.push(patch.peekColumns);
  }
  if (patch.showFrame !== undefined) {
    sets.push(`show_frame = ?${values.length + 1}`);
    values.push(patch.showFrame ? 1 : 0);
  }
  if (patch.pageSection !== undefined) {
    sets.push(`page_section = ?${values.length + 1}`);
    values.push(patch.pageSection);
  }
  if (sets.length === 0) domainError('binder_display_patch_empty');
  // binders_epoch_after_update's second statement (OLD.owner_id <> NEW.owner_id)
  // matches zero rows on an ordinary same-owner update, and D1/SQLite's
  // reported change count reflects the last statement a trigger runs — not
  // the top-level UPDATE. So existence is checked separately rather than by
  // trusting meta.changes on this statement.
  const existing = await db
    .prepare('SELECT id FROM binders WHERE id = ?1 AND owner_id = ?2')
    .bind(binderId, ownerId)
    .first<{ id: string }>();
  if (!existing) domainError('binder_not_found');
  const now = nowSeconds();
  await db
    .prepare(
      `UPDATE binders SET ${sets.join(', ')}, updated_at = ?${values.length + 1}
       WHERE id = ?${values.length + 2} AND owner_id = ?${values.length + 3}`,
    )
    .bind(...values, now, binderId, ownerId)
    .run();
  const row = await db
    .prepare(
      `SELECT b.id, b.name, b.active_version_id, b.updated_at, b.peek_columns, b.show_frame, b.page_section,
        (SELECT v.id FROM binder_versions v WHERE v.binder_id = b.id
         ORDER BY v.version_number DESC LIMIT 1) AS latest_version_id
       FROM binders b WHERE b.id = ?1 AND b.owner_id = ?2`,
    )
    .bind(binderId, ownerId)
    .first<BinderRow>();
  if (!row) domainError('binder_not_found');
  return toBinder(row);
}

export async function getBinderInsertDestinations(
  db: D1Database,
  ownerId: string,
  versionId: string,
  cardId?: string,
): Promise<BinderInsertDestinations> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  const card = cardId
    ? await db
        .prepare(
          'SELECT id, category, pokedex_number FROM catalogue_cards WHERE id = ?1 AND (owner_id IS NULL OR owner_id = ?2)',
        )
        .bind(cardId, ownerId)
        .first<{ id: string; category: string; pokedex_number: number | null }>()
    : null;
  if (cardId && !card) domainError('card_not_found');
  const slots = await materializedSlots(db, versionId);
  let lastUsed = -1;
  slots.forEach((slot, index) => {
    if (slot.page_kind === 'reserved' || slotEntry(slot) !== null || slot.is_manual_gap === 1)
      lastUsed = index;
  });
  const append = slots.slice(lastUsed + 1).find((slot) => slot.page_kind !== 'reserved');
  const at = (slot: MaterializedSlot): BinderSlotLocation => ({
    page: slot.page_position,
    row: slot.row_index,
    column: slot.column_index,
  });
  const matches: BinderInsertDestinations['matches'] = [];
  let matchCount = 0;
  if (card) {
    const pokemonNumber =
      card.category === 'pokemon' &&
      card.pokedex_number !== null &&
      Number.isInteger(card.pokedex_number) &&
      card.pokedex_number >= 1 &&
      card.pokedex_number <= NATIONAL_POKEDEX.length
        ? card.pokedex_number
        : null;
    const rows = await db
      .prepare(
        `SELECT s.card_id, s.pokemon_number, s.assigned_card_id, p.position AS page_position, s.row_index, s.column_index,
        COUNT(*) OVER () AS match_count
      FROM binder_slots s JOIN binder_pages p ON p.id = s.binder_page_id
      LEFT JOIN catalogue_cards existing ON existing.id = s.card_id
      WHERE p.binder_version_id = ?1 AND p.kind <> 'reserved'
        AND (s.card_id = ?2 OR (?3 IS NOT NULL AND ((s.entry_kind = 'pokemon' AND s.pokemon_number = ?3)
          OR (s.entry_kind = 'exact-card' AND existing.category = 'pokemon' AND existing.pokedex_number = ?3))))
      ORDER BY p.position,s.row_index,s.column_index LIMIT 100`,
      )
      .bind(versionId, card.id, pokemonNumber)
      .all<{
        card_id: string | null;
        pokemon_number: number | null;
        assigned_card_id: string | null;
        page_position: number;
        row_index: number;
        column_index: number;
        match_count: number;
      }>();
    matchCount = rows.results[0]?.match_count ?? 0;
    for (const row of rows.results)
      matches.push({
        page: row.page_position,
        row: row.row_index,
        column: row.column_index,
        cardId: row.card_id === null ? null : cardIdSchema.parse(row.card_id),
        pokemonNumber: row.pokemon_number,
        assignedCardId:
          row.assigned_card_id === null ? null : cardIdSchema.parse(row.assigned_card_id),
      });
  }
  const pageSize = version.rows * version.columns;
  const requiredCapacity = append
    ? version.capacity
    : slots.at(-1)?.page_kind === 'reserved'
      ? Math.ceil(version.capacity / pageSize) * pageSize + 1
      : version.capacity + 1;
  return {
    versionId,
    revision: version.revision,
    capacity: version.capacity,
    requiredCapacity,
    maxCapacity: MAX_BINDER_PAGES * pageSize,
    matches,
    matchCount,
    appendAt: append ? at(append) : null,
  };
}

export async function deleteBinder(
  db: D1Database,
  ownerId: string,
  binderId: string,
  confirmationName: string,
): Promise<void> {
  // Cascades remove only this binder's versions, pages, and slots. Catalogue
  // cards and collection quantities are independent and must remain intact.
  const deleted = await db
    .prepare('DELETE FROM binders WHERE id = ?1 AND owner_id = ?2 AND name = ?3 RETURNING id')
    .bind(binderId, ownerId, confirmationName)
    .first<{ id: string }>();
  if (!deleted) domainError('binder_not_found');
}

export async function activeBinderShortages(
  db: D1Database,
  ownerId: string,
  page = { offset: 0, limit: MAX_SHORTAGE_PAGE },
): Promise<{
  shortages: BinderShortage[];
  pokemonShortages: BinderPokemonShortage[];
  totalMissing: number;
  totalEntries: number;
  snapshot: string;
  nextOffset: number | null;
}> {
  const exact = await db
    .prepare(
      `WITH assigned AS (
         SELECT slot.assigned_card_id AS card_id, COUNT(*) AS assigned
         FROM binder_slots slot JOIN binder_pages page ON page.id=slot.binder_page_id
         JOIN binder_versions version ON version.id=page.binder_version_id
         JOIN binders binder ON binder.id=version.binder_id
         WHERE binder.owner_id=?1 AND version.status='active' AND slot.assigned_card_id IS NOT NULL
         GROUP BY slot.assigned_card_id
       ), targets AS (
         SELECT slot.card_id, COUNT(*) AS required FROM binder_slots slot
         JOIN binder_pages page ON page.id=slot.binder_page_id
         JOIN binder_versions version ON version.id=page.binder_version_id
         JOIN binders binder ON binder.id=version.binder_id
         WHERE binder.owner_id=?1 AND version.status='active' AND slot.entry_kind='exact-card'
           AND slot.assigned_card_id IS NULL AND slot.ordered_card_id IS NULL GROUP BY slot.card_id
       )
       SELECT targets.card_id, card.pokedex_number, targets.required,
         COALESCE(collection.quantity,0) AS owned, COALESCE(assigned.assigned,0) AS assigned,
         MAX(COALESCE(collection.quantity,0)-COALESCE(assigned.assigned,0),0) AS available
       FROM targets JOIN catalogue_cards card ON card.id=targets.card_id
       LEFT JOIN collection_cards collection ON collection.owner_id=?1 AND collection.card_id=targets.card_id
       LEFT JOIN assigned ON assigned.card_id=targets.card_id
       ORDER BY card.name COLLATE NOCASE,card.set_name,card.number,targets.card_id`,
    )
    .bind(ownerId)
    .all<{
      card_id: string;
      pokedex_number: number | null;
      required: number;
      owned: number;
      assigned: number;
      available: number;
    }>();
  const pokemon = await db
    .prepare(
      `WITH assigned AS (
       SELECT card.pokedex_number, COUNT(*) AS assigned FROM binder_slots slot
       JOIN binder_pages page ON page.id=slot.binder_page_id
       JOIN binder_versions version ON version.id=page.binder_version_id
       JOIN binders binder ON binder.id=version.binder_id
       JOIN catalogue_cards card ON card.id=slot.assigned_card_id
       WHERE binder.owner_id=?1 AND version.status='active' AND slot.assigned_card_id IS NOT NULL
       GROUP BY card.pokedex_number
     ), targets AS (
       SELECT slot.pokemon_number, COUNT(*) AS required FROM binder_slots slot
       JOIN binder_pages page ON page.id=slot.binder_page_id
       JOIN binder_versions version ON version.id=page.binder_version_id
       JOIN binders binder ON binder.id=version.binder_id
       WHERE binder.owner_id=?1 AND version.status='active' AND slot.entry_kind='pokemon'
         AND slot.assigned_card_id IS NULL AND slot.ordered_card_id IS NULL GROUP BY slot.pokemon_number
     ), owned AS (
       SELECT card.pokedex_number, SUM(collection.quantity) AS owned FROM catalogue_cards card
       JOIN collection_cards collection ON collection.card_id=card.id
       WHERE collection.owner_id=?1 AND card.category='pokemon' GROUP BY card.pokedex_number
     )
     SELECT targets.pokemon_number, targets.required, COALESCE(owned.owned,0) AS owned,
       COALESCE(assigned.assigned,0) AS assigned,
       MAX(COALESCE(owned.owned,0)-COALESCE(assigned.assigned,0),0) AS available
     FROM targets LEFT JOIN owned ON owned.pokedex_number=targets.pokemon_number
     LEFT JOIN assigned ON assigned.pokedex_number=targets.pokemon_number
     ORDER BY targets.pokemon_number`,
    )
    .bind(ownerId)
    .all<{
      pokemon_number: number;
      required: number;
      owned: number;
      assigned: number;
      available: number;
    }>();
  const allocated = new Map<number, number>();
  for (const row of exact.results) {
    row.available = Math.min(row.required, row.available);
    if (row.pokedex_number !== null)
      allocated.set(row.pokedex_number, (allocated.get(row.pokedex_number) ?? 0) + row.available);
  }
  for (const row of pokemon.results)
    row.available = Math.max(row.available - (allocated.get(row.pokemon_number) ?? 0), 0);
  const shortages = exact.results
    .filter((row) => row.required > row.available)
    .map((row) => ({
      cardId: cardIdSchema.parse(row.card_id),
      required: row.required,
      owned: row.owned,
      assigned: row.assigned,
      available: row.available,
      missing: row.required - row.available,
    }));
  const pokemonShortages = pokemon.results
    .filter((row) => row.required > row.available)
    .map((row) => ({
      pokemonNumber: row.pokemon_number,
      required: row.required,
      owned: row.owned,
      assigned: row.assigned,
      available: row.available,
      missing: row.required - row.available,
    }));
  return {
    shortages: shortages.slice(page.offset, page.offset + page.limit),
    snapshot: createHash('sha256')
      .update(JSON.stringify([shortages, pokemonShortages]))
      .digest('hex'),
    pokemonShortages: pokemonShortages.slice(page.offset, page.offset + page.limit),
    totalMissing: [...shortages, ...pokemonShortages].reduce(
      (total, item) => total + item.missing,
      0,
    ),
    totalEntries: shortages.length + pokemonShortages.length,
    nextOffset:
      page.offset + page.limit < Math.max(shortages.length, pokemonShortages.length)
        ? page.offset + page.limit
        : null,
  };
}

export async function getBinderVersion(
  db: D1Database,
  ownerId: string,
  versionId: string,
  page = 0,
  limit = 1,
): Promise<BinderVersionPages> {
  requirePageWindow(page, limit);
  const row = await readVersion(db, ownerId, versionId);
  const pages = await readPages(db, versionId, page, limit);
  return binderVersionPagesSchema.parse({
    version: toSummary(row),
    pages,
    nextPage: page + pages.length < row.page_count ? page + pages.length : null,
  });
}

export async function getBinderPlannerSummary(db: D1Database, ownerId: string, versionId: string) {
  const version = await readVersion(db, ownerId, versionId);
  const pages = await listPageRows(db, versionId);
  const slots = await materializedSlots(db, versionId);
  const usable = slots.filter((slot) => slot.page_kind !== 'reserved');
  const physical = physicalEntries(usable);
  const generatedPadding = generatedPaddingIndices(
    physical,
    0,
    manualGapIndices(usable, physical),
  ).size;
  const targets = slots.filter((slot) => isTargetKind(slot.entry_kind)).length;
  const reservedSleeves = slots.filter((slot) => slot.entry_kind === 'reserved').length;
  return {
    pageIds: pages.map((page) => page.id),
    revision: version.revision,
    targets,
    placed: slots.filter((slot) => slot.assigned_card_id != null).length,
    ordered: slots.filter((slot) => slot.ordered_card_id != null).length,
    reservedSleeves,
    reservedPages: pages.filter((page) => page.kind === 'reserved').length,
    generatedPadding,
    available: Math.max(
      0,
      usable.filter((slot) => slotEntry(slot) === null).length - generatedPadding,
    ),
    capacity: version.capacity,
    pageSize: version.rows * version.columns,
  };
}

export async function searchBinderSpaces(
  db: D1Database,
  ownerId: string,
  versionId: string,
  input: { q: string; offset?: number },
): Promise<BinderSearchResult> {
  const { q, offset } = binderSearchQuerySchema.parse(input);
  const version = await readVersion(db, ownerId, versionId);
  const query = normalizePokemonSearchText(q);
  // SQLite lower() only folds ASCII. Bind the Unicode case variants needed by this query
  // as JSON so accented names and labels work without interpolating input into SQL.
  const folds = [...new Set(query)].flatMap((character) => {
    const upper = character.toLocaleUpperCase('en-AU');
    return upper !== character && [...upper].some((value) => (value.codePointAt(0) ?? 0) > 127)
      ? [[upper, character]]
      : [];
  });
  const foldText = (expression: string): string =>
    folds.reduce(
      (sql, _pair, index) =>
        `replace(${sql},json_extract(?8,'$[${index}][0]'),json_extract(?8,'$[${index}][1]'))`,
      `replace(replace(replace(lower(${expression}), '’', char(39)), 'nidoran ♀', 'nidoran♀'), 'nidoran ♂', 'nidoran♂')`,
    );
  const pokemonNumber = /^#?\d+$/u.test(query) ? Number(query.replace('#', '')) : null;
  const pokemon = NATIONAL_POKEDEX.filter((entry) =>
    pokemonNumber !== null
      ? entry.number === pokemonNumber
      : `${formatDexNumber(entry.number)} ${entry.number} ${entry.name} ${entry.discoveryCategory}`
          .toLocaleLowerCase('en-AU')
          .includes(query),
  ).map((entry) => entry.number);
  const result = await db
    .prepare(
      `
    SELECT p.position AS page, s.row_index AS row, s.column_index AS column,
      ${slotKindSql('s')} AS kind, s.pokemon_number, s.assigned_card_id,s.ordered_card_id,
      CASE WHEN s.entry_kind='exact-card' THEN s.card_id END AS target_card_id,
      CASE WHEN s.set_id IS NOT NULL THEN 'Any card · ' || COALESCE(target_set.set_name, s.set_id)
        WHEN s.entry_kind = 'reserved' THEN 'Reserved: ' || COALESCE(s.label, 'sleeve')
        WHEN s.entry_kind = 'empty' THEN 'Empty pocket'
        WHEN s.entry_kind = 'exact-card' THEN COALESCE(c.name, 'Exact card target') || ' · ' || COALESCE(c.set_name, '') || ' · ' || COALESCE(c.number, '')
        ELSE '' END AS label,
      CASE WHEN placed.id IS NOT NULL THEN placed.name || ' · ' || placed.set_name || ' · ' || placed.number
        END AS placed_label,
      s.group_kind, s.group_key, ${groupSampleSql('s')} AS group_sample, s.energy_group
    FROM binder_slots s JOIN binder_pages p ON p.id=s.binder_page_id
    LEFT JOIN catalogue_cards c ON c.id=s.card_id
    LEFT JOIN catalogue_sets target_set
      ON target_set.set_id=s.set_id AND target_set.language=s.set_language
    LEFT JOIN catalogue_cards placed ON placed.id=COALESCE(s.assigned_card_id,s.ordered_card_id)
    WHERE p.binder_version_id=?1
      AND p.position*?4+s.row_index*?5+s.column_index < ?6
      -- The displayed set identifies the printing, but does not match a binder search.
      AND ((placed.id IS NOT NULL AND instr(${foldText("placed.name || ' ' || placed.number || ' ' || COALESCE(placed.artist,'') || ' ' || COALESCE(placed.rarity,'')")},?2)>0)
        OR (s.entry_kind='pokemon' AND s.pokemon_number IN (SELECT value FROM json_each(?3)))
        OR (s.group_kind='illustrator' AND instr(${foldText(`'illustrator ' || COALESCE(${groupSampleSql('s')},'')`)},?2)>0)
        OR (s.group_kind='trainer' AND (instr(s.group_key,?9)>0 OR instr('trainer',?2)>0))
        OR (s.energy_group IS NOT NULL AND (instr('energy',?2)>0 OR instr(?2, s.energy_group)>0))
        OR (s.entry_kind='reserved' AND s.set_id IS NULL AND s.group_kind IS NULL AND s.energy_group IS NULL AND instr(${foldText("COALESCE(s.label,'')")},?2)>0)
        OR (s.entry_kind='empty' AND instr('empty pocket',?2)>0)
        OR (s.entry_kind='exact-card' AND c.id IS NOT NULL AND instr(${foldText("c.name || ' ' || c.number || ' ' || COALESCE(c.artist,'') || ' ' || COALESCE(c.rarity,'')")},?2)>0))
    UNION ALL
    SELECT position AS page,NULL AS row,NULL AS column,'reserved-page' AS kind,NULL AS pokemon_number,NULL AS assigned_card_id,NULL AS ordered_card_id,
      NULL AS target_card_id,
      CASE WHEN kind='reserved' THEN 'Reserved page: ' || COALESCE(label,'Unlabelled')
        ELSE 'Page: ' || label END AS label,
      NULL AS placed_label, NULL AS group_kind, NULL AS group_key, NULL AS group_sample,
      NULL AS energy_group
    FROM binder_pages WHERE binder_version_id=?1 AND label IS NOT NULL
      AND instr(${foldText('label')},?2)>0
      AND json_valid(?8)
    ORDER BY page,row,column LIMIT ${GALLERY_PAGE_SIZE + 1} OFFSET ?7
  `,
    )
    .bind(
      versionId,
      query,
      JSON.stringify(pokemon),
      version.rows * version.columns,
      version.columns,
      version.capacity,
      offset,
      JSON.stringify(folds),
      // Trainer keys are letters and digits only, so the query is compared the same way.
      query.normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, '') || '\u0000',
    )
    .all<{
      page: number;
      row: number | null;
      column: number | null;
      kind: string;
      pokemon_number: number | null;
      assigned_card_id: string | null;
      ordered_card_id: string | null;
      target_card_id: string | null;
      label: string;
      placed_label: string | null;
      group_kind: string | null;
      group_key: string | null;
      group_sample: string | null;
      energy_group: string | null;
    }>();
  return binderSearchResultSchema.parse({
    matches: result.results.slice(0, GALLERY_PAGE_SIZE).map((row) => {
      const species = row.pokemon_number ? NATIONAL_POKEDEX[row.pokemon_number - 1] : undefined;
      return {
        page: row.page,
        row: row.row,
        column: row.column,
        kind: row.kind,
        placed: row.assigned_card_id !== null,
        assignedCardId: row.assigned_card_id,
        orderedCardId: row.ordered_card_id,
        targetCardId: row.target_card_id,
        pokemonNumber: row.pokemon_number,
        // A filled pocket is named by the card in it; an open one by what it wants.
        label:
          row.placed_label ??
          (species
            ? `${formatDexNumber(species.number)} ${species.name} · ${species.discoveryCategory}`
            : row.group_key
              ? `Any card · ${groupDisplayName(row.group_kind, row.group_sample, row.group_key)}`
              : row.energy_group
                ? `Any card · ${energyName(row.energy_group)}`
                : row.label),
      };
    }),
    nextOffset: result.results.length > GALLERY_PAGE_SIZE ? offset + GALLERY_PAGE_SIZE : null,
  });
}

export async function getBinderVersionShortages(
  db: D1Database,
  ownerId: string,
  versionId: string,
  offset = 0,
  limit = MAX_SHORTAGE_PAGE,
): Promise<{
  shortages: BinderShortage[];
  pokemonShortages: BinderPokemonShortage[];
  readyToPlace: BinderReadyToPlace;
  nextOffset: number | null;
}> {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1)
    domainError('binder_page_window_invalid');
  const version = await readVersion(db, ownerId, versionId);
  const bounded = Math.min(limit, MAX_SHORTAGE_PAGE);
  const exact = await db
    .prepare(
      `WITH assignments AS (
         SELECT slot.assigned_card_id AS card_id, COUNT(*) AS assigned
         FROM binder_slots slot JOIN binder_pages page ON page.id = slot.binder_page_id
         JOIN binder_versions scope_version ON scope_version.id = page.binder_version_id
         JOIN binders scope_binder ON scope_binder.id = scope_version.binder_id
         WHERE scope_binder.owner_id = ?2 AND slot.assigned_card_id IS NOT NULL
           AND (scope_version.id = ?1 OR (scope_version.status = 'active'
             AND (?3 = 'active' OR scope_version.binder_id <> ?4)))
         GROUP BY slot.assigned_card_id
       ), targets AS (
         SELECT slot.card_id, COUNT(*) AS required
         FROM binder_slots slot JOIN binder_pages page ON page.id = slot.binder_page_id
         WHERE page.binder_version_id = ?1 AND slot.entry_kind = 'exact-card'
           AND slot.assigned_card_id IS NULL AND slot.ordered_card_id IS NULL GROUP BY slot.card_id
       )
       SELECT targets.card_id, card.pokedex_number, targets.required,
         COALESCE(collection.quantity, 0) AS owned,
         COALESCE(assignments.assigned, 0) AS assigned,
         MAX(COALESCE(collection.quantity, 0) - COALESCE(assignments.assigned, 0), 0) AS available
       FROM targets LEFT JOIN collection_cards collection
         ON collection.owner_id = ?2 AND collection.card_id = targets.card_id
       LEFT JOIN catalogue_cards card ON card.id = targets.card_id
       LEFT JOIN assignments ON assignments.card_id = targets.card_id`,
    )
    .bind(versionId, ownerId, version.status, version.binder_id)
    .all<{
      card_id: string;
      pokedex_number: number | null;
      required: number;
      owned: number;
      assigned: number;
      available: number;
    }>();
  const pokemon = await db
    .prepare(
      `WITH assignments AS (
         SELECT card.pokedex_number, COUNT(*) AS assigned
         FROM binder_slots slot JOIN binder_pages page ON page.id = slot.binder_page_id
         JOIN binder_versions scope_version ON scope_version.id = page.binder_version_id
         JOIN binders scope_binder ON scope_binder.id = scope_version.binder_id
         JOIN catalogue_cards card ON card.id = slot.assigned_card_id
         WHERE scope_binder.owner_id = ?2 AND slot.assigned_card_id IS NOT NULL
           AND (scope_version.id = ?1 OR (scope_version.status = 'active'
             AND (?3 = 'active' OR scope_version.binder_id <> ?4)))
         GROUP BY card.pokedex_number
       ), targets AS (
         SELECT slot.pokemon_number, COUNT(*) AS required
         FROM binder_slots slot JOIN binder_pages page ON page.id = slot.binder_page_id
         WHERE page.binder_version_id = ?1 AND slot.entry_kind = 'pokemon'
           AND slot.assigned_card_id IS NULL AND slot.ordered_card_id IS NULL GROUP BY slot.pokemon_number
       ), owned AS (
         SELECT card.pokedex_number, SUM(collection.quantity) AS owned
         FROM catalogue_cards card JOIN collection_cards collection ON collection.card_id = card.id
         WHERE collection.owner_id = ?2 AND card.category = 'pokemon'
         GROUP BY card.pokedex_number
       )
       SELECT targets.pokemon_number, targets.required, COALESCE(owned.owned, 0) AS owned,
         COALESCE(assignments.assigned, 0) AS assigned,
         MAX(COALESCE(owned.owned, 0) - COALESCE(assignments.assigned, 0), 0) AS available
       FROM targets LEFT JOIN owned ON owned.pokedex_number = targets.pokemon_number
       LEFT JOIN assignments ON assignments.pokedex_number = targets.pokemon_number`,
    )
    .bind(versionId, ownerId, version.status, version.binder_id)
    .all<{
      pokemon_number: number;
      required: number;
      owned: number;
      assigned: number;
      available: number;
    }>();
  // Exact targets have only one compatible card, so reserve their copies first.
  // Pokemon targets then share the residual species pool. This joint allocation
  // prevents one physical copy from making both target kinds ready.
  const exactAllocatedByPokemon = new Map<number, number>();
  for (const row of exact.results) {
    row.available = Math.min(row.required, row.available);
    if (row.pokedex_number !== null)
      exactAllocatedByPokemon.set(
        row.pokedex_number,
        (exactAllocatedByPokemon.get(row.pokedex_number) ?? 0) + row.available,
      );
  }
  for (const row of pokemon.results)
    row.available = Math.max(
      row.available - (exactAllocatedByPokemon.get(row.pokemon_number) ?? 0),
      0,
    );
  const exactShortages = exact.results
    .filter((row) => row.required > row.available)
    .sort((left, right) => right.required - right.available - (left.required - left.available));
  const pokemonShortages: BinderPokemonShortage[] = pokemon.results
    .filter((row) => row.required > row.available)
    .sort((left, right) => right.required - right.available - (left.required - left.available))
    .slice(offset, offset + bounded)
    .map((row) => ({
      pokemonNumber: row.pokemon_number,
      required: row.required,
      owned: row.owned,
      assigned: row.assigned,
      available: row.available,
      missing: row.required - row.available,
    }));
  const readyToPlace: BinderReadyToPlace = {
    exactTargets: exact.results.reduce(
      (sum, row) => sum + Math.min(row.required, row.available),
      0,
    ),
    pokemonTargets: pokemon.results.reduce(
      (sum, row) => sum + Math.min(row.required, row.available),
      0,
    ),
  };
  const rows = exactShortages.slice(offset, offset + bounded);
  return {
    shortages: rows.map((row) => ({
      cardId: cardIdSchema.parse(row.card_id),
      required: row.required,
      owned: row.owned,
      assigned: row.assigned,
      available: row.available,
      missing: row.required - row.available,
    })),
    pokemonShortages,
    readyToPlace,
    nextOffset:
      exactShortages.length > offset + bounded ||
      pokemon.results.filter((row) => row.required > row.available).length > offset + bounded
        ? offset + bounded
        : null,
  };
}

export async function getBinderAssignmentCandidates(
  db: D1Database,
  ownerId: string,
  versionId: string,
  location: BinderSlotLocation,
): Promise<{ candidates: BinderAssignmentCandidate[] }> {
  const version = await readVersion(db, ownerId, versionId);
  validateLocation(version, location);
  const target = await db
    .prepare(
      `SELECT slot.binder_page_id, slot.row_index, slot.column_index, slot.card_id,
        ${slotKindSql('slot')} AS entry_kind, slot.label, slot.pokemon_number, slot.assigned_card_id, slot.ordered_card_id, slot.ordered_add_copy, slot.ordered_at, slot.rotation,
        slot.starts_new_page, slot.is_manual_gap, slot.set_id, slot.set_language,
        slot.group_kind, slot.group_key, slot.energy_group,
        page.position AS page_position, page.kind AS page_kind
       FROM binder_pages page JOIN binder_slots slot ON slot.binder_page_id = page.id
       WHERE page.binder_version_id = ?1 AND page.position = ?2
         AND slot.row_index = ?3 AND slot.column_index = ?4 LIMIT 1`,
    )
    .bind(versionId, location.page, location.row, location.column)
    .first<MaterializedSlot>();
  if (!target) domainError('binder_slot_not_found');
  if (!isTargetKind(target.entry_kind)) domainError('binder_slot_not_found');
  // The owner filter repeats the collection write-side check on purpose: a
  // collection row naming someone else's custom card (written before that
  // check existed) must still never surface that card's name here.
  const result = await db
    .prepare(
      `WITH assignments AS (
         SELECT slot.assigned_card_id AS card_id, COUNT(*) AS assigned
         FROM binder_slots slot JOIN binder_pages page ON page.id = slot.binder_page_id
         JOIN binder_versions scope_version ON scope_version.id = page.binder_version_id
         JOIN binders scope_binder ON scope_binder.id = scope_version.binder_id
         WHERE scope_binder.owner_id = ?2 AND slot.assigned_card_id IS NOT NULL
           AND (scope_version.id = ?1 OR (scope_version.status = 'active'
             AND (?3 = 'active' OR scope_version.binder_id <> ?4)))
         GROUP BY slot.assigned_card_id
       )
       SELECT card.id, card.name, card.set_name, card.number, card.language,
         collection.quantity AS owned, COALESCE(assignments.assigned, 0) AS assigned,
         MAX(collection.quantity - COALESCE(assignments.assigned, 0), 0) AS available
       FROM catalogue_cards card JOIN collection_cards collection
         ON collection.owner_id = ?2 AND collection.card_id = card.id AND collection.quantity > 0
       LEFT JOIN assignments ON assignments.card_id = card.id
       WHERE (card.owner_id IS NULL OR card.owner_id = ?2)
         AND ((?5 = 'exact-card' AND card.id = ?6)
          OR (?5 = 'pokemon' AND card.category = 'pokemon' AND card.pokedex_number = ?7)
          OR (?5 = 'set' AND card.set_id = ?8 AND card.language = ?9)
          OR (?5 = 'illustrator' AND card.artist_key = ?10)
          OR (?5 = 'trainer' AND card.trainer_key = ?10)
          OR (?5 = 'energy' AND card.category = 'energy'
            AND (?11 = 'all' OR card.energy_key = ?11)))
       ORDER BY available DESC, card.set_name, card.number, card.name, card.id LIMIT 500`,
    )
    .bind(
      versionId,
      ownerId,
      version.status,
      version.binder_id,
      target.entry_kind,
      target.card_id,
      target.pokemon_number,
      target.set_id ?? null,
      target.set_language ?? null,
      target.group_key ?? null,
      target.energy_group ?? null,
    )
    .all<{
      id: string;
      name: string;
      set_name: string;
      number: string;
      language: BinderAssignmentCandidate['language'];
      owned: number;
      assigned: number;
      available: number;
    }>();
  return binderAssignmentCandidatesSchema.parse({
    candidates: result.results.map((row) => ({
      cardId: row.id,
      name: row.name,
      setName: row.set_name,
      number: row.number,
      language: row.language,
      owned: row.owned,
      assigned: row.assigned,
      available: row.available,
    })),
  });
}

async function addBinderPageOnce(
  db: D1Database,
  ownerId: string,
  versionId: string,
  requestedRevision?: number,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  return resizeBinderCapacity(
    db,
    ownerId,
    versionId,
    version.capacity + version.rows * version.columns,
    version.revision,
  );
}

export async function addBinderPage(
  db: D1Database,
  ownerId: string,
  versionId: string,
  requestedRevision?: number,
): Promise<BinderMutationResult> {
  if (requestedRevision !== undefined)
    return addBinderPageOnce(db, ownerId, versionId, requestedRevision);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await addBinderPageOnce(db, ownerId, versionId);
    } catch (error) {
      if (!(error instanceof BinderDomainError) || error.code !== 'binder_revision_conflict')
        throw error;
    }
  }
  throw new BinderDomainError('binder_revision_conflict');
}

const PAGE_REMOVAL_STATE_SQL = `SELECT page.kind, COUNT(slot.binder_page_id) AS count,
  COUNT(*) FILTER (WHERE ${ASSIGNABLE_SQL}) AS targets,
  COUNT(*) FILTER (WHERE (entry_kind = 'reserved' AND NOT ${ASSIGNABLE_SQL})
    OR assigned_card_id IS NOT NULL OR ordered_card_id IS NOT NULL
    OR (entry_kind = 'empty' AND starts_new_page = 1)
  ) AS protected
FROM binder_pages page LEFT JOIN binder_slots slot ON slot.binder_page_id = page.id
WHERE page.id = ?1 AND page.binder_version_id = ?2
GROUP BY page.id`;

export async function deleteBinderPage(
  db: D1Database,
  ownerId: string,
  versionId: string,
  pageId: string,
  requestedRevision?: number,
  confirmedTargetCount = 0,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const pages = await listPageRows(db, versionId);
  const page = pages.find((item) => item.id === pageId);
  if (!page) domainError('binder_page_not_found');
  if (pages.length <= 1) domainError('binder_last_page');
  const deletedSlots = await db
    .prepare(PAGE_REMOVAL_STATE_SQL)
    .bind(pageId, versionId)
    .first<{ kind: string; count: number; targets: number; protected: number }>();
  if (!deletedSlots?.count) domainError('binder_slot_not_found');
  if (deletedSlots.kind === 'reserved' || deletedSlots.protected > 0)
    domainError('binder_shrink_occupied');
  if (deletedSlots.targets !== confirmedTargetCount)
    domainError(confirmedTargetCount > 0 ? 'binder_revision_conflict' : 'binder_shrink_occupied');
  const remaining = pages.filter((item) => item.id !== pageId);
  const offset = pages.length + 1;
  const now = nowSeconds();
  await runVersionBatch(db, ownerId, versionId, version.revision, false, [
    // A backup can restore the same revision with different placements.
    db
      .prepare(
        `SELECT CASE WHEN EXISTS (
           SELECT 1 FROM (${PAGE_REMOVAL_STATE_SQL})
           WHERE kind <> 'reserved' AND protected = 0 AND targets = ?3 AND count = ?4
         ) THEN 1 ELSE json_extract('{}', 'binder_shrink_occupied') END AS valid`,
      )
      .bind(pageId, versionId, confirmedTargetCount, deletedSlots.count),
    db.prepare('DELETE FROM binder_pages WHERE id = ?1').bind(pageId),
    db
      .prepare('UPDATE binder_pages SET position = position + ?1 WHERE binder_version_id = ?2')
      .bind(offset, versionId),
    ...remaining.map((item, position) =>
      db.prepare('UPDATE binder_pages SET position = ?1 WHERE id = ?2').bind(position, item.id),
    ),
    db
      .prepare('UPDATE binder_versions SET capacity = capacity - ?1 WHERE id = ?2')
      .bind(deletedSlots.count, versionId),
    ...revisionStatements(db, version, now),
  ]);
  return mutationResult(db, ownerId, versionId, [Math.min(page.position, remaining.length - 1)]);
}

export async function reorderBinderPages(
  db: D1Database,
  ownerId: string,
  versionId: string,
  pageIds: string[],
  requestedRevision?: number,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const pages = await listPageRows(db, versionId);
  if (
    pages.length !== pageIds.length ||
    new Set(pageIds).size !== pageIds.length ||
    pages.some((page) => !pageIds.includes(page.id))
  )
    domainError('binder_page_order_invalid');
  const pageSize = version.rows * version.columns;
  const counts = await db
    .prepare(
      `SELECT page.id, COUNT(slot.binder_page_id) AS slots
       FROM binder_pages page LEFT JOIN binder_slots slot ON slot.binder_page_id = page.id
       WHERE page.binder_version_id = ?1 GROUP BY page.id`,
    )
    .bind(versionId)
    .all<{ id: string; slots: number }>();
  const partial = counts.results.filter((item) => item.slots < pageSize);
  if (partial.length > 1 || (partial[0] && pageIds.at(-1) !== partial[0].id))
    domainError('binder_page_order_invalid');
  const offset = pages.length + 1;
  const now = nowSeconds();
  await runVersionBatch(db, ownerId, versionId, version.revision, false, [
    db
      .prepare('UPDATE binder_pages SET position = position + ?1 WHERE binder_version_id = ?2')
      .bind(offset, versionId),
    ...pageIds.map((pageId, position) =>
      db.prepare('UPDATE binder_pages SET position = ?1 WHERE id = ?2').bind(position, pageId),
    ),
    ...revisionStatements(db, version, now),
  ]);
  return mutationResult(db, ownerId, versionId, [0]);
}

// Doubles as the ownership gate for every "reference these cards in my
// binder" path (arrange, setBinderSlots, addCardsToBinderVersion) - without
// the owner filter, an exact-card target could be set to another owner's
// custom card, which would then leak through every subsequent binder read.
async function orderingRows(
  db: D1Database,
  ownerId: string,
  cardIds: string[],
): Promise<Map<string, OrderingRow>> {
  const rows = new Map<string, OrderingRow>();
  for (let offset = 0; offset < cardIds.length; offset += CARD_QUERY_CHUNK) {
    const chunk = cardIds.slice(offset, offset + CARD_QUERY_CHUNK);
    const placeholders = chunk.map((_id, index) => `?${index + 2}`).join(',');
    const result = await db
      .prepare(
        `SELECT c.id,c.set_name,c.number,c.name,c.language,set_meta.release_date,c.pokedex_number
         FROM catalogue_cards c LEFT JOIN catalogue_sets set_meta
           ON set_meta.set_id=c.set_id AND set_meta.language=c.language
         WHERE c.id IN (${placeholders}) AND (c.owner_id IS NULL OR c.owner_id = ?1)`,
      )
      .bind(ownerId, ...chunk)
      .all<OrderingRow>();
    for (const row of result.results) rows.set(row.id, row);
  }
  return rows;
}

export function compareBinderCards(
  left: OrderingRow,
  right: OrderingRow,
  mode: ArrangementMode,
): number {
  const fallback = (): number =>
    natural.compare(left.set_name, right.set_name) ||
    natural.compare(left.number, right.number) ||
    natural.compare(left.name, right.name) ||
    natural.compare(left.id, right.id);
  if (mode === 'release-date')
    return (
      Number(left.release_date === null) - Number(right.release_date === null) ||
      natural.compare(left.release_date ?? '', right.release_date ?? '') ||
      fallback()
    );
  if (mode === 'pokedex-number')
    return (
      Number(left.pokedex_number === null) - Number(right.pokedex_number === null) ||
      (left.pokedex_number ?? 0) - (right.pokedex_number ?? 0) ||
      natural.compare(left.name, right.name) ||
      natural.compare(left.id, right.id)
    );
  if (mode === 'language') return natural.compare(left.language, right.language) || fallback();
  return fallback();
}

export async function arrangeBinderVersion(
  db: D1Database,
  ownerId: string,
  versionId: string,
  mode: ArrangementMode,
  requestedRevision?: number,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  if (version.page_count > MAX_BINDER_PAGES) domainError('binder_page_limit_reached');
  const slots = await materializedSlots(db, versionId);
  const available = slots.filter((slot) => slot.page_kind !== 'reserved');
  const entries = available
    .map((slot, originalIndex): ReflowEntry | null => {
      const entry = slotEntry(slot);
      return entry
        ? {
            entry,
            assignedCardId: slot.assigned_card_id ?? null,
            orderedCardId: slot.ordered_card_id ?? null,
            orderedAddCopy: slot.ordered_add_copy ?? 1,
            orderedAt: slot.ordered_at ?? null,
            rotation: slot.rotation ?? 0,
            originalIndex,
          }
        : null;
    })
    .filter((entry) => entry !== null);
  const targets = entries.filter(
    (item) => item.entry.kind === 'exact-card' || item.entry.kind === 'pokemon',
  );
  if (targets.length === 0) return mutationResult(db, ownerId, versionId, [0]);
  const uniqueIds = [
    ...new Set(
      targets.flatMap((item) => (item.entry.kind === 'exact-card' ? [item.entry.cardId] : [])),
    ),
  ];
  const cards = await orderingRows(db, ownerId, uniqueIds);
  if (cards.size !== uniqueIds.length) domainError('binder_arrangement_card_missing');
  const ordering = (item: ReflowEntry): OrderingRow => {
    if (item.entry.kind === 'exact-card') {
      const card = cards.get(item.entry.cardId);
      if (!card) domainError('binder_arrangement_card_missing');
      return card;
    }
    if (item.entry.kind !== 'pokemon') domainError('binder_arrangement_card_missing');
    const pokemon = NATIONAL_POKEDEX[item.entry.pokemonNumber - 1];
    if (!pokemon) domainError('binder_arrangement_card_missing');
    return {
      id: `pokemon-${String(pokemon.number).padStart(4, '0')}`,
      set_name: '',
      number: String(pokemon.number),
      name: pokemon.name,
      language: '',
      release_date: null,
      pokedex_number: pokemon.number,
    };
  };
  const statements: D1PreparedStatement[] = [];
  const visited = new Set<string>();
  for (const slot of available) {
    if (visited.has(slot.binder_page_id)) continue;
    const section = binderSection(slots, slot.page_position);
    section.forEach((item) => visited.add(item.binder_page_id));
    const physical = physicalEntries(section);
    const gapIndices = [...manualGapIndices(section, physical)];
    const entries = physical.filter((item): item is ReflowEntry => item !== null);
    const stays = (item: ReflowEntry): boolean => holdsItsPocket(item.entry);
    const arranged = entries
      .filter((item) => !stays(item))
      .sort((left, right) => compareBinderCards(ordering(left), ordering(right), mode));
    const reservations = entries.filter(stays);
    const plan = planSectionLayout(
      db,
      version,
      slots,
      section,
      [...reservations, ...arranged],
      0,
      0,
      { anchorReservations: true, gapIndices },
    );
    plan.slots.forEach((item) => visited.add(item.binder_page_id));
    statements.push(...plan.statements);
  }
  await runVersionBatch(db, ownerId, versionId, version.revision, false, [
    ...statements,
    ...revisionStatements(db, version, nowSeconds()),
  ]);
  return mutationResult(db, ownerId, versionId, [0]);
}

function validateLocation(version: VersionRow, location: BinderSlotLocation): void {
  if (!Number.isInteger(location.page) || location.page < 0 || location.page >= version.page_count)
    domainError('binder_page_not_found');
  if (
    location.row < 0 ||
    location.column < 0 ||
    location.row >= version.rows ||
    location.column >= version.columns
  )
    domainError('binder_slot_out_of_bounds');
  const index =
    location.page * version.rows * version.columns +
    location.row * version.columns +
    location.column;
  if (index >= version.capacity) domainError('binder_slot_out_of_bounds');
}

async function pageAt(db: D1Database, versionId: string, position: number): Promise<PageRow> {
  const page = await db
    .prepare('SELECT id, position FROM binder_pages WHERE binder_version_id = ?1 AND position = ?2')
    .bind(versionId, position)
    .first<PageRow>();
  if (!page) domainError('binder_page_not_found');
  return page;
}

// Also the gate that stops a caller from referencing another owner's custom
// card in their own binder in the first place - without this, that
// reference would then leak the other owner's private card through every
// binder read that follows it (dashboard, candidates, search, paste, ...).
async function requireCard(db: D1Database, ownerId: string, cardId: string | null): Promise<void> {
  if (cardId === null) return;
  const card = await db
    .prepare('SELECT id FROM catalogue_cards WHERE id = ?1 AND (owner_id IS NULL OR owner_id = ?2)')
    .bind(cardId, ownerId)
    .first();
  if (!card) domainError('card_not_found');
}

function assignmentQuantityAssertion(
  db: D1Database,
  ownerId: string,
  version: VersionRow,
  pageId: string,
  at: BinderSlotLocation,
  cardId: string | null,
  options: { additionalCopies?: number; assert?: boolean } = {},
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT CASE WHEN ?1 IS NULL OR (
        (SELECT COUNT(*) FROM binder_slots assigned
         JOIN binder_pages assigned_page ON assigned_page.id = assigned.binder_page_id
         JOIN binder_versions assigned_version ON assigned_version.id = assigned_page.binder_version_id
         JOIN binders assigned_binder ON assigned_binder.id = assigned_version.binder_id
         WHERE assigned_binder.owner_id = ?2
           AND (assigned_version.id = ?6 OR (assigned_version.status = 'active'
             AND NOT (?7 = 'draft' AND assigned_version.binder_id = ?8)))
           AND assigned.assigned_card_id = ?1
           AND NOT (assigned.binder_page_id = ?3 AND assigned.row_index = ?4 AND assigned.column_index = ?5))
        < COALESCE((SELECT quantity FROM collection_cards WHERE owner_id = ?2 AND card_id = ?1), 0) + ?9
      ) THEN 1 ELSE ${options.assert === false ? '0' : "json_extract('binder_assignment_quantity_exceeded', '$')"} END AS valid`,
    )
    .bind(
      cardId,
      ownerId,
      pageId,
      at.row,
      at.column,
      version.id,
      version.status,
      version.binder_id,
      options.additionalCopies ?? 0,
    );
}

export async function setBinderSlot(
  db: D1Database,
  ownerId: string,
  versionId: string,
  pagePosition: number,
  row: number,
  column: number,
  cardId: string | null,
  requestedRevision?: number,
  copyChoice?: BinderCopyChoice,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  validateLocation(version, { page: pagePosition, row, column });
  const page = await pageAt(db, versionId, pagePosition);
  await requireCard(db, ownerId, cardId);
  const now = nowSeconds();
  const collectionStatements: D1PreparedStatement[] = [];
  const addMutationId = crypto.randomUUID();
  if (cardId && copyChoice?.action === 'add') {
    const current = await getCollectionState(db, ownerId, cardId);
    if ((current?.revision ?? 0) !== copyChoice.expectedCollectionRevision)
      throw new CollectionDomainError('collection_revision_conflict');
    if ((current?.quantity ?? 0) >= 9999)
      throw new CollectionDomainError('collection_quantity_out_of_bounds');
    collectionStatements.push(
      db
        .prepare(
          `SELECT CASE WHEN COALESCE((SELECT revision FROM collection_cards
        WHERE owner_id = ?1 AND card_id = ?2), 0) = ?3 THEN 1
        ELSE json_extract('collection_revision_conflict', '$') END AS valid`,
        )
        .bind(ownerId, cardId, copyChoice.expectedCollectionRevision),
      db
        .prepare(
          `INSERT INTO collection_cards (owner_id, card_id, quantity, revision, updated_at, last_mutation_id)
        VALUES (?1, ?2, 1, 1, ?3, ?4)
        ON CONFLICT(owner_id, card_id) DO UPDATE SET quantity = quantity + 1,
          revision = revision + 1, updated_at = excluded.updated_at,
          last_mutation_id = excluded.last_mutation_id`,
        )
        .bind(ownerId, cardId, now, addMutationId),
      appliedEventInsert(db, ownerId, cardId, addMutationId, 1, 'add', now),
    );
  }
  const placeCopy = copyChoice?.action === 'existing' || copyChoice?.action === 'add';
  const quantityAssertion = assignmentQuantityAssertion(
    db,
    ownerId,
    version,
    page.id,
    { page: pagePosition, row, column },
    cardId,
  );
  try {
    await runVersionBatch(db, ownerId, versionId, version.revision, false, [
      ...collectionStatements,
      ...(placeCopy ? [quantityAssertion] : []),
      db
        .prepare(
          `UPDATE binder_slots SET card_id = ?1,
          rotation = CASE WHEN ?1 IS NOT NULL AND COALESCE(assigned_card_id,ordered_card_id,card_id) IS ?1 THEN rotation ELSE 0 END,
          is_manual_gap = CASE WHEN ?1 IS NULL THEN 1 ELSE 0 END,
          entry_kind = CASE WHEN ?1 IS NULL THEN 'empty' ELSE 'exact-card' END,
          label = NULL, pokemon_number = NULL, set_id = NULL, set_language = NULL, group_kind = NULL, group_key = NULL, energy_group = NULL,
          assigned_card_id = CASE WHEN ?5 = 1 THEN ?1 WHEN ?6 = 1 THEN NULL
            WHEN assigned_card_id = ?1 THEN assigned_card_id ELSE NULL END, ordered_card_id=CASE WHEN ?5=1 THEN NULL WHEN ordered_card_id=?1 THEN ordered_card_id ELSE NULL END,ordered_at=CASE WHEN ?5=1 THEN NULL WHEN ordered_card_id=?1 THEN ordered_at ELSE NULL END, starts_new_page = CASE WHEN ?1 IS NULL THEN 0 ELSE starts_new_page END
         WHERE binder_page_id = ?2 AND row_index = ?3 AND column_index = ?4`,
        )
        .bind(
          cardId,
          page.id,
          row,
          column,
          placeCopy ? 1 : 0,
          copyChoice?.action === 'none' ? 1 : 0,
        ),
      ...revisionStatements(db, version, now),
    ]);
  } catch (error) {
    if (error instanceof BinderDomainError) throw error;
    if (cardId && copyChoice?.action === 'add') {
      const current = await getCollectionState(db, ownerId, cardId);
      if ((current?.revision ?? 0) !== copyChoice.expectedCollectionRevision)
        throw new CollectionDomainError('collection_revision_conflict');
    }
    if (placeCopy) {
      // The batch rolled back, so include the requested copy when checking its budget.
      const budget = await assignmentQuantityAssertion(
        db,
        ownerId,
        version,
        page.id,
        { page: pagePosition, row, column },
        cardId,
        { additionalCopies: copyChoice?.action === 'add' ? 1 : 0, assert: false },
      ).first<{ valid: number }>();
      if (budget?.valid === 0) throw new BinderDomainError('binder_assignment_quantity_exceeded');
    }
    throw error;
  }
  return mutationResult(db, ownerId, versionId, [pagePosition]);
}

export async function setBinderSlots(
  db: D1Database,
  ownerId: string,
  versionId: string,
  assignments: Array<BinderSlotLocation & { cardId: string }>,
  requestedRevision?: number,
): Promise<BinderMutationResult> {
  if (assignments.length === 0 || assignments.length > MAX_BINDER_CARDS)
    domainError('binder_slot_out_of_bounds');
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const pages = await listPageRows(db, versionId);
  const pageByPosition = new Map(pages.map((page) => [page.position, page.id]));
  const keys = new Set<string>();
  for (const assignment of assignments) {
    validateLocation(version, assignment);
    if (!pageByPosition.has(assignment.page)) domainError('binder_page_not_found');
    const key = `${assignment.page}\u0000${assignment.row}\u0000${assignment.column}`;
    if (keys.has(key)) domainError('binder_slot_out_of_bounds');
    keys.add(key);
  }
  const cards = await orderingRows(db, ownerId, [
    ...new Set(assignments.map((item) => item.cardId)),
  ]);
  if (cards.size !== new Set(assignments.map((item) => item.cardId)).size)
    domainError('binder_arrangement_card_missing');
  const encoded = JSON.stringify(
    assignments.map((assignment) => ({
      pageId: pageByPosition.get(assignment.page),
      row: assignment.row,
      column: assignment.column,
      cardId: assignment.cardId,
    })),
  );
  await runVersionBatch(db, ownerId, versionId, version.revision, false, [
    db
      .prepare(
        `WITH assignments AS (
          SELECT json_extract(value, '$.pageId') AS page_id,
            CAST(json_extract(value, '$.row') AS INTEGER) AS row_index,
            CAST(json_extract(value, '$.column') AS INTEGER) AS column_index,
            json_extract(value, '$.cardId') AS card_id
          FROM json_each(?1)
         )
         UPDATE binder_slots
         SET card_id = (
           SELECT card_id FROM assignments
           WHERE page_id = binder_slots.binder_page_id
             AND row_index = binder_slots.row_index
             AND column_index = binder_slots.column_index
         ), entry_kind = 'exact-card', label = NULL, pokemon_number = NULL, set_id = NULL, set_language = NULL, group_kind = NULL, group_key = NULL, energy_group = NULL,
           assigned_card_id = NULL, ordered_card_id=NULL,ordered_at=NULL, rotation=0, starts_new_page = 0, is_manual_gap = 0
         WHERE EXISTS (
           SELECT 1 FROM assignments
           WHERE page_id = binder_slots.binder_page_id
             AND row_index = binder_slots.row_index
             AND column_index = binder_slots.column_index
         )`,
      )
      .bind(encoded),
    ...revisionStatements(db, version, nowSeconds()),
  ]);
  return mutationResult(db, ownerId, versionId, [assignments[0]?.page ?? 0]);
}

export async function swapBinderSlots(
  db: D1Database,
  ownerId: string,
  versionId: string,
  source: BinderSlotLocation,
  target: BinderSlotLocation,
  requestedRevision?: number,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  validateLocation(version, source);
  validateLocation(version, target);
  if (source.page === target.page && source.row === target.row && source.column === target.column)
    return mutationResult(db, ownerId, versionId, [source.page]);
  const slots = await materializedSlots(db, versionId);
  const sourceSlot = slots.find(
    (slot) =>
      slot.page_position === source.page &&
      slot.row_index === source.row &&
      slot.column_index === source.column,
  );
  const targetSlot = slots.find(
    (slot) =>
      slot.page_position === target.page &&
      slot.row_index === target.row &&
      slot.column_index === target.column,
  );
  if (!sourceSlot || !targetSlot) domainError('binder_slot_not_found');
  if (sourceSlot.page_kind === 'reserved' || targetSlot.page_kind === 'reserved') {
    const sourcePayload = (slot: MaterializedSlot): ReflowEntry | null => {
      const entry = slotEntry(slot);
      return entry
        ? {
            entry,
            assignedCardId: slot.assigned_card_id ?? null,
            orderedCardId: slot.ordered_card_id ?? null,
            orderedAddCopy: slot.ordered_add_copy ?? 1,
            orderedAt: slot.ordered_at ?? null,
            rotation: slot.rotation ?? 0,
            originalIndex: 0,
          }
        : null;
    };
    const newSource = sourcePayload(targetSlot);
    const newTarget = sourcePayload(sourceSlot);
    const manualOutput = new Set<number>();
    if (!newSource) manualOutput.add(0);
    if (!newTarget) manualOutput.add(1);
    await runVersionBatch(db, ownerId, versionId, version.revision, false, [
      ...rewriteSlotsStatements(
        db,
        [sourceSlot, targetSlot],
        [newSource, newTarget],
        manualOutput,
        new Set<number>(),
        true,
      ),
      ...revisionStatements(db, version, nowSeconds()),
    ]);
    return mutationResult(db, ownerId, versionId, [source.page, target.page]);
  }
  const available = slots.filter((slot) => slot.page_kind !== 'reserved');
  const payload = (slot: MaterializedSlot, originalIndex: number): ReflowEntry | null => {
    const entry = slotEntry(slot);
    return entry
      ? {
          entry,
          assignedCardId: slot.assigned_card_id ?? null,
          orderedCardId: slot.ordered_card_id ?? null,
          orderedAddCopy: slot.ordered_add_copy ?? 1,
          orderedAt: slot.ordered_at ?? null,
          rotation: slot.rotation ?? 0,
          originalIndex,
        }
      : null;
  };
  const physical = available.map(payload);
  const sourceIndex = available.indexOf(sourceSlot);
  const targetIndex = available.indexOf(targetSlot);
  [physical[sourceIndex], physical[targetIndex]] = [
    physical[targetIndex] ?? null,
    physical[sourceIndex] ?? null,
  ];
  const manual = manualGapIndices(available, physical);
  for (const index of [sourceIndex, targetIndex]) {
    if (physical[index] === null) manual.add(index);
    else manual.delete(index);
  }
  const pageSize = version.rows * version.columns;
  const breakNeedsReflow = physical.some(
    (item, index) =>
      item !== null &&
      'startsNewPage' in item.entry &&
      item.entry.startsNewPage &&
      index % pageSize !== 0,
  );
  const manualOutput = breakNeedsReflow ? new Set<number>() : manual;
  const flowed = breakNeedsReflow
    ? reflowBinderEntries(available.length, pageSize, logicalSuffix(physical, 0, manual), {
        manualGapOutput: manualOutput,
      })
    : physical;
  const automatic = generatedPaddingIndices(flowed, 0, manualOutput);
  if (!breakNeedsReflow)
    available.forEach((slot, index) => {
      if (slot.is_manual_gap === 0 && flowed[index] === null && !manualOutput.has(index))
        automatic.add(index);
    });
  await runVersionBatch(db, ownerId, versionId, version.revision, false, [
    ...rewriteSlotsStatements(db, slots, flowed, manualOutput, automatic),
    ...revisionStatements(db, version, nowSeconds()),
  ]);
  return mutationResult(db, ownerId, versionId, [source.page, target.page]);
}

export async function addCardsToBinderVersion(
  db: D1Database,
  ownerId: string,
  versionId: string,
  cardIds: string[],
  requestedRevision?: number,
): Promise<{ binder: BinderMutationResult; added: number }> {
  if (cardIds.length === 0 || cardIds.length > MAX_BINDER_CARDS)
    domainError('binder_slot_out_of_bounds');
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const uniqueIds = [...new Set(cardIds)];
  const cards = await orderingRows(db, ownerId, uniqueIds);
  if (cards.size !== uniqueIds.length) domainError('binder_arrangement_card_missing');

  const available = (await materializedSlots(db, versionId)).filter(
    (slot) => slot.page_kind !== 'reserved',
  );
  const manual = manualGapIndices(available);
  const existing = {
    results: available
      .filter((slot, index) => slot.entry_kind === 'empty' && !manual.has(index))
      .slice(0, cardIds.length)
      .map((slot) => ({ ...slot, position: slot.page_position })),
  };
  const perPage = version.rows * version.columns;
  const missingSlots = Math.max(0, cardIds.length - existing.results.length);
  if (missingSlots > 0)
    throw new BinderDomainError('binder_capacity_exceeded', {
      currentCapacity: version.capacity,
      requiredCapacity: version.capacity + missingSlots,
      additionalPockets: missingSlots,
      pageIncrement: perPage,
    });
  const locations = existing.results.map((slot) => ({
    pageId: slot.binder_page_id,
    row: slot.row_index,
    column: slot.column_index,
    position: slot.position,
  }));
  const assignments = cardIds.map((cardId, index) => ({ ...locations[index], cardId }));
  if (assignments.some((assignment) => !assignment.pageId))
    domainError('binder_slot_out_of_bounds');

  const statements: D1PreparedStatement[] = [];
  statements.push(
    db
      .prepare(
        `WITH assignments AS (
          SELECT json_extract(value, '$.pageId') AS page_id,
            CAST(json_extract(value, '$.row') AS INTEGER) AS row_index,
            CAST(json_extract(value, '$.column') AS INTEGER) AS column_index,
            json_extract(value, '$.cardId') AS card_id
          FROM json_each(?1)
         )
         UPDATE binder_slots
         SET card_id = (
           SELECT card_id FROM assignments
           WHERE page_id = binder_slots.binder_page_id
             AND row_index = binder_slots.row_index
             AND column_index = binder_slots.column_index
         ), entry_kind = 'exact-card', label = NULL, pokemon_number = NULL, set_id = NULL, set_language = NULL, group_kind = NULL, group_key = NULL, energy_group = NULL,
           assigned_card_id = NULL, ordered_card_id=NULL,ordered_at=NULL, rotation=0, starts_new_page = 0, is_manual_gap = 0
         WHERE EXISTS (
           SELECT 1 FROM assignments
           WHERE page_id = binder_slots.binder_page_id
             AND row_index = binder_slots.row_index
             AND column_index = binder_slots.column_index
         )`,
      )
      .bind(JSON.stringify(assignments)),
    ...revisionStatements(db, version, nowSeconds()),
  );
  await runVersionBatch(db, ownerId, versionId, version.revision, false, statements);
  const firstPage = assignments[0]?.position ?? 0;
  return {
    binder: await mutationResult(db, ownerId, versionId, [firstPage]),
    added: cardIds.length,
  };
}

export async function cloneBinderVersion(
  db: D1Database,
  ownerId: string,
  sourceVersionId: string,
  requestedRevision?: number,
): Promise<BinderMutationResult> {
  const source = await readVersion(db, ownerId, sourceVersionId);
  expectedRevision(source, requestedRevision);
  const pages = await listPageRows(db, sourceVersionId);
  const newVersionId = newId('binder_version');
  // Kind and label travel with the page, so a draft keeps its reserved pages and page
  // bookmarks.
  const mapping = pages.map((page) => ({
    sourceId: page.id,
    newId: newId('page'),
    position: page.position,
    kind: page.kind ?? 'slots',
    label: page.label ?? null,
  }));
  const mappingJson = JSON.stringify(mapping);
  const now = nowSeconds();
  await runVersionBatch(db, ownerId, sourceVersionId, source.revision, false, [
    db
      .prepare(
        `INSERT INTO binder_versions
          (id, binder_id, version_number, status, layout_kind, rows, columns, revision, capacity, created_at)
         SELECT ?1, source.binder_id,
          COALESCE((SELECT MAX(version_number) FROM binder_versions WHERE binder_id = source.binder_id), 0) + 1,
          'draft', source.layout_kind, source.rows, source.columns, 1, source.capacity, ?2
         FROM binder_versions source WHERE source.id = ?3`,
      )
      .bind(newVersionId, now, sourceVersionId),
    db
      .prepare(
        `WITH mapping AS (
          SELECT json_extract(value, '$.newId') AS new_id,
            CAST(json_extract(value, '$.position') AS INTEGER) AS position,
            json_extract(value, '$.kind') AS kind,
            json_extract(value, '$.label') AS label
          FROM json_each(?1)
         )
         INSERT INTO binder_pages (id, binder_version_id, position, kind, label)
         SELECT new_id, ?2, position, kind, label FROM mapping`,
      )
      .bind(mappingJson, newVersionId),
    db
      .prepare(
        `WITH mapping AS (
          SELECT json_extract(value, '$.sourceId') AS source_id,
            json_extract(value, '$.newId') AS new_id
          FROM json_each(?1)
         )
         INSERT INTO binder_slots (binder_page_id, row_index, column_index, card_id,
           entry_kind, label, pokemon_number, assigned_card_id, ordered_card_id, ordered_add_copy, ordered_at, rotation, starts_new_page, is_manual_gap,
           set_id, set_language, group_kind, group_key, energy_group)
         SELECT mapping.new_id, slots.row_index, slots.column_index, slots.card_id,
           slots.entry_kind, slots.label, slots.pokemon_number, slots.assigned_card_id, slots.ordered_card_id, slots.ordered_add_copy, slots.ordered_at, slots.rotation,
           slots.starts_new_page, slots.is_manual_gap, slots.set_id, slots.set_language,
           slots.group_kind, slots.group_key, slots.energy_group
         FROM mapping JOIN binder_slots slots ON slots.binder_page_id = mapping.source_id`,
      )
      .bind(mappingJson),
    db
      .prepare(
        `WITH mapping AS (
          SELECT json_extract(value, '$.sourceId') AS source_id,
            json_extract(value, '$.newId') AS new_id
          FROM json_each(?1)
         )
         INSERT INTO binder_bookmarks (id, binder_page_id, row_index, column_index, name, created_at)
         SELECT 'bookmark_' || lower(hex(randomblob(16))), mapping.new_id,
           bookmark.row_index, bookmark.column_index, bookmark.name, ?2
         FROM mapping JOIN binder_bookmarks bookmark ON bookmark.binder_page_id = mapping.source_id`,
      )
      .bind(mappingJson, now),
    db.prepare('UPDATE binders SET updated_at = ?1 WHERE id = ?2').bind(now, source.binder_id),
  ]);
  return mutationResult(db, ownerId, newVersionId, [0]);
}

export async function activateBinderVersion(
  db: D1Database,
  ownerId: string,
  versionId: string,
  requestedRevision?: number,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  expectedRevision(version, requestedRevision);
  if (version.status === 'active') return mutationResult(db, ownerId, versionId, [0]);
  const now = nowSeconds();
  try {
    await runVersionBatch(db, ownerId, versionId, version.revision, false, [
      db
        .prepare(
          `SELECT CASE WHEN NOT EXISTS (
          SELECT proposed.assigned_card_id
          FROM binder_slots proposed
          JOIN binder_pages proposed_page ON proposed_page.id = proposed.binder_page_id
          WHERE proposed_page.binder_version_id = ?1 AND proposed.assigned_card_id IS NOT NULL
          GROUP BY proposed.assigned_card_id
          HAVING COUNT(*) + (
            SELECT COUNT(*) FROM binder_slots other
            JOIN binder_pages other_page ON other_page.id = other.binder_page_id
            JOIN binder_versions other_version ON other_version.id = other_page.binder_version_id
            JOIN binders other_binder ON other_binder.id = other_version.binder_id
            WHERE other_binder.owner_id = ?2 AND other_version.status = 'active'
              AND other_version.binder_id <> ?3
              AND other.assigned_card_id = proposed.assigned_card_id
          ) > COALESCE((SELECT quantity FROM collection_cards
            WHERE owner_id = ?2 AND card_id = proposed.assigned_card_id), 0)
         ) THEN 1 ELSE json_extract('binder_assignment_quantity_exceeded', '$') END AS valid`,
        )
        .bind(versionId, ownerId, version.binder_id),
      db
        .prepare(
          `UPDATE binder_versions SET status = 'archived', revision = revision + 1
         WHERE binder_id = ?1 AND status = 'active' AND id <> ?2`,
        )
        .bind(version.binder_id, versionId),
      db
        .prepare(
          `UPDATE binder_versions
         SET status = 'active', activated_at = ?1, revision = revision + 1
         WHERE id = ?2 AND revision = ?3`,
        )
        .bind(now, versionId, version.revision),
      db
        .prepare('UPDATE binders SET active_version_id = ?1, updated_at = ?2 WHERE id = ?3')
        .bind(versionId, now, version.binder_id),
    ]);
  } catch (error) {
    // D1 batch failures expose only the SQLite error. Re-run the same owner-scoped
    // allocation check read-only so callers receive the stable domain error; this
    // diagnostic must never replace or weaken the atomic assertion above.
    const conflict = await db
      .prepare(
        `SELECT proposed.assigned_card_id
         FROM binder_slots proposed
         JOIN binder_pages proposed_page ON proposed_page.id = proposed.binder_page_id
         WHERE proposed_page.binder_version_id = ?1 AND proposed.assigned_card_id IS NOT NULL
         GROUP BY proposed.assigned_card_id
         HAVING COUNT(*) + (
           SELECT COUNT(*) FROM binder_slots other
           JOIN binder_pages other_page ON other_page.id = other.binder_page_id
           JOIN binder_versions other_version ON other_version.id = other_page.binder_version_id
           JOIN binders other_binder ON other_binder.id = other_version.binder_id
           WHERE other_binder.owner_id = ?2 AND other_version.status = 'active'
             AND other_version.binder_id <> ?3
             AND other.assigned_card_id = proposed.assigned_card_id
         ) > COALESCE((SELECT quantity FROM collection_cards
           WHERE owner_id = ?2 AND card_id = proposed.assigned_card_id), 0)
         LIMIT 1`,
      )
      .bind(versionId, ownerId, version.binder_id)
      .first();
    if (conflict) throw new BinderDomainError('binder_assignment_quantity_exceeded');
    throw error;
  }
  return mutationResult(db, ownerId, versionId, [0]);
}

// The other half of clone -> edit -> activate/discard: a draft nobody wants
// is just deleted, never archived (only activation retires a version to
// 'archived', so a draft's rows would otherwise never leave the table). The
// cascade (binder_versions -> binder_pages -> binder_slots ->
// binder_bookmarks, all ON DELETE CASCADE) is the same one deleteBinder
// already relies on.
export async function discardBinderDraftVersion(
  db: D1Database,
  ownerId: string,
  versionId: string,
  requestedRevision: number,
): Promise<void> {
  const version = await readVersion(db, ownerId, versionId);
  if (version.status !== 'draft') domainError('binder_version_not_draft');
  expectedRevision(version, requestedRevision);
  const now = nowSeconds();
  await runVersionBatch(db, ownerId, versionId, version.revision, true, [
    // Belt-and-suspenders on top of versionAssertion's revision check (which
    // already invalidates on any status-changing mutation, since those bump
    // revision too): the delete itself never fires for a version this owner
    // doesn't hold or that isn't a draft, even if that revision guard is
    // ever loosened.
    db
      .prepare(
        `DELETE FROM binder_versions WHERE id = ?1 AND status = 'draft'
         AND binder_id IN (SELECT id FROM binders WHERE owner_id = ?2)`,
      )
      .bind(versionId, ownerId),
    db.prepare('UPDATE binders SET updated_at = ?1 WHERE id = ?2').bind(now, version.binder_id),
  ]);
}

interface MaterializedSlot extends SlotRow {
  page_position: number;
  page_kind: 'slots' | 'reserved';
}

function slotEntry(slot: MaterializedSlot): BinderEntry | null {
  const kind = slot.entry_kind ?? (slot.card_id === null ? 'empty' : 'exact-card');
  if (kind === 'empty') return null;
  if (kind === 'reserved') return { kind, label: slot.label ?? null };
  if (kind === 'set') {
    const language = languageSchema.safeParse(slot.set_language);
    if (!slot.set_id || !language.success) domainError('binder_slot_not_found');
    return {
      kind,
      setId: slot.set_id,
      setLanguage: language.data,
      startsNewPage: slot.starts_new_page === 1,
    };
  }
  if (kind === 'energy') {
    const group = energyGroupSchema.safeParse(slot.energy_group);
    if (!group.success) domainError('binder_slot_not_found');
    return { kind, key: group.data, startsNewPage: slot.starts_new_page === 1 };
  }
  if (kind === 'illustrator' || kind === 'trainer') {
    if (!slot.group_key) domainError('binder_slot_not_found');
    return { kind, key: slot.group_key, startsNewPage: slot.starts_new_page === 1 };
  }
  if (kind === 'exact-card') {
    if (!slot.card_id) domainError('binder_slot_not_found');
    return {
      kind,
      cardId: cardIdSchema.parse(slot.card_id),
      startsNewPage: slot.starts_new_page === 1,
    };
  }
  if (!slot.pokemon_number) domainError('binder_slot_not_found');
  return { kind, pokemonNumber: slot.pokemon_number, startsNewPage: slot.starts_new_page === 1 };
}

async function materializedSlots(
  db: D1Database,
  versionId: string,
  at?: BinderSlotLocation,
): Promise<MaterializedSlot[]> {
  const result = await db
    .prepare(
      `SELECT slot.binder_page_id, slot.row_index, slot.column_index, slot.card_id,
        ${slotKindSql('slot')} AS entry_kind, slot.label, slot.pokemon_number, slot.assigned_card_id, slot.ordered_card_id, slot.ordered_add_copy, slot.ordered_at, slot.rotation,
        slot.starts_new_page, slot.is_manual_gap, slot.set_id, slot.set_language,
        slot.group_kind, slot.group_key, slot.energy_group,
        page.position AS page_position, page.kind AS page_kind
       FROM binder_slots slot JOIN binder_pages page ON page.id = slot.binder_page_id
       WHERE page.binder_version_id = ?1
         ${at ? 'AND page.position = ?2 AND slot.row_index = ?3 AND slot.column_index = ?4' : ''}
       ORDER BY page.position, slot.row_index, slot.column_index`,
    )
    .bind(versionId, ...(at ? [at.page, at.row, at.column] : []))
    .all<MaterializedSlot>();
  return result.results;
}

/** Locate the final target without allocating another potentially large array. */
function lastOccupiedIndex(physical: readonly (ReflowEntry | null)[]): number {
  for (let index = physical.length - 1; index >= 0; index -= 1)
    if (physical[index] !== null) return index;
  return -1;
}

/** Only unmarked empty sleeves before a page break can be regenerated. */
function generatedPaddingIndices(
  physical: readonly (ReflowEntry | null)[],
  start = 0,
  manual: ReadonlySet<number> = new Set(),
): Set<number> {
  const padding = new Set<number>();
  physical.forEach((item, index) => {
    if (!item || !('startsNewPage' in item.entry) || !item.entry.startsNewPage) return;
    for (let previous = index - 1; previous >= start && physical[previous] === null; previous -= 1)
      if (!manual.has(previous)) padding.add(previous);
  });
  return padding;
}

function manualGapIndices(
  slots: readonly MaterializedSlot[],
  physical = physicalEntries(slots),
): Set<number> {
  if (slots[0]?.page_kind === 'reserved') {
    const last = lastOccupiedIndex(physical);
    return new Set(
      slots.flatMap((slot, index) =>
        physical[index] === null && (index < last || slot.is_manual_gap === 1) ? [index] : [],
      ),
    );
  }
  const inferredPadding = generatedPaddingIndices(physical);
  const last = lastOccupiedIndex(physical);
  return new Set(
    slots.flatMap((slot, index) =>
      physical[index] === null &&
      (slot.is_manual_gap === 1 ||
        (slot.is_manual_gap == null && index < last && !inferredPadding.has(index)))
        ? [index]
        : [],
    ),
  );
}

function physicalEntries(slots: readonly MaterializedSlot[]): Array<ReflowEntry | null> {
  return slots.map((slot, originalIndex) => {
    const entry = slotEntry(slot);
    return entry
      ? {
          entry,
          assignedCardId: slot.assigned_card_id ?? null,
          orderedCardId: slot.ordered_card_id ?? null,
          orderedAddCopy: slot.ordered_add_copy ?? 1,
          orderedAt: slot.ordered_at ?? null,
          rotation: slot.rotation ?? 0,
          originalIndex,
        }
      : null;
  });
}

function binderSection(slots: MaterializedSlot[], page: number): MaterializedSlot[] {
  const isReserved = slots.find((slot) => slot.page_position === page)?.page_kind === 'reserved';
  if (isReserved) return slots.filter((slot) => slot.page_position === page);
  const previous =
    slots.filter((slot) => slot.page_kind === 'reserved' && slot.page_position < page).at(-1)
      ?.page_position ?? -1;
  const next =
    slots.find((slot) => slot.page_kind === 'reserved' && slot.page_position > page)
      ?.page_position ?? Infinity;
  return slots.filter(
    (slot) =>
      slot.page_kind !== 'reserved' && slot.page_position > previous && slot.page_position < next,
  );
}

function logicalSuffix(
  physical: Array<ReflowEntry | null>,
  from: number,
  manual: ReadonlySet<number>,
): Array<ReflowEntry | null> {
  let last = lastOccupiedIndex(physical);
  for (const index of manual) last = Math.max(last, index);
  return physical
    .slice(from, last + 1)
    .filter((item, index) => item !== null || manual.has(from + index));
}

function sectionStorage(
  allSlots: MaterializedSlot[],
  section: MaterializedSlot[],
  pageSize: number,
) {
  const lastSectionPage = section.at(-1)!.page_position;
  const divider = allSlots.find(
    (slot) => slot.page_kind === 'reserved' && slot.page_position > lastSectionPage,
  );
  const lastUsedPage = allSlots.reduce(
    (last, slot) =>
      slot.page_kind === 'reserved' || slotEntry(slot) !== null || slot.is_manual_gap === 1
        ? Math.max(last, slot.page_position)
        : last,
    -1,
  );
  const byPage = new Map<string, MaterializedSlot[]>();
  for (const slot of allSlots) {
    const list = byPage.get(slot.binder_page_id) ?? [];
    list.push(slot);
    byPage.set(slot.binder_page_id, list);
  }
  const sparePages = divider
    ? [...byPage.values()].filter(
        (page) => page[0]!.page_position > lastUsedPage && page.length === pageSize,
      )
    : [];
  const partialTail = divider
    ? ([...byPage.values()].find(
        (page) => page[0]!.page_position > lastUsedPage && page.length < pageSize,
      )?.length ?? 0)
    : 0;
  const finalPartial = [...byPage.values()].find((page) => page.length < pageSize);
  const occupiedTailPadding =
    finalPartial && finalPartial[0]!.page_position <= lastUsedPage
      ? pageSize - finalPartial.length
      : 0;
  return { divider, byPage, sparePages, partialTail, occupiedTailPadding };
}

/** Plan section growth by moving unused full tail pages before its divider. */
function planSectionLayout(
  db: D1Database,
  version: VersionRow,
  allSlots: MaterializedSlot[],
  section: MaterializedSlot[],
  entries: Array<ReflowEntry | null>,
  start: number,
  prefixEnd = start,
  options: { anchorReservations?: boolean; gapIndices?: readonly number[] } = {},
): {
  slots: MaterializedSlot[];
  flowed: Array<ReflowEntry | null>;
  statements: D1PreparedStatement[];
} {
  if (section[0]?.page_kind === 'reserved') {
    const flowed: Array<ReflowEntry | null> = Array.from({ length: section.length }, () => null);
    const prefix = physicalEntries(section).slice(0, prefixEnd);
    prefix.forEach((item, index) => {
      flowed[index] = item;
    });

    let cursor = start;
    let requiredCapacity = prefixEnd;
    const manualOutput = new Set(
      [...manualGapIndices(section)].filter((index) => index < prefixEnd),
    );
    for (let index = prefixEnd; index < start; index += 1) manualOutput.add(index);

    for (const item of entries) {
      if (!item) {
        manualOutput.add(cursor);
      }
      requiredCapacity = Math.max(requiredCapacity, cursor + 1);
      if (cursor < section.length) {
        flowed[cursor] = item;
      }
      cursor += 1;
    }

    if (requiredCapacity > section.length) {
      throw new BinderDomainError('reserved_page_full');
    }

    return {
      slots: section,
      flowed,
      statements: rewriteSlotsStatements(db, section, flowed, manualOutput, new Set(), true),
    };
  }
  const pageSize = version.rows * version.columns;
  const { divider, byPage, sparePages, partialTail, occupiedTailPadding } = sectionStorage(
    allSlots,
    section,
    pageSize,
  );
  const manualOutput = new Set(options.gapIndices ?? []);
  const originalManual = manualGapIndices(section);
  for (const index of originalManual) if (index < prefixEnd) manualOutput.add(index);
  for (let index = prefixEnd; index < start; index += 1) manualOutput.add(index);
  let flowed: Array<ReflowEntry | null>;
  try {
    flowed = reflowBinderEntries(section.length + sparePages.length * pageSize, pageSize, entries, {
      ...options,
      startIndex: start,
      manualGapOutput: manualOutput,
    });
  } catch (error) {
    if (
      error instanceof BinderDomainError &&
      error.code === 'binder_capacity_exceeded' &&
      error.details &&
      'additionalPockets' in error.details
    ) {
      const extra = divider
        ? Math.ceil(error.details.additionalPockets / pageSize) * pageSize -
          partialTail +
          occupiedTailPadding
        : error.details.additionalPockets;
      throw new BinderDomainError('binder_capacity_exceeded', {
        currentCapacity: version.capacity,
        requiredCapacity: version.capacity + extra,
        additionalPockets: extra,
        pageIncrement: pageSize,
      });
    }
    throw error;
  }
  const prefix = physicalEntries(section).slice(0, prefixEnd);
  prefix.forEach((item, index) => {
    flowed[index] = item;
  });
  let used = lastOccupiedIndex(flowed) + 1;
  for (const index of manualOutput) used = Math.max(used, index + 1);
  const borrowed = sparePages.slice(0, Math.max(0, Math.ceil((used - section.length) / pageSize)));
  const slots = [...section, ...borrowed.flat()];
  flowed = flowed.slice(0, slots.length);
  const statements: D1PreparedStatement[] = [];
  if (borrowed.length && divider) {
    const borrowedIds = new Set(borrowed.map((page) => page[0]!.binder_page_id));
    const order = [...byPage.keys()].filter((id) => !borrowedIds.has(id));
    order.splice(order.indexOf(divider.binder_page_id), 0, ...borrowedIds);
    const positions = new Map(order.map((id, position) => [id, position]));
    allSlots.forEach((slot) => {
      slot.page_position = positions.get(slot.binder_page_id)!;
    });
    statements.push(
      db
        .prepare('UPDATE binder_pages SET position = position + ?1 WHERE binder_version_id = ?2')
        .bind(MAX_BINDER_PAGES + 1, version.id),
      db
        .prepare(
          `WITH positions AS (SELECT json_extract(value,'$.id') AS id, CAST(json_extract(value,'$.position') AS INTEGER) AS position FROM json_each(?1))
        UPDATE binder_pages SET position = positions.position FROM positions WHERE binder_pages.id = positions.id`,
        )
        .bind(JSON.stringify(order.map((id, position) => ({ id, position })))),
    );
  }
  const automatic = generatedPaddingIndices(flowed, 0, manualOutput);
  section.forEach((slot, index) => {
    if (
      index < prefixEnd &&
      slot.is_manual_gap === 0 &&
      flowed[index] === null &&
      !manualOutput.has(index)
    )
      automatic.add(index);
  });
  statements.push(...rewriteSlotsStatements(db, slots, flowed, manualOutput, automatic));
  slots.forEach((slot, index) => {
    const encoded = encodedSlot(
      flowed[index] ?? null,
      slot,
      manualOutput.has(index),
      automatic.has(index),
    );
    Object.assign(slot, {
      entry_kind: encoded.kind,
      label: encoded.label,
      card_id: encoded.cardId,
      pokemon_number: encoded.pokemonNumber,
      set_id: encoded.setId,
      set_language: encoded.setLanguage,
      group_kind: encoded.groupKind,
      group_key: encoded.groupKey,
      energy_group: encoded.energyGroup,
      assigned_card_id: encoded.assignedCardId,
      ordered_card_id: encoded.orderedCardId,
      ordered_add_copy: encoded.orderedAddCopy,
      ordered_at: encoded.orderedAt,
      rotation: encoded.rotation,
      starts_new_page: encoded.startsNewPage ? 1 : 0,
      is_manual_gap: encoded.isManualGap,
    });
  });
  allSlots.sort(
    (a, b) =>
      a.page_position - b.page_position ||
      a.row_index - b.row_index ||
      a.column_index - b.column_index,
  );
  return { slots, flowed, statements };
}

async function saveSectionLayout(
  db: D1Database,
  ownerId: string,
  version: VersionRow,
  allSlots: MaterializedSlot[],
  section: MaterializedSlot[],
  entries: Array<ReflowEntry | null>,
  start: number,
  prefixEnd = start,
): Promise<{ slots: MaterializedSlot[]; flowed: Array<ReflowEntry | null> }> {
  const plan = planSectionLayout(db, version, allSlots, section, entries, start, prefixEnd);
  await runVersionBatch(db, ownerId, version.id, version.revision, false, [
    ...plan.statements,
    ...revisionStatements(db, version, nowSeconds()),
  ]);
  return plan;
}

function locationIndex(version: VersionRow, location: BinderSlotLocation): number {
  validateLocation(version, location);
  return (
    location.page * version.rows * version.columns +
    location.row * version.columns +
    location.column
  );
}

function encodedSlot(
  item: ReflowEntry | null,
  slot: MaterializedSlot,
  manualGap: boolean,
  automaticGap: boolean,
) {
  const entry = item?.entry ?? null;
  return {
    pageId: slot.binder_page_id,
    row: slot.row_index,
    column: slot.column_index,
    kind: entry?.kind ?? 'empty',
    isManualGap: entry === null ? (manualGap ? 1 : automaticGap ? 0 : null) : 0,
    label: entry?.kind === 'reserved' ? entry.label : null,
    cardId: entry?.kind === 'exact-card' ? entry.cardId : null,
    pokemonNumber: entry?.kind === 'pokemon' ? entry.pokemonNumber : null,
    setId: entry?.kind === 'set' ? entry.setId : null,
    setLanguage: entry?.kind === 'set' ? entry.setLanguage : null,
    groupKind: entry?.kind === 'illustrator' || entry?.kind === 'trainer' ? entry.kind : null,
    groupKey: entry?.kind === 'illustrator' || entry?.kind === 'trainer' ? entry.key : null,
    energyGroup: entry?.kind === 'energy' ? entry.key : null,
    startsNewPage: entry && 'startsNewPage' in entry ? entry.startsNewPage : false,
    assignedCardId: item?.assignedCardId ?? null,
    orderedCardId: item?.orderedCardId ?? null,
    orderedAddCopy: item?.orderedAddCopy ?? 1,
    orderedAt: item?.orderedAt ?? null,
    rotation: item?.rotation ?? 0,
  };
}

const MAX_REWRITE_PAYLOAD_BYTES = 1_500_000;

function rewriteSlotsStatements(
  db: D1Database,
  slots: MaterializedSlot[],
  entries: Array<ReflowEntry | null>,
  manual: ReadonlySet<number>,
  automatic: ReadonlySet<number>,
  includeReserved = false,
): D1PreparedStatement[] {
  const available = includeReserved ? slots : slots.filter((slot) => slot.page_kind !== 'reserved');
  const rows = available.map((slot, index) =>
    encodedSlot(entries[index] ?? null, slot, manual.has(index), automatic.has(index)),
  );
  const encoder = new TextEncoder();
  const payloads: string[] = [];
  let payload = '[';
  let payloadBytes = 1;
  for (const row of rows) {
    const encoded = JSON.stringify(row);
    const separator = payload.length === 1 ? '' : ',';
    const encodedBytes = encoder.encode(encoded).byteLength;
    if (
      payload.length > 1 &&
      payloadBytes + separator.length + encodedBytes + 1 > MAX_REWRITE_PAYLOAD_BYTES
    ) {
      payloads.push(`${payload}]`);
      payload = `[${encoded}`;
      payloadBytes = 1 + encodedBytes;
    } else {
      payload += `${separator}${encoded}`;
      payloadBytes += separator.length + encodedBytes;
    }
  }
  if (payload.length > 1) payloads.push(`${payload}]`);
  return payloads.map((replacement) =>
    db
      .prepare(
        `WITH replacement AS MATERIALIZED (
        SELECT json_extract(value, '$.pageId') AS page_id,
          CAST(json_extract(value, '$.row') AS INTEGER) AS row_index,
          CAST(json_extract(value, '$.column') AS INTEGER) AS column_index,
          CASE WHEN json_extract(value, '$.kind') IN ('set', 'illustrator', 'trainer', 'energy')
            THEN 'reserved' ELSE json_extract(value, '$.kind') END AS entry_kind,
          json_extract(value, '$.label') AS label,
          json_extract(value, '$.cardId') AS card_id,
          json_extract(value, '$.pokemonNumber') AS pokemon_number,
          json_extract(value, '$.setId') AS set_id,
          json_extract(value, '$.setLanguage') AS set_language,
          json_extract(value, '$.groupKind') AS group_kind,
          json_extract(value, '$.groupKey') AS group_key,
          json_extract(value, '$.energyGroup') AS energy_group,
          CAST(json_extract(value, '$.startsNewPage') AS INTEGER) AS starts_new_page,
          CAST(json_extract(value, '$.isManualGap') AS INTEGER) AS is_manual_gap
          ,json_extract(value, '$.assignedCardId') AS assigned_card_id
          ,json_extract(value, '$.orderedCardId') AS ordered_card_id,COALESCE(json_extract(value, '$.orderedAddCopy'),1) AS ordered_add_copy,json_extract(value, '$.orderedAt') AS ordered_at,COALESCE(json_extract(value, '$.rotation'),0) AS rotation
        FROM json_each(?1)
       )
       UPDATE binder_slots AS target SET entry_kind = replacement.entry_kind,
         label = replacement.label, card_id = replacement.card_id,
         pokemon_number = replacement.pokemon_number,
         set_id = replacement.set_id, set_language = replacement.set_language,
         group_kind = replacement.group_kind, group_key = replacement.group_key,
         energy_group = replacement.energy_group,
         assigned_card_id = replacement.assigned_card_id,
         ordered_card_id = replacement.ordered_card_id,ordered_add_copy=replacement.ordered_add_copy,ordered_at=replacement.ordered_at,rotation=replacement.rotation,
         starts_new_page = replacement.starts_new_page, is_manual_gap = replacement.is_manual_gap
       FROM replacement
       WHERE replacement.page_id = target.binder_page_id
         AND replacement.row_index = target.row_index
         AND replacement.column_index = target.column_index`,
      )
      .bind(replacement),
  );
}

async function mutateLogicalEntries(
  db: D1Database,
  ownerId: string,
  versionId: string,
  requestedRevision: number,
  anchor: BinderSlotLocation,
  mutate: (
    entries: Array<ReflowEntry | null>,
    index: number,
    physicalIndex: number,
    capacity: number,
  ) => Array<ReflowEntry | null>,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const slots = await materializedSlots(db, versionId);
  const physicalIndex = locationIndex(version, anchor);
  const anchorSlot = slots[physicalIndex];
  if (!anchorSlot) domainError('binder_slot_not_found');
  const section = binderSection(slots, anchor.page);
  const availableIndex = section.indexOf(anchorSlot);
  const physical = physicalEntries(section);
  const suffix = logicalSuffix(physical, availableIndex, manualGapIndices(section, physical)).map(
    (item) => (item ? { ...item, originalIndex: item.originalIndex! - availableIndex } : null),
  );
  const changed = mutate(suffix, 0, availableIndex, section.length - availableIndex);
  await saveSectionLayout(db, ownerId, version, slots, section, changed, availableIndex);
  return { ...(await mutationResult(db, ownerId, versionId, [anchor.page])), anchor };
}

// A group target that names no real group could never be filled.
async function requireGroups(db: D1Database, entries: readonly BinderEntry[]): Promise<void> {
  const groups = new Map<string, { column: 'artist_key' | 'trainer_key'; key: string }>();
  for (const entry of entries)
    if (entry.kind === 'illustrator' || entry.kind === 'trainer')
      groups.set(`${entry.kind}:${entry.key}`, {
        column: entry.kind === 'illustrator' ? 'artist_key' : 'trainer_key',
        key: entry.key,
      });
  for (const group of groups.values()) {
    const found = await db
      .prepare(
        `SELECT 1 AS found FROM catalogue_cards WHERE ${group.column} = ?1 AND is_active = 1 LIMIT 1`,
      )
      .bind(group.key)
      .first<{ found: number }>();
    if (!found) domainError('binder_group_not_found');
  }
  await requireSets(db, entries);
}

async function requireSets(db: D1Database, entries: readonly BinderEntry[]): Promise<void> {
  const setKeys = new Map<string, { setId: string; setLanguage: string }>();
  for (const entry of entries)
    if (entry.kind === 'set')
      setKeys.set(`${entry.setLanguage}:${entry.setId}`, {
        setId: entry.setId,
        setLanguage: entry.setLanguage,
      });
  for (const key of setKeys.values()) {
    const found = await db
      .prepare('SELECT 1 AS found FROM catalogue_sets WHERE set_id = ?1 AND language = ?2')
      .bind(key.setId, key.setLanguage)
      .first<{ found: number }>();
    if (!found) domainError('binder_set_not_found');
  }
}

/**
 * Gives every empty pocket on a run of pages the same any-card target (a Pokémon, a set,
 * an illustrator or a trainer). Unlike an insert, nothing shifts: pockets that already hold something keep it,
 * wholly reserved pages in the run are passed over, and no other page is touched.
 */
export async function fillBinderPage(
  db: D1Database,
  ownerId: string,
  versionId: string,
  pagePosition: number,
  entry: Extract<BinderEntry, { kind: 'pokemon' | GroupKind }>,
  requestedRevision: number,
  pageCount = 1,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const lastPosition = pagePosition + pageCount - 1;
  await pageAt(db, versionId, pagePosition);
  if (pageCount > 1) await pageAt(db, versionId, lastPosition);
  await requireGroups(db, [entry]);
  const empty = (await materializedSlots(db, versionId)).filter(
    (slot) =>
      slot.page_position >= pagePosition &&
      slot.page_position <= lastPosition &&
      (pageCount === 1 || slot.page_kind !== 'reserved') &&
      slotEntry(slot) === null,
  );
  if (empty.length === 0) domainError('binder_page_no_empty_pockets');
  const target: BinderEntry = { ...entry, startsNewPage: false };
  await runVersionBatch(db, ownerId, versionId, version.revision, false, [
    ...rewriteSlotsStatements(
      db,
      empty,
      empty.map(() => ({ entry: target, assignedCardId: null })),
      new Set(),
      new Set(),
      true,
    ),
    ...revisionStatements(db, version, nowSeconds()),
  ]);
  return mutationResult(db, ownerId, versionId, [pagePosition]);
}

export async function insertBinderEntries(
  db: D1Database,
  ownerId: string,
  versionId: string,
  at: BinderSlotLocation,
  entries: BinderEntry[],
  expectedRevision: number,
): Promise<BinderMutationResult> {
  // An exact-card entry names its target directly, unlike a pokemon-kind
  // entry (a public dex number) - without this, inserting one could set
  // another owner's custom card as a binder target no assignment step would
  // ever need to touch.
  const exactCardIds = [
    ...new Set(entries.flatMap((entry) => (entry.kind === 'exact-card' ? [entry.cardId] : []))),
  ];
  if (exactCardIds.length > 0) {
    const cards = await orderingRows(db, ownerId, exactCardIds);
    if (cards.size !== exactCardIds.length) domainError('binder_arrangement_card_missing');
  }
  await requireGroups(db, entries);
  return mutateLogicalEntries(db, ownerId, versionId, expectedRevision, at, (current, index) => [
    ...current.slice(0, index),
    ...entries.map((entry) => ({ entry, assignedCardId: null })),
    ...current.slice(index + (entries.length > 0 && current[index] === null ? 1 : 0)),
  ]);
}

/** Replace one pocket in place so adjacent pockets and bookmarks stay anchored. */
export async function pasteBinderPocket(
  db: D1Database,
  ownerId: string,
  versionId: string,
  { at, target, confirmReplace, expectedRevision: requestedRevision }: BinderPocketPasteRequest,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  validateLocation(version, at);
  const [slot] = await materializedSlots(db, versionId, at);
  if (!slot) domainError('binder_slot_not_found');
  const clearsPageBreak = slot.starts_new_page === 1 && target.kind === 'reserved';
  if ((slot.assigned_card_id || slot.ordered_card_id || clearsPageBreak) && !confirmReplace)
    domainError('binder_paste_confirmation_required');
  if (target.kind === 'exact-card') await requireCard(db, ownerId, target.cardId);
  await requireGroups(db, [target]);
  const entry =
    target.kind === 'reserved' ? target : { ...target, startsNewPage: slot.starts_new_page === 1 };
  await runVersionBatch(db, ownerId, versionId, version.revision, false, [
    ...rewriteSlotsStatements(db, [slot], [{ entry }], new Set(), new Set(), true),
    ...revisionStatements(db, version, nowSeconds()),
  ]);
  return mutationResult(db, ownerId, versionId, [at.page]);
}

async function planBinderPaste(
  db: D1Database,
  ownerId: string,
  versionId: string,
  input: BinderPasteRequest,
) {
  const request = binderPasteRequestSchema.parse(input);
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, request.expectedRevision);
  const ids = [...new Set(request.cardIds)];
  const found = await db
    .prepare(
      `SELECT id FROM catalogue_cards
       WHERE id IN (SELECT value FROM json_each(?1)) AND (owner_id IS NULL OR owner_id = ?2)`,
    )
    .bind(JSON.stringify(ids), ownerId)
    .all<{ id: string }>();
  if (found.results.length !== ids.length) domainError('card_not_found');
  const slots = await materializedSlots(db, versionId);
  const anchor = slots[locationIndex(version, request.at)];
  if (!anchor) domainError('binder_slot_not_found');
  const section = binderSection(slots, request.at.page);
  const start = section.indexOf(anchor);
  const entries: ReflowEntry[] = request.cardIds.map((cardId) => ({
    entry: { kind: 'exact-card', cardId, startsNewPage: false },
    assignedCardId: null,
  }));
  let statements: D1PreparedStatement[];
  let replacedTargets = 0,
    unassignedCopies = 0,
    shiftedTargets = 0;
  let destinations: MaterializedSlot[];
  if (request.mode === 'replace') {
    destinations = section.slice(start, start + entries.length);
    if (destinations.length !== entries.length) domainError('binder_paste_no_space');
    replacedTargets = destinations.filter((slot) => slotEntry(slot) !== null).length;
    unassignedCopies = destinations.filter((slot) => slot.assigned_card_id !== null).length;
    statements = rewriteSlotsStatements(db, destinations, entries, new Set(), new Set(), true);
  } else {
    const physical = physicalEntries(section);
    const suffix = logicalSuffix(physical, start, manualGapIndices(section, physical)).map(
      (item) => (item ? { ...item, originalIndex: (item.originalIndex ?? start) - start } : null),
    );
    shiftedTargets = suffix.filter((item) => item !== null).length;
    const changed = [...entries, ...suffix.slice(suffix[0] === null ? 1 : 0)];
    const plan = planSectionLayout(db, version, slots, section, changed, start);
    statements = plan.statements;
    destinations = plan.slots.slice(start, start + entries.length);
  }
  const last = destinations.at(-1);
  if (!last) domainError('binder_slot_not_found');
  const preview: BinderPastePreview = {
    revision: version.revision,
    count: entries.length,
    replacedTargets,
    unassignedCopies,
    shiftedTargets,
    at: request.at,
    end: { page: last.page_position, row: last.row_index, column: last.column_index },
    reservedPage: anchor.page_kind === 'reserved',
  };
  return { version, statements, preview, request };
}

export async function previewBinderPaste(
  db: D1Database,
  ownerId: string,
  versionId: string,
  input: BinderPasteRequest,
): Promise<BinderPastePreview> {
  return (await planBinderPaste(db, ownerId, versionId, input)).preview;
}

export async function pasteBinderCards(
  db: D1Database,
  ownerId: string,
  versionId: string,
  input: BinderPasteRequest,
): Promise<BinderMutationResult> {
  const plan = await planBinderPaste(db, ownerId, versionId, input);
  if (
    plan.request.mode === 'replace' &&
    plan.preview.replacedTargets > 0 &&
    !plan.request.confirmReplace
  )
    domainError('binder_paste_confirmation_required');
  await runVersionBatch(db, ownerId, versionId, plan.version.revision, false, [
    ...plan.statements,
    ...revisionStatements(db, plan.version, nowSeconds()),
  ]);
  return {
    ...(await mutationResult(db, ownerId, versionId, [plan.request.at.page])),
    anchor: plan.request.at,
  };
}

export function compactRemoveBinderEntry(
  db: D1Database,
  ownerId: string,
  versionId: string,
  at: BinderSlotLocation,
  expectedRevision: number,
): Promise<BinderMutationResult> {
  return mutateLogicalEntries(db, ownerId, versionId, expectedRevision, at, (current, index) => {
    const item = current[index];
    if (!item || item.originalIndex !== 0) domainError('binder_slot_not_found');
    return current.filter((_entry, entryIndex) => entryIndex !== index);
  });
}

export async function moveBinderEntryByOffset(
  db: D1Database,
  ownerId: string,
  versionId: string,
  from: BinderSlotLocation,
  offset: number,
  requestedRevision: number,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  validateLocation(version, from);
  const slots = await materializedSlots(db, versionId);
  const sourceSlot = slots.find(
    (slot) =>
      slot.page_position === from.page &&
      slot.row_index === from.row &&
      slot.column_index === from.column,
  );
  if (!sourceSlot) domainError('binder_slot_not_found');
  const available = binderSection(slots, from.page);
  const sourceIndex = available.indexOf(sourceSlot);
  if (!Number.isSafeInteger(offset) || offset === 0 || Math.abs(offset) > 120_000)
    domainError('binder_slot_out_of_bounds');
  const targetIndex = sourceIndex + offset;
  if (targetIndex < 0) domainError('binder_slot_out_of_bounds');
  const physical = physicalEntries(available);
  const moved = physical[sourceIndex];
  if (!moved) domainError('binder_slot_not_found');
  if (offset < 0 && physical.slice(targetIndex, sourceIndex).some((item) => item !== null))
    domainError('binder_shift_occupied');
  const suffix = logicalSuffix(physical, sourceIndex, manualGapIndices(available, physical));
  if (
    sourceSlot.page_kind !== 'reserved' &&
    'startsNewPage' in moved.entry &&
    moved.entry.startsNewPage &&
    Math.ceil(targetIndex / (version.rows * version.columns)) * (version.rows * version.columns) ===
      sourceIndex
  )
    domainError('binder_shift_page_break');
  const { slots: nextSlots, flowed } = await saveSectionLayout(
    db,
    ownerId,
    version,
    slots,
    available,
    suffix,
    targetIndex,
    Math.min(sourceIndex, targetIndex),
  );
  // A forward shift creates new empty sleeves; retain only the prefix before the source.
  const finalIndex = flowed.indexOf(moved);
  const targetSlot = nextSlots[finalIndex];
  if (!targetSlot) domainError('binder_slot_not_found');
  const anchor = {
    page: targetSlot.page_position,
    row: targetSlot.row_index,
    column: targetSlot.column_index,
  };
  return {
    ...(await mutationResult(db, ownerId, versionId, [from.page, anchor.page])),
    anchor,
  };
}

function fullPokedexEntries(regionPageBreaks: boolean): BinderEntry[] {
  let previousCategory: string | undefined;
  return NATIONAL_POKEDEX.map((pokemon) => {
    const startsNewPage =
      regionPageBreaks &&
      (previousCategory === undefined || previousCategory !== pokemon.discoveryCategory);
    previousCategory = pokemon.discoveryCategory;
    return { kind: 'pokemon', pokemonNumber: pokemon.number, startsNewPage };
  });
}

export async function previewFullPokedexInsert(
  db: D1Database,
  ownerId: string,
  versionId: string,
  at: BinderSlotLocation,
  regionPageBreaks: boolean,
  requestedRevision: number,
) {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const slots = await materializedSlots(db, versionId);
  const anchorSlot = slots[locationIndex(version, at)];
  if (anchorSlot?.page_kind === 'reserved') domainError('reserved_page_full');
  if (!anchorSlot) domainError('binder_slot_not_found');
  const usable = binderSection(slots, at.page);
  const startIndex = usable.indexOf(anchorSlot);
  const current = logicalSuffix(physicalEntries(usable), startIndex, manualGapIndices(usable));
  const existing = current[0] === null ? current.slice(1) : current;
  const inserted = fullPokedexEntries(regionPageBreaks).map((entry) => ({ entry }));
  const pageSize = version.rows * version.columns;
  const { divider, sparePages, partialTail, occupiedTailPadding } = sectionStorage(
    slots,
    usable,
    pageSize,
  );
  const availableCapacity = usable.length + sparePages.length * pageSize;
  const probeCapacity = availableCapacity + inserted.length + NATIONAL_POKEDEX.length * pageSize;
  const flowed = reflowBinderEntries(probeCapacity, pageSize, [...inserted, ...existing], {
    startIndex,
  });
  let requiredUsable = flowed.length;
  while (requiredUsable > 0 && flowed[requiredUsable - 1] === null) requiredUsable -= 1;
  const shortfall = Math.max(0, requiredUsable - availableCapacity);
  const additionalPockets =
    shortfall && divider
      ? Math.ceil(shortfall / pageSize) * pageSize - partialTail + occupiedTailPadding
      : shortfall;
  const requiredCapacity = version.capacity + additionalPockets;
  return {
    currentCapacity: version.capacity,
    requiredCapacity,
    additionalPockets,
    pageIncrement: pageSize,
    generatedPadding: Math.max(0, requiredUsable - startIndex - inserted.length - existing.length),
  };
}

export function insertFullPokedex(
  db: D1Database,
  ownerId: string,
  versionId: string,
  at: BinderSlotLocation,
  regionPageBreaks: boolean,
  expectedRevision: number,
): Promise<BinderMutationResult> {
  const entries = fullPokedexEntries(regionPageBreaks);
  return insertBinderEntries(db, ownerId, versionId, at, entries, expectedRevision);
}

function assignableSlotAssertion(
  db: D1Database,
  pageId: string,
  at: BinderSlotLocation,
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT CASE WHEN EXISTS (
          SELECT 1 FROM binder_slots WHERE binder_page_id = ?1 AND row_index = ?2
            AND column_index = ?3 AND ${ASSIGNABLE_SQL}
         ) THEN 1 ELSE json_extract('binder_slot_not_found', '$') END AS valid`,
    )
    .bind(pageId, at.row, at.column);
}

function assignmentUpdateStatement(
  db: D1Database,
  cardId: string | null,
  pageId: string,
  at: BinderSlotLocation,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE binder_slots SET assigned_card_id = ?1,ordered_card_id=NULL,ordered_at=NULL
         WHERE binder_page_id = ?2 AND row_index = ?3 AND column_index = ?4
           AND ${ASSIGNABLE_SQL}`,
    )
    .bind(cardId, pageId, at.row, at.column);
}

function markOrderedStatement(
  db: D1Database,
  cardId: string,
  pageId: string,
  at: BinderSlotLocation,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE binder_slots SET ordered_card_id=?1,ordered_at=?2,
         ordered_add_copy=CASE WHEN assigned_card_id=?1 THEN 0 ELSE 1 END,assigned_card_id=NULL
       WHERE binder_page_id=?3 AND row_index=?4 AND column_index=?5`,
    )
    .bind(cardId, now, pageId, at.row, at.column);
}

/** Receiving reuses a counted copy or adds an incoming one in the same batch. */
export async function setBinderOrderStatus(
  db: D1Database,
  ownerId: string,
  versionId: string,
  at: BinderSlotLocation,
  cardId: string,
  status: 'ordered' | 'received' | 'cancelled',
  requestedRevision: number,
  removeCopy = false,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  if (version.status !== 'active') domainError('binder_order_active_only');
  validateLocation(version, at);
  const page = await pageAt(db, versionId, at.page);
  await requireCard(db, ownerId, cardId);
  const slot = await db
    .prepare(
      'SELECT assigned_card_id,ordered_card_id,ordered_add_copy FROM binder_slots WHERE binder_page_id=? AND row_index=? AND column_index=?',
    )
    .bind(page.id, at.row, at.column)
    .first<{
      assigned_card_id: string | null;
      ordered_card_id: string | null;
      ordered_add_copy: number;
    }>();
  if (!slot) domainError('binder_slot_not_found');
  if (status === 'received' && slot.assigned_card_id === cardId && !slot.ordered_card_id)
    return { ...(await mutationResult(db, ownerId, versionId, [at.page])), anchor: at };
  if (status === 'ordered' && slot.ordered_card_id === cardId)
    return { ...(await mutationResult(db, ownerId, versionId, [at.page])), anchor: at };
  if (status !== 'ordered' && slot.ordered_card_id !== cardId)
    domainError('binder_order_not_found');
  const cancelOwnedCopy = status === 'cancelled' && removeCopy && slot.ordered_add_copy === 0;
  const now = nowSeconds();
  const statements: D1PreparedStatement[] = [assignableSlotAssertion(db, page.id, at)];
  if (status === 'ordered') {
    statements.push(markOrderedStatement(db, cardId, page.id, at, now));
  } else if (status === 'cancelled') {
    statements.push(
      db
        .prepare(
          'UPDATE binder_slots SET ordered_card_id=NULL,ordered_at=NULL,ordered_add_copy=1 WHERE binder_page_id=? AND row_index=? AND column_index=?',
        )
        .bind(page.id, at.row, at.column),
    );
    if (cancelOwnedCopy) statements.push(...cancelledOrderCopyStatements(db, ownerId, cardId, now));
  } else {
    if (slot.ordered_add_copy === 1) {
      const mutationId = crypto.randomUUID();
      statements.push(
        quantityCapAssertion(db, ownerId, cardId, 1),
        incrementQuantityStatement(db, ownerId, cardId, 1, mutationId, now),
        appliedEventInsert(db, ownerId, cardId, mutationId, 1, 'add', now),
      );
    }
    statements.push(
      assignmentQuantityAssertion(db, ownerId, version, page.id, at, cardId),
      assignmentUpdateStatement(db, cardId, page.id, at),
    );
  }
  try {
    await runVersionBatch(db, ownerId, versionId, version.revision, false, [
      ...statements,
      ...revisionStatements(db, version, now),
    ]);
  } catch (error) {
    if (
      cancelOwnedCopy &&
      !(error instanceof BinderDomainError) &&
      !(await ownedOrderCopyAvailable(db, ownerId, cardId))
    )
      domainError('binder_order_cancel_copy_unavailable');
    if (
      status === 'received' &&
      slot.ordered_add_copy === 0 &&
      !(error instanceof BinderDomainError)
    ) {
      const budget = await db
        .prepare(
          `SELECT COALESCE((SELECT quantity FROM collection_cards WHERE owner_id=?1 AND card_id=?2),0) AS quantity,(SELECT COUNT(*) FROM binder_slots s JOIN binder_pages p ON p.id=s.binder_page_id JOIN binder_versions v ON v.id=p.binder_version_id JOIN binders b ON b.active_version_id=v.id WHERE b.owner_id=?1 AND s.assigned_card_id=?2) AS assigned`,
        )
        .bind(ownerId, cardId)
        .first<{ quantity: number; assigned: number }>();
      if ((budget?.assigned ?? 0) >= (budget?.quantity ?? 0))
        domainError('binder_order_copy_unavailable');
    }
    if (
      status === 'received' &&
      slot.ordered_add_copy === 0 &&
      error instanceof BinderDomainError &&
      error.code === 'binder_assignment_quantity_exceeded'
    )
      domainError('binder_order_copy_unavailable');
    if (
      status === 'received' &&
      slot.ordered_add_copy === 1 &&
      (await copyWouldExceedCap(db, ownerId, cardId))
    )
      throw new CollectionDomainError('collection_quantity_out_of_bounds');
    throw error;
  }
  return { ...(await mutationResult(db, ownerId, versionId, [at.page])), anchor: at };
}

export async function setBinderEntryAssignment(
  db: D1Database,
  ownerId: string,
  versionId: string,
  at: BinderSlotLocation,
  cardId: string | null,
  requestedRevision: number,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const page = await pageAt(db, versionId, at.page);
  validateLocation(version, at);
  if (cardId !== null) await requireCard(db, ownerId, cardId);
  const now = nowSeconds();
  const quantityAssertion = assignmentQuantityAssertion(db, ownerId, version, page.id, at, cardId);
  try {
    await runVersionBatch(db, ownerId, versionId, version.revision, false, [
      assignableSlotAssertion(db, page.id, at),
      quantityAssertion,
      assignmentUpdateStatement(db, cardId, page.id, at),
      ...revisionStatements(db, version, now),
    ]);
  } catch (error) {
    if (error instanceof BinderDomainError) throw error;
    if (cardId !== null) {
      const budget = await db
        .prepare(
          `SELECT COALESCE((SELECT quantity FROM collection_cards
              WHERE owner_id = ?1 AND card_id = ?2), 0) AS quantity,
            (SELECT COUNT(*) FROM binder_slots slot
             JOIN binder_pages page ON page.id = slot.binder_page_id
             JOIN binder_versions assigned_version ON assigned_version.id = page.binder_version_id
             JOIN binders assigned_binder ON assigned_binder.id = assigned_version.binder_id
             WHERE assigned_binder.owner_id = ?1 AND slot.assigned_card_id = ?2
               AND (assigned_version.id = ?3 OR (assigned_version.status = 'active'
                 AND NOT (?4 = 'draft' AND assigned_version.binder_id = ?5)))
               AND NOT (slot.binder_page_id = ?6 AND slot.row_index = ?7
                 AND slot.column_index = ?8)) AS assigned`,
        )
        .bind(
          ownerId,
          cardId,
          versionId,
          version.status,
          version.binder_id,
          page.id,
          at.row,
          at.column,
        )
        .first<{ quantity: number; assigned: number }>();
      if ((budget?.assigned ?? 0) >= (budget?.quantity ?? 0))
        throw new BinderDomainError('binder_assignment_quantity_exceeded');
    }
    throw error;
  }
  return { ...(await mutationResult(db, ownerId, versionId, [at.page])), anchor: at };
}

export async function setBinderEntryPageBreak(
  db: D1Database,
  ownerId: string,
  versionId: string,
  at: BinderSlotLocation,
  startsNewPage: boolean,
  requestedRevision: number,
): Promise<BinderMutationResult> {
  return mutateLogicalEntries(db, ownerId, versionId, requestedRevision, at, (current, index) => {
    const item = current[index];
    if (!item || item.originalIndex !== 0 || !('startsNewPage' in item.entry))
      domainError('binder_slot_not_found');
    const replacement: ReflowEntry = {
      ...item,
      entry: { ...item.entry, startsNewPage },
    };
    return current.map((entry, entryIndex) => (entryIndex === index ? replacement : entry));
  });
}

export async function reserveBinderPage(
  db: D1Database,
  ownerId: string,
  versionId: string,
  pagePosition: number,
  reserved: boolean,
  label: string | null,
  requestedRevision: number,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const page = await pageAt(db, versionId, pagePosition);
  const currentPage = await db
    .prepare('SELECT kind FROM binder_pages WHERE id = ?1')
    .bind(page.id)
    .first<{ kind: 'slots' | 'reserved' }>();
  if (reserved === (currentPage?.kind === 'reserved')) {
    // The page keeps its kind, so this only names it: renaming a reserved page, or
    // bookmarking an ordinary page (a name without reserving its pockets; null clears
    // it). Neither may reflow or move any other page's slots.
    await runVersionBatch(db, ownerId, versionId, version.revision, false, [
      db.prepare('UPDATE binder_pages SET label = ?1 WHERE id = ?2').bind(label, page.id),
      ...revisionStatements(db, version, nowSeconds()),
    ]);
    return mutationResult(db, ownerId, versionId, [pagePosition]);
  }
  const slots = await materializedSlots(db, versionId);
  if (reserved && slots.some((slot) => slot.binder_page_id === page.id && slotEntry(slot) !== null))
    domainError('binder_page_contains_targets');
  await runVersionBatch(db, ownerId, versionId, version.revision, false, [
    db
      .prepare('UPDATE binder_pages SET kind = ?1, label = ?2 WHERE id = ?3')
      // Unreserving with a label keeps the page bookmarked under that name.
      .bind(reserved ? 'reserved' : 'slots', label, page.id),
    ...revisionStatements(db, version, nowSeconds()),
  ]);
  return mutationResult(db, ownerId, versionId, [pagePosition]);
}

const RESERVED_PAGE_BOOKMARK_PREFIX = 'reserved-page:';

function reservedPageBookmarkId(pageId: string): string {
  return `${RESERVED_PAGE_BOOKMARK_PREFIX}${pageId}`;
}

interface BookmarkRow {
  id: string;
  binder_page_id: string;
  row_index: number;
  column_index: number;
  name: string;
}

export async function getBinderBookmarks(
  db: D1Database,
  ownerId: string,
  versionId: string,
): Promise<BinderBookmark[]> {
  await readVersion(db, ownerId, versionId);
  const pages = await listPageRows(db, versionId);
  const byPageId = new Map(pages.map((page) => [page.id, page]));
  const rows = await db
    .prepare(
      `SELECT bookmark.id, bookmark.binder_page_id, bookmark.row_index, bookmark.column_index,
        bookmark.name
       FROM binder_bookmarks bookmark
       JOIN binder_pages page ON page.id = bookmark.binder_page_id
       WHERE page.binder_version_id = ?1`,
    )
    .bind(versionId)
    .all<BookmarkRow>();
  const pocketBookmarks = rows.results.map((row) => {
    const page = byPageId.get(row.binder_page_id);
    if (!page) domainError('binder_page_not_found');
    return binderBookmarkSchema.parse({
      id: row.id,
      kind: 'pocket',
      name: row.name,
      pageId: row.binder_page_id,
      at: { page: page.position, row: row.row_index, column: row.column_index },
    });
  });
  const reservedBookmarks = pages
    .filter((page) => page.kind === 'reserved')
    .map((page) =>
      binderBookmarkSchema.parse({
        id: reservedPageBookmarkId(page.id),
        kind: 'reserved-page',
        name: page.label ?? `Reserved page ${page.position + 1}`,
        pageId: page.id,
        at: { page: page.position, row: 0, column: 0 },
      }),
    );
  const pageBookmarks = pages
    .filter((page) => page.kind !== 'reserved' && page.label)
    .map((page) =>
      binderBookmarkSchema.parse({
        id: `page:${page.id}`,
        kind: 'page',
        name: page.label,
        pageId: page.id,
        at: { page: page.position, row: 0, column: 0 },
      }),
    );
  return [...pocketBookmarks, ...reservedBookmarks, ...pageBookmarks].sort(
    (a, b) => a.at.page - b.at.page || a.at.row - b.at.row || a.at.column - b.at.column,
  );
}

export async function setBinderBookmark(
  db: D1Database,
  ownerId: string,
  versionId: string,
  input: BinderBookmarkSetRequest,
): Promise<BinderBookmark> {
  const version = await readVersion(db, ownerId, versionId);
  const page = await db
    .prepare('SELECT id, position, kind FROM binder_pages WHERE id = ?1 AND binder_version_id = ?2')
    .bind(input.pageId, versionId)
    .first<PageRow>();
  if (!page) domainError('binder_page_not_found');
  validateLocation(version, { page: page.position, row: input.row, column: input.column });
  const id = newId('bookmark');
  const now = nowSeconds();
  // Resolve ownership and the exact pocket in the write itself. A concurrent capacity
  // shrink makes this a no-op rather than a generic SQL error.
  const saved = await db
    .prepare(
      `
    INSERT INTO binder_bookmarks (id, binder_page_id, row_index, column_index, name, created_at)
    SELECT ?1, page.id, slot.row_index, slot.column_index, ?5, ?6
    FROM binder_pages page
    JOIN binder_versions version ON version.id = page.binder_version_id
    JOIN binders binder ON binder.id = version.binder_id
    JOIN binder_slots slot ON slot.binder_page_id = page.id
    WHERE page.id = ?2 AND page.binder_version_id = ?7 AND binder.owner_id = ?8
      AND slot.row_index = ?3 AND slot.column_index = ?4
      AND page.position * (version.rows * version.columns)
        + slot.row_index * version.columns + slot.column_index < version.capacity
    ON CONFLICT (binder_page_id, row_index, column_index) DO UPDATE SET name = excluded.name
  `,
    )
    .bind(id, page.id, input.row, input.column, input.name, now, versionId, ownerId)
    .run();
  if (!saved.meta.changes) {
    domainError('binder_slot_not_found');
  }
  const row = await db
    .prepare(
      `SELECT id, binder_page_id, row_index, column_index, name FROM binder_bookmarks
       WHERE binder_page_id = ?1 AND row_index = ?2 AND column_index = ?3`,
    )
    .bind(page.id, input.row, input.column)
    .first<BookmarkRow>();
  if (!row) domainError('binder_slot_not_found');
  return binderBookmarkSchema.parse({
    id: row.id,
    kind: 'pocket',
    name: row.name,
    pageId: row.binder_page_id,
    at: { page: page.position, row: row.row_index, column: row.column_index },
  });
}

export async function removeBinderBookmark(
  db: D1Database,
  ownerId: string,
  versionId: string,
  bookmarkId: string,
): Promise<void> {
  await readVersion(db, ownerId, versionId);
  if (bookmarkId.startsWith(RESERVED_PAGE_BOOKMARK_PREFIX))
    domainError('binder_bookmark_reserved_page');

  await db
    .prepare(
      `DELETE FROM binder_bookmarks WHERE id = ?1 AND binder_page_id IN (
         SELECT id FROM binder_pages WHERE binder_version_id = ?2
       )`,
    )
    .bind(bookmarkId, versionId)
    .run();
}

export async function resizeBinderCapacity(
  db: D1Database,
  ownerId: string,
  versionId: string,
  capacity: number,
  requestedRevision: number,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const pageSize = version.rows * version.columns;
  if (!Number.isInteger(capacity) || capacity < 1) domainError('binder_capacity_invalid');
  const targetPages = pagesForCapacity(capacity, pageSize);
  if (targetPages > MAX_BINDER_PAGES) domainError('binder_page_limit_reached');
  if (capacity === version.capacity) return mutationResult(db, ownerId, versionId, [0]);
  const pages = Array.from(
    { length: Math.max(0, targetPages - version.page_count) },
    (_unused, index) => ({
      id: newId('page'),
      position: version.page_count + index,
    }),
  );
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `SELECT CASE WHEN ?1 <= ?2 THEN 1 ELSE json_extract('binder_page_limit_reached', '$') END AS valid`,
      )
      .bind(targetPages, MAX_BINDER_PAGES),
  ];
  if (capacity < version.capacity) {
    statements.push(
      db
        .prepare(
          `SELECT CASE WHEN NOT EXISTS (
            SELECT 1 FROM binder_pages page LEFT JOIN binder_slots slot ON slot.binder_page_id = page.id
            WHERE page.binder_version_id = ?1 AND (
              (page.position >= ?2 AND page.kind = 'reserved') OR
              (page.position * ?3 + slot.row_index * ?4 + slot.column_index >= ?5
                AND (slot.entry_kind <> 'empty' OR slot.assigned_card_id IS NOT NULL
                  OR slot.starts_new_page = 1))
            )
           ) THEN 1 ELSE json_extract('binder_shrink_occupied', '$') END AS valid`,
        )
        .bind(versionId, targetPages, pageSize, version.columns, capacity),
      db
        .prepare(
          `DELETE FROM binder_slots AS slot WHERE EXISTS (
             SELECT 1 FROM binder_pages page
             WHERE page.id = slot.binder_page_id AND page.binder_version_id = ?1
               AND page.position * ?2 + slot.row_index * ?3 + slot.column_index >= ?4
           )`,
        )
        .bind(versionId, pageSize, version.columns, capacity),
    );
  }
  statements.push(
    db
      .prepare('DELETE FROM binder_pages WHERE binder_version_id = ?1 AND position >= ?2')
      .bind(versionId, targetPages),
    db
      .prepare(
        `INSERT INTO binder_pages (id, binder_version_id, position)
         SELECT json_extract(value, '$.id'), ?1, CAST(json_extract(value, '$.position') AS INTEGER)
         FROM json_each(?2)`,
      )
      .bind(versionId, JSON.stringify(pages)),
    db
      .prepare(
        `WITH RECURSIVE rows(value) AS (
           SELECT 0 UNION ALL SELECT value + 1 FROM rows WHERE value + 1 < ?2
         ), columns(value) AS (
           SELECT 0 UNION ALL SELECT value + 1 FROM columns WHERE value + 1 < ?3
         )
         INSERT OR IGNORE INTO binder_slots (binder_page_id, row_index, column_index, card_id)
         SELECT page.id, rows.value, columns.value, NULL
         FROM binder_pages page CROSS JOIN rows CROSS JOIN columns
         WHERE page.binder_version_id = ?1
           AND page.position * (?2 * ?3) + rows.value * ?3 + columns.value < ?4`,
      )
      .bind(versionId, version.rows, version.columns, capacity),
    db.prepare('UPDATE binder_versions SET capacity = ?1 WHERE id = ?2').bind(capacity, versionId),
    ...revisionStatements(db, version, nowSeconds()),
  );
  try {
    await runVersionBatch(db, ownerId, versionId, version.revision, false, statements);
  } catch (error) {
    if (capacity < version.capacity) {
      const occupied = await db
        .prepare(
          `SELECT 1 FROM binder_pages page LEFT JOIN binder_slots slot ON slot.binder_page_id = page.id
           WHERE page.binder_version_id = ?1 AND (
             (page.position >= ?2 AND page.kind = 'reserved') OR
             (page.position * ?3 + slot.row_index * ?4 + slot.column_index >= ?5
               AND (slot.entry_kind <> 'empty' OR slot.assigned_card_id IS NOT NULL
                 OR slot.starts_new_page = 1))
           ) LIMIT 1`,
        )
        .bind(versionId, targetPages, pageSize, version.columns, capacity)
        .first();
      if (occupied) throw new BinderDomainError('binder_shrink_occupied');
    }
    throw error;
  }
  return mutationResult(db, ownerId, versionId, [targetPages - 1]);
}

export interface SlotRefRow {
  slotId: string;
  page: number;
  row: number;
  col: number;
  pocketIndex: number;
}

export interface BinderCardMatches {
  binderId: string;
  name: string;
  exactTargets: SlotRefRow[];
  pokemonTargets: SlotRefRow[];
  setTargets: SlotRefRow[];
  groupTargets: SlotRefRow[];
  placed: SlotRefRow[];
  ordered: SlotRefRow[];
  nextTarget: SlotRefRow | null;
  endDestination: SlotRefRow | null;
}

interface BinderMatchSlotRow {
  binder_id: string;
  page_id: string;
  page_position: number;
  row_index: number;
  column_index: number;
  entry_kind: 'exact-card' | 'pokemon' | GroupKind;
  assigned_card_id: string | null;
  ordered_card_id: string | null;
}

// A slot's card_id/pokemon_number is only its fixed target, never proof it's
// filled — exact-card and pokemon slots both track fulfillment separately via
// assigned_card_id, which can be null (open), this card (placed), or another
// printing/species entirely (occupied by something else, so neither an open
// target nor a placement for this card).
export async function getCardBinderMatches(
  db: D1Database,
  ownerId: string,
  cardId: string,
): Promise<BinderCardMatches[]> {
  const card = await db
    .prepare(
      'SELECT category, pokedex_number, set_id, language, artist_key, trainer_key, energy_key FROM catalogue_cards WHERE id = ?1 AND (owner_id IS NULL OR owner_id = ?2)',
    )
    .bind(cardId, ownerId)
    .first<{
      category: string;
      pokedex_number: number | null;
      set_id: string | null;
      language: string | null;
      artist_key: string | null;
      trainer_key: string | null;
      energy_key: string | null;
    }>();
  if (!card) domainError('card_not_found');
  const binders = await db
    .prepare(
      `SELECT binder.id AS binder_id, binder.name AS binder_name,
        binder.active_version_id AS version_id, version.columns AS columns
       FROM binders binder JOIN binder_versions version ON version.id = binder.active_version_id
       WHERE binder.owner_id = ?1 ORDER BY binder.id`,
    )
    .bind(ownerId)
    .all<{ binder_id: string; binder_name: string; version_id: string; columns: number }>();
  const byBinder = new Map<string, BinderCardMatches>();
  const binderMeta = new Map<string, { versionId: string; columns: number }>();
  for (const row of binders.results) {
    byBinder.set(row.binder_id, {
      binderId: row.binder_id,
      name: row.binder_name,
      exactTargets: [],
      pokemonTargets: [],
      setTargets: [],
      groupTargets: [],
      placed: [],
      ordered: [],
      nextTarget: null,
      endDestination: null,
    });
    binderMeta.set(row.binder_id, { versionId: row.version_id, columns: row.columns });
  }
  const slots = await db
    .prepare(
      `SELECT binder.id AS binder_id, page.id AS page_id, page.position AS page_position,
        slot.row_index, slot.column_index, ${slotKindSql('slot')} AS entry_kind,
        slot.assigned_card_id,slot.ordered_card_id
       FROM binder_slots slot
       JOIN binder_pages page ON page.id = slot.binder_page_id
       JOIN binder_versions version ON version.id = page.binder_version_id
       JOIN binders binder ON binder.id = version.binder_id
       WHERE binder.owner_id = ?1 AND binder.active_version_id = version.id
         AND ((slot.entry_kind = 'exact-card' AND slot.card_id = ?2)
           OR (slot.entry_kind = 'pokemon' AND slot.pokemon_number = ?3)
           OR (slot.entry_kind = 'reserved' AND slot.set_id = ?4 AND slot.set_language = ?5)
           OR (slot.entry_kind = 'reserved' AND slot.group_kind = 'illustrator' AND slot.group_key = ?6)
           OR (slot.entry_kind = 'reserved' AND slot.group_kind = 'trainer' AND slot.group_key = ?7)
           OR (slot.entry_kind = 'reserved' AND ?8 = 'energy'
             AND (slot.energy_group = 'all' OR slot.energy_group = ?9)))
       ORDER BY binder.id, page.position, slot.row_index, slot.column_index`,
    )
    .bind(
      ownerId,
      cardId,
      card.pokedex_number,
      card.set_id,
      card.language,
      card.artist_key,
      card.trainer_key,
      card.category,
      card.energy_key,
    )
    .all<BinderMatchSlotRow>();
  for (const row of slots.results) {
    const entry = byBinder.get(row.binder_id);
    const meta = binderMeta.get(row.binder_id);
    if (!entry || !meta) continue;
    const ref: SlotRefRow = {
      slotId: encodeSlotId(row.page_id, row.row_index, row.column_index),
      page: row.page_position,
      row: row.row_index,
      col: row.column_index,
      pocketIndex: row.row_index * meta.columns + row.column_index,
    };
    if (row.assigned_card_id === cardId) {
      entry.placed.push(ref);
      continue;
    }
    if (row.ordered_card_id === cardId) {
      entry.ordered.push(ref);
      continue;
    }
    if (row.assigned_card_id !== null || row.ordered_card_id !== null) continue;
    if (row.entry_kind === 'exact-card') entry.exactTargets.push(ref);
    else if (row.entry_kind === 'pokemon') entry.pokemonTargets.push(ref);
    else if (row.entry_kind === 'set') entry.setTargets.push(ref);
    else entry.groupTargets.push(ref);
  }
  for (const entry of byBinder.values()) {
    entry.nextTarget =
      entry.exactTargets[0] ??
      entry.pokemonTargets[0] ??
      entry.setTargets[0] ??
      entry.groupTargets[0] ??
      null;
    const meta = binderMeta.get(entry.binderId);
    if (!meta) continue;
    // Reuses getBinderInsertDestinations' own append computation (the first
    // empty pocket after the last occupied one, skipping reserved pages) so
    // "where would this card go next" never drifts from "where would any new
    // card go next". Omitting cardId skips its match-list computation, which
    // this call has no use for.
    const destinations = await getBinderInsertDestinations(db, ownerId, meta.versionId);
    if (!destinations.appendAt) continue;
    const page = await db
      .prepare('SELECT id FROM binder_pages WHERE binder_version_id = ?1 AND position = ?2')
      .bind(meta.versionId, destinations.appendAt.page)
      .first<{ id: string }>();
    if (!page) continue;
    entry.endDestination = {
      slotId: encodeSlotId(page.id, destinations.appendAt.row, destinations.appendAt.column),
      page: destinations.appendAt.page,
      row: destinations.appendAt.row,
      col: destinations.appendAt.column,
      pocketIndex: destinations.appendAt.row * meta.columns + destinations.appendAt.column,
    };
  }
  return [...byBinder.values()];
}

export async function placeCard(
  db: D1Database,
  ownerId: string,
  cardId: string,
  binderId: string,
  slotId: string,
  addCopy: boolean,
  requestedRevision: number,
  ordered = false,
): Promise<BinderMutationResult> {
  const decoded = decodeSlotId(slotId);
  if (!decoded) domainError('binder_slot_not_found');
  const binder = await db
    .prepare('SELECT active_version_id FROM binders WHERE id = ?1 AND owner_id = ?2')
    .bind(binderId, ownerId)
    .first<{ active_version_id: string | null }>();
  if (!binder?.active_version_id) domainError('binder_not_found');
  const versionId = binder.active_version_id;
  if (ordered) expectedRevision(await readVersion(db, ownerId, versionId), requestedRevision);
  const page = await db
    .prepare('SELECT position FROM binder_pages WHERE id = ?1 AND binder_version_id = ?2')
    .bind(decoded.pageId, versionId)
    .first<{ position: number }>();
  if (!page) domainError('binder_slot_not_found');
  const at: BinderSlotLocation = { page: page.position, row: decoded.row, column: decoded.column };
  // endDestination (getCardBinderMatches) points at an empty pocket, which
  // setBinderEntryAssignment refuses (it only ever fills an existing
  // exact-card/pokemon target). Placing there makes it one: an exact-card
  // entry for this printing, target and fulfillment set together.
  const targetSlot = await db
    .prepare(
      'SELECT entry_kind, assigned_card_id, ordered_card_id FROM binder_slots WHERE binder_page_id = ?1 AND row_index = ?2 AND column_index = ?3',
    )
    .bind(decoded.pageId, decoded.row, decoded.column)
    .first<{
      entry_kind: string;
      assigned_card_id: string | null;
      ordered_card_id: string | null;
    }>();
  // The inspector's order shortcut adds inventory even for older tabs that send addCopy=false.
  if (targetSlot?.entry_kind === 'empty')
    return placeCardIntoEmptySlot(
      db,
      ownerId,
      versionId,
      at,
      cardId,
      addCopy || ordered,
      requestedRevision,
      ordered,
    );
  if (ordered) {
    if (!targetSlot || targetSlot.assigned_card_id || targetSlot.ordered_card_id)
      domainError('binder_slot_not_found');
    return placeCardWithNewCopy(db, ownerId, versionId, at, cardId, requestedRevision, true);
  }
  if (!addCopy)
    return setBinderEntryAssignment(db, ownerId, versionId, at, cardId, requestedRevision);
  return placeCardWithNewCopy(db, ownerId, versionId, at, cardId, requestedRevision);
}

// A failed assertion surfaces from D1 only as a generic SQL error, so the
// reason is read back from state after the batch has rolled back.
async function copyWouldExceedCap(
  db: D1Database,
  ownerId: string,
  cardId: string,
): Promise<boolean> {
  const current = await getCollectionState(db, ownerId, cardId);
  return (current?.quantity ?? 0) + 1 > 9999;
}

// Converts an empty pocket into an exact-card target for this printing and
// fills it in the same batch, so it's never possible to observe a slot that
// names this card as its target without also holding it (or vice versa).
async function placeCardIntoEmptySlot(
  db: D1Database,
  ownerId: string,
  versionId: string,
  at: BinderSlotLocation,
  cardId: string,
  addCopy: boolean,
  requestedRevision: number,
  ordered = false,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const page = await pageAt(db, versionId, at.page);
  validateLocation(version, at);
  await requireCard(db, ownerId, cardId);
  const now = nowSeconds();
  const emptySlotAssertion = db
    .prepare(
      `SELECT CASE WHEN EXISTS (
          SELECT 1 FROM binder_slots WHERE binder_page_id = ?1 AND row_index = ?2
            AND column_index = ?3 AND entry_kind = 'empty'
         ) THEN 1 ELSE json_extract('binder_slot_not_found', '$') END AS valid`,
    )
    .bind(page.id, at.row, at.column);
  const convertToExactCard = db
    .prepare(
      `UPDATE binder_slots SET entry_kind = 'exact-card', card_id = ?1, assigned_card_id = ?1
         WHERE binder_page_id = ?2 AND row_index = ?3 AND column_index = ?4 AND entry_kind = 'empty'`,
    )
    .bind(cardId, page.id, at.row, at.column);
  // additionalCopies is deliberately omitted even on the addCopy path: the
  // increment statement runs earlier in this same batch, so by the time this
  // assertion's live SELECT reads collection_cards.quantity it already
  // reflects the pending add - counting it a second time here would let one
  // more copy get assigned than the owner actually has.
  const mutationId = crypto.randomUUID();
  const statements = addCopy
    ? [
        quantityCapAssertion(db, ownerId, cardId, 1),
        incrementQuantityStatement(db, ownerId, cardId, 1, mutationId, now),
        appliedEventInsert(db, ownerId, cardId, mutationId, 1, 'add', now),
        emptySlotAssertion,
        assignmentQuantityAssertion(db, ownerId, version, page.id, at, cardId),
      ]
    : [emptySlotAssertion, assignmentQuantityAssertion(db, ownerId, version, page.id, at, cardId)];
  try {
    await runVersionBatch(db, ownerId, versionId, version.revision, false, [
      ...statements,
      convertToExactCard,
      ...(ordered ? [markOrderedStatement(db, cardId, page.id, at, now)] : []),
      ...revisionStatements(db, version, now),
    ]);
  } catch (error) {
    if (error instanceof BinderDomainError) throw error;
    if (addCopy && (await copyWouldExceedCap(db, ownerId, cardId)))
      throw new CollectionDomainError('collection_quantity_out_of_bounds');
    throw error;
  }
  return { ...(await mutationResult(db, ownerId, versionId, [at.page])), anchor: at };
}

// addCopy path: the quantity increment, its ledger row, and the slot
// assignment must land in the same D1 batch() as the binder revision check,
// or a mid-way failure would leave the quantity incremented with nothing
// placed. assignmentQuantityAssertion's additionalCopies option lets the
// additionalCopies is deliberately not used here: the increment above runs
// earlier in this same batch, so this assertion's live read of
// collection_cards.quantity already reflects the pending add.
async function placeCardWithNewCopy(
  db: D1Database,
  ownerId: string,
  versionId: string,
  at: BinderSlotLocation,
  cardId: string,
  requestedRevision: number,
  ordered = false,
): Promise<BinderMutationResult> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const page = await pageAt(db, versionId, at.page);
  validateLocation(version, at);
  await requireCard(db, ownerId, cardId);
  const now = nowSeconds();
  const mutationId = crypto.randomUUID();
  try {
    await runVersionBatch(db, ownerId, versionId, version.revision, false, [
      quantityCapAssertion(db, ownerId, cardId, 1),
      incrementQuantityStatement(db, ownerId, cardId, 1, mutationId, now),
      appliedEventInsert(db, ownerId, cardId, mutationId, 1, 'add', now),
      assignableSlotAssertion(db, page.id, at),
      assignmentQuantityAssertion(db, ownerId, version, page.id, at, cardId),
      assignmentUpdateStatement(db, cardId, page.id, at),
      ...(ordered ? [markOrderedStatement(db, cardId, page.id, at, now)] : []),
      ...revisionStatements(db, version, now),
    ]);
  } catch (error) {
    if (error instanceof BinderDomainError) throw error;
    if (await copyWouldExceedCap(db, ownerId, cardId))
      throw new CollectionDomainError('collection_quantity_out_of_bounds');
    throw error;
  }
  return { ...(await mutationResult(db, ownerId, versionId, [at.page])), anchor: at };
}

export interface InactiveBinderTargetRow {
  binderId: string;
  binderName: string;
  page: number;
  row: number;
  column: number;
  cardId: string;
  cardName: string;
  setName: string;
  number: string;
}

export async function listInactiveBinderTargets(
  db: D1Database,
  ownerId: string,
): Promise<InactiveBinderTargetRow[]> {
  const result = await db
    .prepare(
      `SELECT binder.id AS binder_id, binder.name AS binder_name, page.position,
        slot.row_index, slot.column_index, card.id AS card_id, card.name AS card_name,
        card.set_name, card.number
       FROM binder_slots slot
       JOIN binder_pages page ON page.id = slot.binder_page_id
       JOIN binder_versions version ON version.id = page.binder_version_id
       JOIN binders binder ON binder.id = version.binder_id
       JOIN catalogue_cards card ON card.id = COALESCE(slot.assigned_card_id, slot.card_id)
       WHERE binder.owner_id = ?1 AND card.is_active = 0
       ORDER BY binder.id, page.position, slot.row_index, slot.column_index`,
    )
    .bind(ownerId)
    .all<{
      binder_id: string;
      binder_name: string;
      position: number;
      row_index: number;
      column_index: number;
      card_id: string;
      card_name: string;
      set_name: string;
      number: string;
    }>();
  return result.results.map((row) => ({
    binderId: row.binder_id,
    binderName: row.binder_name,
    page: row.position,
    row: row.row_index,
    column: row.column_index,
    cardId: row.card_id,
    cardName: row.card_name,
    setName: row.set_name,
    number: row.number,
  }));
}

export interface OwnedTargetAssignment {
  /** Pockets that will be (or were) marked as holding an owned copy, in page order. */
  locations: BinderSlotLocation[];
}

/**
 * Marks exact-card pockets as holding a copy the owner already has, for pockets the old
 * "put in a binder" flow turned into an exact target without recording the copy as
 * placed. Only unassigned exact-card pockets are touched, in page order, and only while
 * the owner still has a loose copy of that card (owned minus copies already placed in an
 * active binder), so it never claims a copy that is already somewhere else. With
 * `apply: false` it only reports what it would do.
 */
export async function assignOwnedExactTargets(
  db: D1Database,
  ownerId: string,
  versionId: string,
  requestedRevision: number,
  apply: boolean,
): Promise<OwnedTargetAssignment> {
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const open = await db
    .prepare(
      `SELECT page.id AS page_id, page.position AS page_position, slot.row_index,
         slot.column_index, slot.card_id
       FROM binder_slots slot JOIN binder_pages page ON page.id = slot.binder_page_id
       WHERE page.binder_version_id = ?1 AND slot.entry_kind = 'exact-card'
         AND slot.card_id IS NOT NULL AND slot.assigned_card_id IS NULL AND slot.ordered_card_id IS NULL
       ORDER BY page.position, slot.row_index, slot.column_index`,
    )
    .bind(versionId)
    .all<{
      page_id: string;
      page_position: number;
      row_index: number;
      column_index: number;
      card_id: string;
    }>();
  if (open.results.length === 0) return { locations: [] };
  const cardIds = [...new Set(open.results.map((slot) => slot.card_id))];
  // Same scope the assignment assertion counts against: every active binder of this
  // owner, plus this version when it is a draft.
  const loose = await db
    .prepare(
      `SELECT owned.card_id, owned.quantity - (
         SELECT COUNT(*) FROM binder_slots placed
         JOIN binder_pages placed_page ON placed_page.id = placed.binder_page_id
         JOIN binder_versions placed_version ON placed_version.id = placed_page.binder_version_id
         JOIN binders placed_binder ON placed_binder.id = placed_version.binder_id
         WHERE placed_binder.owner_id = ?1 AND placed.assigned_card_id = owned.card_id
           AND (placed_version.id = ?2 OR placed_version.status = 'active')
       ) AS loose
       FROM collection_cards owned JOIN json_each(?3) wanted ON wanted.value = owned.card_id
       WHERE owned.owner_id = ?1`,
    )
    .bind(ownerId, versionId, JSON.stringify(cardIds))
    .all<{ card_id: string; loose: number }>();
  const remaining = new Map(loose.results.map((row) => [row.card_id, row.loose]));
  const chosen = open.results
    .filter((slot) => {
      const left = remaining.get(slot.card_id) ?? 0;
      if (left <= 0) return false;
      remaining.set(slot.card_id, left - 1);
      return true;
    })
    .map((slot) => ({
      slot,
      at: { page: slot.page_position, row: slot.row_index, column: slot.column_index },
    }));
  const locations = chosen.map(({ at }) => at);
  if (!apply || chosen.length === 0) return { locations };
  const now = nowSeconds();
  await runVersionBatch(db, ownerId, versionId, version.revision, false, [
    ...chosen.flatMap(({ slot, at }) => [
      assignmentUpdateStatement(db, slot.card_id, slot.page_id, at),
      // Checked after the update so the batch aborts if this copy would take the
      // placed count above what's owned (e.g. a copy placed elsewhere meanwhile).
      assignmentQuantityAssertion(db, ownerId, version, slot.page_id, at, slot.card_id),
    ]),
    ...revisionStatements(db, version, now),
  ]);
  return { locations };
}

const MAX_BLANK_PAGES_PER_INSERT = 20;

/**
 * Adds `count` blank pages so the first one sits at `beforePosition`, like sliding
 * empty pages into a physical binder: every page from that point on (with its cards,
 * reserved label and bookmarks, which all belong to the page) moves back by `count`
 * whole pages, and nothing reflows between pockets. One page is one page; a person
 * who wants both sides of a sleeve blank inserts two.
 */
export async function insertBlankBinderPages(
  db: D1Database,
  ownerId: string,
  versionId: string,
  beforePosition: number,
  count: number,
  requestedRevision: number,
): Promise<BinderMutationResult> {
  if (!Number.isInteger(count) || count < 1 || count > MAX_BLANK_PAGES_PER_INSERT)
    domainError('binder_page_order_invalid');
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  const pages = await listPageRows(db, versionId);
  if (!Number.isInteger(beforePosition) || beforePosition < 0 || beforePosition > pages.length)
    domainError('binder_page_not_found');
  const pageSize = version.rows * version.columns;
  const newPages = Array.from({ length: count }, (_value, index) => ({
    id: newId('page'),
    position: beforePosition + index,
  }));
  // Positions are unique per version, so later pages move out of the way in two
  // steps (far away, then back to their final place) inside the same batch.
  const parking = pages.length + count + 1;
  await runVersionBatch(db, ownerId, versionId, version.revision, false, [
    db
      .prepare(
        `UPDATE binder_pages SET position = position + ?1
         WHERE binder_version_id = ?2 AND position >= ?3`,
      )
      .bind(parking, versionId, beforePosition),
    db
      .prepare(
        `UPDATE binder_pages SET position = position - ?1 + ?2
         WHERE binder_version_id = ?3 AND position >= ?1`,
      )
      .bind(parking, count, versionId),
    db
      .prepare(
        `INSERT INTO binder_pages (id, binder_version_id, position)
         SELECT json_extract(value, '$.id'), ?1, CAST(json_extract(value, '$.position') AS INTEGER)
         FROM json_each(?2)`,
      )
      .bind(versionId, JSON.stringify(newPages)),
    db
      .prepare(
        `WITH RECURSIVE rows(value) AS (
           SELECT 0 UNION ALL SELECT value + 1 FROM rows WHERE value + 1 < ?2
         ), columns(value) AS (
           SELECT 0 UNION ALL SELECT value + 1 FROM columns WHERE value + 1 < ?3
         )
         INSERT INTO binder_slots (binder_page_id, row_index, column_index, card_id)
         SELECT json_extract(page.value, '$.id'), rows.value, columns.value, NULL
         FROM json_each(?1) page CROSS JOIN rows CROSS JOIN columns`,
      )
      .bind(JSON.stringify(newPages), version.rows, version.columns),
    db
      .prepare('UPDATE binder_versions SET capacity = capacity + ?1 WHERE id = ?2')
      .bind(count * pageSize, versionId),
    ...revisionStatements(db, version, nowSeconds()),
  ]);
  return mutationResult(db, ownerId, versionId, [beforePosition]);
}

/** Presentation only: no owned quantities, targets or activity events change. */
export async function setBinderSlotRotation(
  db: D1Database,
  ownerId: string,
  versionId: string,
  at: BinderSlotLocation,
  rotation: number,
  requestedRevision: number,
): Promise<BinderMutationResult> {
  const parsed = binderRotationSchema.safeParse(rotation);
  if (!parsed.success) domainError('binder_rotation_invalid');
  const version = await readVersion(db, ownerId, versionId);
  requireEditable(version);
  expectedRevision(version, requestedRevision);
  validateLocation(version, at);
  const page = await pageAt(db, versionId, at.page);
  const slot = await db
    .prepare(
      'SELECT card_id,assigned_card_id,ordered_card_id,rotation FROM binder_slots WHERE binder_page_id=?1 AND row_index=?2 AND column_index=?3',
    )
    .bind(page.id, at.row, at.column)
    .first<{
      card_id: string | null;
      assigned_card_id: string | null;
      ordered_card_id: string | null;
      rotation: number;
    }>();
  if (!slot) domainError('binder_slot_not_found');
  if (!slot.card_id && !slot.assigned_card_id && !slot.ordered_card_id)
    domainError('binder_rotation_unavailable');
  if (slot.rotation !== parsed.data)
    await runVersionBatch(db, ownerId, versionId, version.revision, false, [
      db
        .prepare(
          'UPDATE binder_slots SET rotation=?1 WHERE binder_page_id=?2 AND row_index=?3 AND column_index=?4',
        )
        .bind(parsed.data, page.id, at.row, at.column),
      ...revisionStatements(db, version, nowSeconds()),
    ]);
  return { ...(await mutationResult(db, ownerId, versionId, [at.page])), anchor: at };
}

import {
  type BinderLayout,
  type BinderPocketTarget,
  binderPocketTargetSchema,
  type BinderSlotLocation,
  formatDexNumber,
  pokemonDisplayName,
  FRAME_TYPES,
  type FrameType,
  NATIONAL_POKEDEX,
  type PeekColumns,
} from '@pokedex/shared';
import { ApiError, isAbortError } from '../../api/client';
import type { BinderPageView, BinderSlotView, ResolvedCard } from '../../api/queries/binders';
import type { CardFrameCard } from '../../cards/CardFrame';

export const BINDER_NAME_MAX = 120;
export const INSERT_SELECTION_CAP = 1025;

export const PAGE_FACES: ReadonlyArray<{
  kind: BinderLayout['kind'];
  label: string;
  rows: number;
  columns: number;
}> = [
  { kind: '2x2', label: '2 × 2', rows: 2, columns: 2 },
  { kind: '3x3', label: '3 × 3', rows: 3, columns: 3 },
  { kind: '4x3', label: '4 × 3', rows: 3, columns: 4 },
  { kind: 'top-loader', label: 'Top-loader', rows: 2, columns: 2 },
  { kind: 'custom', label: 'Custom', rows: 3, columns: 3 },
];

export function layoutFor(kind: BinderLayout['kind'], rows: number, columns: number): BinderLayout {
  if (kind === 'custom') return { kind, rows, columns };
  if (kind === '2x2') return { kind, rows: 2, columns: 2 };
  if (kind === '3x3') return { kind, rows: 3, columns: 3 };
  if (kind === '4x3') return { kind, rows: 3, columns: 4 };
  return { kind: 'top-loader', rows: 2, columns: 2 };
}

export function capacityDescription(capacity: number, face: number): string {
  if (!Number.isInteger(capacity)) return 'Enter a whole number of pockets.';
  if (capacity < 1) return 'Enter at least 1 pocket.';
  const pages = Math.ceil(capacity / face);
  const finalPage = capacity % face || face;
  const pageLabel = pages === 1 ? 'page face' : 'page faces';
  const pocketLabel = finalPage === 1 ? 'pocket' : 'pockets';
  const capacityLabel = capacity === 1 ? 'pocket' : 'pockets';
  const partial = finalPage < face ? ` The final page has ${finalPage} ${pocketLabel}.` : '';
  return `${capacity.toLocaleString('en-AU')} ${capacityLabel} in this binder across ${pages.toLocaleString('en-AU')} ${pageLabel}.${partial}`;
}

// ---------------------------------------------------------------------------
// Slot addressing. The URL carries `sel=<pageId>:<row>:<col>` (the worker's slotId
// shape), so a selection survives page reordering: it names the page, not a position.
// ---------------------------------------------------------------------------

export function slotIdOf(pageId: string, row: number, column: number): string {
  return `${pageId}:${row}:${column}`;
}

export function parseSlotId(
  slotId: string | undefined,
): { pageId: string; row: number; column: number } | null {
  if (!slotId) return null;
  const match = /^(.+):(\d{1,3}):(\d{1,3})$/u.exec(slotId);
  if (!match?.[1] || match[2] === undefined || match[3] === undefined) return null;
  return { pageId: match[1], row: Number(match[2]), column: Number(match[3]) };
}

export type PocketState = 'ordered' | 'placed' | 'reserved' | 'empty' | 'target';

export function pocketState(slot: BinderSlotView): PocketState {
  if (slot.orderedCardId) return 'ordered';
  if (slot.assignedCardId) return 'placed';
  if (slot.entryKind === 'reserved') return 'reserved';
  if (slot.entryKind === 'empty' || (!slot.entryKind && !slot.cardId)) return 'empty';
  return 'target';
}

export function isTarget(slot: BinderSlotView | null | undefined): boolean {
  return (
    slot?.entryKind === 'exact-card' ||
    slot?.entryKind === 'pokemon' ||
    slot?.entryKind === 'set' ||
    isGroupTarget(slot)
  );
}

export function pocketCopyTarget(slot: BinderSlotView): BinderPocketTarget | null {
  const kind = slot.entryKind ?? (slot.cardId ? 'exact-card' : 'empty');
  let target: unknown;
  switch (kind) {
    case 'empty':
      return null;
    case 'reserved':
      target = { kind, label: slot.label ?? null };
      break;
    case 'exact-card':
      target = { kind, cardId: slot.cardId };
      break;
    case 'pokemon':
      target = { kind, pokemonNumber: slot.pokemonNumber };
      break;
    case 'set':
      target = { kind, setId: slot.setId, setLanguage: slot.setLanguage };
      break;
    case 'illustrator':
    case 'trainer':
    case 'energy':
      target = { kind, key: slot.groupKey };
      break;
  }
  const result = binderPocketTargetSchema.safeParse(target);
  return result.success ? result.data : null;
}

export function placeText(at: BinderSlotLocation): string {
  return `page ${at.page + 1}, row ${at.row + 1}, pocket ${at.column + 1}`;
}

export type CardLookup = ReadonlyMap<string, ResolvedCard>;

/** A pocket that takes any card by one illustrator or of one trainer's Pokémon. */
export function isGroupTarget(slot: BinderSlotView | null | undefined): boolean {
  return (
    slot?.entryKind === 'illustrator' ||
    slot?.entryKind === 'trainer' ||
    slot?.entryKind === 'energy'
  );
}

/** The illustrator or trainer a group target takes cards from, by name. */
export function groupTargetName(slot: BinderSlotView): string {
  return slot.groupName ?? slot.groupKey ?? 'group';
}

/** The set a set target takes cards from, by name. */
export function setTargetName(slot: BinderSlotView): string {
  return slot.setName ?? slot.setId ?? 'set';
}

/** "#0025 Pikachu", the exact card's name, the reservation label, or "Empty pocket". */
export function pocketTitle(slot: BinderSlotView, cards: CardLookup): string {
  if (slot.assignedCardId || slot.orderedCardId) {
    const placed = cards.get(slot.assignedCardId ?? slot.orderedCardId ?? '');
    const dex = placed?.pokedexNumber ?? slot.pokemonNumber;
    if (placed)
      return dex
        ? `${formatDexNumber(dex)} ${pokemonDisplayName(placed.name)}`
        : pokemonDisplayName(placed.name);
  }
  if (slot.entryKind === 'reserved')
    return slot.label ? `Reserved: ${slot.label}` : 'Reserved sleeve';
  if (slot.entryKind === 'pokemon' && slot.pokemonNumber) {
    const pokemon = NATIONAL_POKEDEX[slot.pokemonNumber - 1];
    return pokemon
      ? `${formatDexNumber(pokemon.number)} ${pokemonDisplayName(pokemon.name)}`
      : `Pokémon #${slot.pokemonNumber}`;
  }
  if (slot.entryKind === 'set') return `Any card · ${setTargetName(slot)}`;
  if (isGroupTarget(slot)) return `Any card · ${groupTargetName(slot)}`;
  if (slot.entryKind === 'exact-card' && slot.cardId) {
    const card = cards.get(slot.cardId);
    if (!card) return 'Exact card target';
    return card.pokedexNumber
      ? `${formatDexNumber(card.pokedexNumber)} ${pokemonDisplayName(card.name)}`
      : pokemonDisplayName(card.name);
  }
  return 'Empty pocket';
}

export function pocketKindLabel(slot: BinderSlotView): string {
  if (slot.entryKind === 'pokemon') return 'Any printing of this Pokémon';
  if (slot.entryKind === 'set') return 'Any card from this set';
  if (slot.entryKind === 'illustrator') return 'Any card by this illustrator';
  if (slot.entryKind === 'trainer') return 'Any of this trainer’s Pokémon';
  if (slot.entryKind === 'energy') return 'Any card from this energy group';
  if (slot.entryKind === 'exact-card') return 'Exact card target';
  if (slot.entryKind === 'reserved') return 'Reserved sleeve';
  return 'Empty pocket';
}

export function pocketTargetDescription(slot: BinderSlotView, cards: CardLookup): string {
  if (slot.entryKind === 'exact-card' && slot.cardId) {
    const target = cards.get(slot.cardId);
    return target
      ? `${target.name} · ${target.setName} · ${target.number} · ${target.language.toUpperCase()}`
      : 'the exact card already targeted';
  }
  // A placed card's title hides the underlying target, which is what stays here.
  const title = pocketTitle({ ...slot, assignedCardId: null }, cards);
  return slot.entryKind === 'pokemon' ? `${title} (any printing)` : title;
}

export function placedStatus(slot: BinderSlotView, cards: CardLookup): string {
  if (slot.orderedCardId)
    return `Ordered: ${pokemonDisplayName(cards.get(slot.orderedCardId)?.name ?? 'incoming card')}`;
  if (slot.assignedCardId) {
    const placed = cards.get(slot.assignedCardId);
    return `Placed: ${placed ? pokemonDisplayName(placed.name) : 'owned copy'}`;
  }
  if (isTarget(slot)) return 'Nothing placed';
  if (slot.entryKind === 'reserved') return 'Reserved';
  return 'Empty';
}

export function bookmarkDefaultName(slot: BinderSlotView, cards: CardLookup): string {
  if (slot.entryKind === 'pokemon' && slot.pokemonNumber)
    return NATIONAL_POKEDEX[slot.pokemonNumber - 1]?.name ?? 'Pokémon';
  if (slot.entryKind === 'exact-card' && slot.cardId) return cards.get(slot.cardId)?.name ?? 'Card';
  if (slot.entryKind === 'set') return setTargetName(slot);
  if (isGroupTarget(slot)) return groupTargetName(slot);
  if (slot.entryKind === 'reserved') return slot.label ?? 'Reserved sleeve';
  return 'Empty';
}

export function pocketAriaLabel(
  slot: BinderSlotView,
  at: BinderSlotLocation,
  cards: CardLookup,
): string {
  return `${placeText(at)}: ${pocketTitle(slot, cards)}. ${placedStatus(slot, cards)}.`;
}

export function frameCardFrom(card: ResolvedCard): CardFrameCard {
  return {
    id: card.id,
    name: card.name,
    frameType: card.frameType ?? null,
    setCode: card.setCode ?? null,
    number: card.number,
    rarityKey: card.rarityKey ?? null,
    pokedexNumber: card.pokedexNumber ?? null,
    imageUrl: card.imageLowUrl,
    priceAud: card.price.amountAud,
  };
}

const ENERGY_FRAME: Record<string, FrameType> = { all: 'energy', special: 'special-energy' };

export function energyFrameType(value: string): FrameType | null {
  return ENERGY_FRAME[value] ?? FRAME_TYPES.find((type) => type === value) ?? null;
}

/** An unfilled group target (a set, illustrator, trainer or energy) drawn as the ANY
 * frame: an energy pocket takes its type's colour, the others the neutral frame. */
export function groupAnyFrameCard(slot: BinderSlotView): CardFrameCard {
  const energy = slot.entryKind === 'energy' ? (slot.groupKey ?? null) : null;
  return {
    id: `any:${slot.entryKind}:${slot.setId ?? slot.groupKey ?? ''}`,
    name: slot.entryKind === 'set' ? setTargetName(slot) : groupTargetName(slot),
    frameType: energy === null ? null : energyFrameType(energy),
    setCode:
      slot.entryKind === 'set'
        ? (slot.setCode ?? slot.setId ?? null)
        : slot.entryKind === 'illustrator'
          ? 'Artist'
          : slot.entryKind === 'trainer'
            ? 'Trainer'
            : null,
    number: null,
    rarityKey: null,
    pokedexNumber: null,
    imageUrl: null,
  };
}

/** An unfilled any-printing target: the species with no printing, drawn as the ANY frame. */
export function anyFrameCard(pokemonNumber: number): CardFrameCard {
  const pokemon = NATIONAL_POKEDEX[pokemonNumber - 1];
  return {
    id: `any:${pokemonNumber}`,
    name: pokemonDisplayName(pokemon?.name ?? `Pokémon #${pokemonNumber}`),
    frameType: null,
    setCode: null,
    number: null,
    rarityKey: null,
    pokedexNumber: pokemonNumber,
    imageUrl: null,
  };
}

export function cardIdsOnPages(pages: readonly BinderPageView[]): string[] {
  const ids = new Set<string>();
  for (const page of pages)
    for (const slot of page.slots) {
      if (slot.cardId) ids.add(slot.cardId);
      if (slot.assignedCardId) ids.add(slot.assignedCardId);
      if (slot.orderedCardId) ids.add(slot.orderedCardId);
    }
  return [...ids];
}

// ---------------------------------------------------------------------------
// Page track geometry. Pocket size is derived from the width available for art, never
// the other way round, so a card is never cropped or squished to fit a row.
// ---------------------------------------------------------------------------

export interface TrackGeometry {
  pocketWidth: number;
  gap: number;
  pad: number;
  spine: number;
  pageWidth: number;
  stride: number;
  /** Room for the previous page's peek, left of the current page. */
  offset: number;
  /** Room for the next page's peek, right of the current page. */
  offsetRight: number;
  viewportWidth: number;
}

export function trackGeometry(
  availableWidth: number,
  columns: number,
  peek: PeekColumns,
  neighbours: { before: boolean; after: boolean } = { before: true, after: true },
  maxPocket = 168,
): TrackGeometry {
  const compact = availableWidth < 600;
  const gap = compact ? 6 : 10;
  const pad = compact ? 8 : 14;
  const spine = peek ? (compact ? 10 : 28) : 0;
  // On a phone a whole neighbouring column would shrink every pocket to a thumbnail,
  // so only a slice of it shows: enough to see it's there and to drag a card onto it.
  const peekFraction = compact ? 0.35 : 1;
  const peekUnits = peek * peekFraction;
  // Pocket size assumes both neighbours, so it stays the same on the first and last
  // page and a page turn never resizes the cards.
  const pocketWidth = Math.max(
    40,
    Math.min(
      maxPocket,
      Math.floor(
        (availableWidth -
          (columns - 1) * gap -
          2 * pad -
          (peek ? 2 * (spine + pad) + 2 * peekUnits * gap : 0)) /
          (columns + 2 * peekUnits),
      ),
    ),
  );
  const pageWidth = columns * pocketWidth + (columns - 1) * gap + 2 * pad;
  const stride = pageWidth + spine;
  const peekWidth = peek ? Math.round(spine + pad + peekUnits * (pocketWidth + gap)) : 0;
  // A phone has no room to spare for a neighbour that doesn't exist: with no page
  // before (or after), that side draws nothing instead of an empty strip, and the
  // stage centres what's left. Desktop keeps both sides so its layout never shifts.
  const offset = peek && (!compact || neighbours.before) ? peekWidth : 0;
  const offsetRight = peek && (!compact || neighbours.after) ? peekWidth : 0;
  return {
    pocketWidth,
    gap,
    pad,
    spine,
    pageWidth,
    stride,
    offset,
    offsetRight,
    viewportWidth: pageWidth + offset + offsetRight,
  };
}

// ---------------------------------------------------------------------------
// Two-page spread. Page 1 sits alone on the right of the open binder (the left side is
// the inside cover), then pages 2-3, 4-5, and so on.
// ---------------------------------------------------------------------------

/** Below this pocket width a spread's cards are too small to read, so the track stays
 * on a single page instead. */
export const SPREAD_MIN_POCKET = 108;

/** Gap between the two pages of a spread, where the binding runs. */
const SPREAD_BINDING = 8;

export function spreadOf(index: number): number {
  return index <= 0 ? 0 : Math.ceil(index / 2);
}

export function spreadPages(spread: number, pageCount: number): number[] {
  const pages = spread <= 0 ? [0] : [2 * spread - 1, 2 * spread];
  return pages.filter((index) => index < pageCount);
}

/** First page of the spread a turn of `delta` spreads from `index` lands on, or null at
 * either end of the binder. */
export function spreadTurnTarget(index: number, delta: number, pageCount: number): number | null {
  const spread = spreadOf(index) + delta;
  if (spread < 0) return null;
  return spreadPages(spread, pageCount)[0] ?? null;
}

export interface SpreadGeometry extends TrackGeometry {
  /** Gap between the two pages, where the binding runs. */
  binding: number;
  /** Distance between the left edges of two neighbouring spreads. */
  spreadStride: number;
  /** Left edge of a page in the track: page 1 takes the right slot of the first spread,
   * after that odd indexes are left pages and even indexes right pages. */
  pageLeft: (index: number) => number;
}

export function spreadGeometry(
  availableWidth: number,
  columns: number,
  requestedPeek: PeekColumns,
  maxPocket = 168,
): SpreadGeometry {
  // A page can't show more neighbouring columns than it has.
  const peek = Math.min(requestedPeek, columns);
  const gap = 10;
  const pad = 14;
  const spine = peek ? 28 : 0;
  const binding = SPREAD_BINDING;
  // Two pages and a peek slice each side share the width, so the pocket size is the
  // same on every spread, including the first and last.
  const pocketWidth = Math.max(
    40,
    Math.min(
      maxPocket,
      Math.floor(
        (availableWidth -
          2 * ((columns - 1) * gap + 2 * pad) -
          binding -
          (peek ? 2 * (spine + pad) + 2 * peek * gap : 0)) /
          (2 * columns + 2 * peek),
      ),
    ),
  );
  const pageWidth = columns * pocketWidth + (columns - 1) * gap + 2 * pad;
  const peekWidth = peek ? Math.round(spine + pad + peek * (pocketWidth + gap)) : 0;
  const spreadStride = 2 * pageWidth + binding + spine;
  return {
    pocketWidth,
    gap,
    pad,
    spine,
    pageWidth,
    stride: pageWidth + spine,
    offset: peekWidth,
    offsetRight: peekWidth,
    viewportWidth: 2 * pageWidth + binding + 2 * peekWidth,
    binding,
    spreadStride,
    pageLeft: (index) => {
      const base = spreadOf(index) * spreadStride;
      return index % 2 === 1 ? base : base + pageWidth + binding;
    },
  };
}

// ---------------------------------------------------------------------------
// Conflicts: what changed between the page we had and the page the server now has.
// ---------------------------------------------------------------------------

export function changedPockets(
  before: BinderPageView | undefined,
  after: BinderPageView | undefined,
): Array<{ row: number; column: number }> {
  if (!before || !after) return [];
  const key = (slot: BinderSlotView) =>
    [
      slot.entryKind,
      slot.cardId,
      slot.pokemonNumber,
      slot.setLanguage,
      slot.setId,
      slot.groupKey,
      slot.assignedCardId,
      slot.label,
    ].join('|');
  const previous = new Map(before.slots.map((slot) => [`${slot.row}:${slot.column}`, key(slot)]));
  return after.slots
    .filter((slot) => previous.get(`${slot.row}:${slot.column}`) !== key(slot))
    .map((slot) => ({ row: slot.row, column: slot.column }));
}

const ERROR_MESSAGES: Record<string, string> = {
  binder_page_contains_targets:
    'Move or remove the entries on this page before reserving it. No sleeves were changed.',
  binder_shift_page_break:
    'The page break keeps these targets in place. Remove the page break or shift by a whole page.',
  binder_not_found:
    'This binder is no longer available or its name changed. Reopen the binder and try again.',
  binder_shift_occupied: 'The sleeves before this target must be empty to shift backward.',
  binder_revision_conflict: 'This binder changed elsewhere. The latest pages have been reloaded.',
  binder_paste_no_space:
    'The copied cards do not fit before the next reserved page or the end of this section. Choose another pocket, fewer cards, or grow the binder.',
  binder_paste_confirmation_required: 'Confirm replacement of the occupied targets before pasting.',
  binder_bookmark_reserved_page: 'Use Manage page to change a reserved-page bookmark.',
  binder_order_active_only: 'Order status can only be changed in the active binder.',
  binder_order_not_found: 'This order changed elsewhere. Reload and try again.',
  binder_order_cancel_copy_unavailable:
    'The copy tied to this order is no longer free to remove. Check your placements, or cancel from the binder pocket to keep your current quantity.',
  binder_order_copy_unavailable:
    'The owned copy for this order is no longer available. Add a copy or unplace it elsewhere, then mark received.',
  binder_assignment_quantity_exceeded:
    'You have no free copy of this card: none owned, or every copy is already placed. Use Find cards to add a copy and place it.',
  binder_rotation_invalid: 'Choose a rotation of 0°, 90°, 180° or 270°.',
  binder_rotation_unavailable: 'Choose a card printing before rotating its display.',
  binder_assignment_incompatible: 'That copy does not fit this target.',
  binder_set_not_found: 'That set is no longer in the catalogue. Choose another set.',
  binder_page_no_empty_pockets: 'This page has no empty pockets left to reserve.',
  binder_group_not_found: 'No cards in the catalogue belong to that group. Choose another.',
  binder_version_not_draft: 'Only a draft can be discarded. The active binder was not changed.',
  binder_version_not_found:
    'That version of the binder no longer exists. Open the binder again from the library.',
  binder_version_archived:
    'This archived binder version is read-only. Open the current binder to continue editing.',
  binder_last_page: 'A binder must keep at least one page.',
  binder_page_limit_reached: 'This binder has reached its page limit.',
  binder_shrink_occupied:
    'Pockets past the new capacity still hold targets. Move or remove them first; nothing was changed.',
  binder_capacity_exceeded: 'This needs more pockets than the binder has.',
  binder_reserved_page_not_empty: 'Empty this reserved page before unreserving it.',
  reserved_page_full:
    'There is not enough room on this reserved page. Choose fewer targets or free a pocket on this page.',
  collection_revision_conflict:
    'This card changed elsewhere. Refresh the owned count and try again.',
  rate_limited: 'Too many attempts were made. Wait a moment, then try again.',
  invalid_response: 'The server returned an unreadable response. Try again.',
  internal_error: 'The server could not complete the request. Try again.',
};

export function binderErrorMessage(error: unknown): string {
  if (isAbortError(error)) return '';
  if (!(error instanceof ApiError)) return 'The request could not be completed. Try again.';
  const base = ERROR_MESSAGES[error.code] ?? 'The request could not be completed. Try again.';
  const retry = error.retryAfterSeconds ? ` Try again in ${error.retryAfterSeconds} seconds.` : '';
  return `${base}${retry}`;
}

export function isRevisionConflict(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'binder_revision_conflict';
}

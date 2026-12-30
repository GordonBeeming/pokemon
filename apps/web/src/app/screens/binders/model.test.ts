import { describe, expect, it } from 'vitest';
import { cardIdSchema } from '@pokedex/shared';
import type { BinderPageView, BinderSlotView, ResolvedCard } from '../../api/queries/binders';
import {
  capacityDescription,
  changedPockets,
  parseSlotId,
  pocketState,
  pocketCopyTarget,
  pocketTargetDescription,
  pocketTitle,
  slotIdOf,
  SPREAD_MIN_POCKET,
  spreadGeometry,
  spreadOf,
  spreadPages,
  spreadTurnTarget,
  trackGeometry,
} from './model';

describe('slot ids', () => {
  it('round-trips the worker slotId shape, page ids containing colons included', () => {
    expect(parseSlotId(slotIdOf('page_abc', 2, 3))).toEqual({
      pageId: 'page_abc',
      row: 2,
      column: 3,
    });
    expect(parseSlotId('weird:page:1:0')).toEqual({ pageId: 'weird:page', row: 1, column: 0 });
  });

  it('drops nonsense instead of throwing', () => {
    expect(parseSlotId('nonsense')).toBeNull();
    expect(parseSlotId('page:x:1')).toBeNull();
    expect(parseSlotId(undefined)).toBeNull();
  });
});

describe('capacityDescription', () => {
  it('describes full and partial final pages', () => {
    expect(capacityDescription(18, 9)).toBe('18 pockets in this binder across 2 page faces.');
    expect(capacityDescription(20, 9)).toBe(
      '20 pockets in this binder across 3 page faces. The final page has 2 pockets.',
    );
    expect(capacityDescription(0, 9)).toBe('Enter at least 1 pocket.');
    expect(capacityDescription(1.5, 9)).toBe('Enter a whole number of pockets.');
  });
});

describe('pocket labels', () => {
  const base = { pageId: 'p', row: 0, column: 0, cardId: null, label: null, assignedCardId: null };
  it('describes the original set rather than the card placed there', () => {
    const placed: ResolvedCard = {
      id: cardIdSchema.parse('placed'),
      name: 'Charizard',
      language: 'en',
      category: 'pokemon',
      setId: '30th',
      setName: '30th Celebration',
      number: '2',
      imageLowUrl: null,
      imageHighUrl: null,
      collection: null,
      price: {
        amountAud: null,
        nativeAmount: null,
        nativeCurrency: null,
        source: null,
        sourceCapturedAt: null,
        fxDate: null,
      },
    };
    const slot = {
      ...base,
      entryKind: 'set' as const,
      pokemonNumber: null,
      setId: '30th',
      setName: '30th Celebration',
      assignedCardId: 'placed',
    };
    const cards = new Map([['placed', placed]]);
    expect(pocketTitle(slot, cards)).toBe('Charizard');
    expect(pocketTargetDescription(slot, cards)).toBe('Any card · 30th Celebration');
    expect(
      pocketTargetDescription({ ...slot, entryKind: 'pokemon', pokemonNumber: 25 }, cards),
    ).toBe('#025 Pikachu (any printing)');
    expect(
      pocketTargetDescription({ ...slot, entryKind: 'exact-card', cardId: 'placed' }, cards),
    ).toBe('Charizard · 30th Celebration · 2 · EN');
  });
  it('names an any-printing target by number and species', () => {
    const slot = { ...base, entryKind: 'pokemon' as const, pokemonNumber: 25 };
    expect(pocketTitle(slot, new Map())).toBe('#025 Pikachu');
    expect(pocketState(slot)).toBe('target');
  });
  it('treats a placed copy as placed whatever the target', () => {
    expect(
      pocketState({ ...base, entryKind: 'pokemon', pokemonNumber: 1, assignedCardId: 'c' }),
    ).toBe('placed');
  });
  it('labels reserved and empty sleeves in words', () => {
    expect(pocketTitle({ ...base, entryKind: 'reserved', label: 'Promos' }, new Map())).toBe(
      'Reserved: Promos',
    );
    expect(pocketTitle({ ...base, entryKind: 'empty' }, new Map())).toBe('Empty pocket');
  });
});

describe('changedPockets', () => {
  const page = (kinds: Array<'empty' | 'pokemon'>): BinderPageView => ({
    id: 'p',
    position: 0,
    slots: kinds.map((entryKind, index) => ({
      pageId: 'p',
      row: 0,
      column: index,
      cardId: null,
      entryKind,
      pokemonNumber: entryKind === 'pokemon' ? index + 1 : null,
    })),
  });
  it('lists exactly the pockets that differ', () => {
    expect(changedPockets(page(['pokemon', 'empty']), page(['pokemon', 'pokemon']))).toEqual([
      { row: 0, column: 1 },
    ]);
    expect(changedPockets(page(['empty']), page(['empty']))).toEqual([]);
  });
});

describe('trackGeometry', () => {
  it('fits the page and its peek columns inside the available width', () => {
    for (const width of [390, 1100, 1600])
      for (const peek of [0, 1, 2] as const) {
        const geometry = trackGeometry(width, 4, peek);
        expect(geometry.viewportWidth).toBeLessThanOrEqual(width);
        expect(geometry.pocketWidth).toBeGreaterThanOrEqual(40);
      }
  });

  it('on a phone, peeks an equal slice each side, and nothing on a side with no page', () => {
    for (const peek of [1, 2] as const) {
      const middle = trackGeometry(358, 4, peek);
      expect(middle.offset).toBe(middle.offsetRight);
      expect(middle.offset).toBeGreaterThan(0);
      expect(middle.viewportWidth).toBeLessThanOrEqual(358);

      const first = trackGeometry(358, 4, peek, { before: false, after: true });
      expect(first.offset).toBe(0);
      expect(first.offsetRight).toBe(middle.offsetRight);
      // Same pocket size on every page, so a page turn never resizes the cards.
      expect(first.pocketWidth).toBe(middle.pocketWidth);
    }
    const desktop = trackGeometry(1100, 4, 1, { before: false, after: true });
    expect(desktop.offset).toBe(desktop.offsetRight);
  });
});

describe('spread helpers', () => {
  it('puts page 1 alone, then pairs 2-3, 4-5', () => {
    expect([0, 1, 2, 3, 4, 5].map(spreadOf)).toEqual([0, 1, 1, 2, 2, 3]);
    expect(spreadPages(0, 10)).toEqual([0]);
    expect(spreadPages(1, 10)).toEqual([1, 2]);
    expect(spreadPages(2, 10)).toEqual([3, 4]);
  });

  it('leaves the last spread with one page when the count is even', () => {
    expect(spreadPages(2, 4)).toEqual([3]);
    expect(spreadPages(2, 5)).toEqual([3, 4]);
    expect(spreadPages(3, 5)).toEqual([]);
  });

  it('turns to the first page of the neighbouring spread, and stops at the ends', () => {
    expect(spreadTurnTarget(0, 1, 10)).toBe(1);
    expect(spreadTurnTarget(1, 1, 10)).toBe(3);
    expect(spreadTurnTarget(2, 1, 10)).toBe(3);
    expect(spreadTurnTarget(4, -1, 10)).toBe(1);
    expect(spreadTurnTarget(1, -1, 10)).toBe(0);
    expect(spreadTurnTarget(0, -1, 10)).toBeNull();
    expect(spreadTurnTarget(9, 1, 10)).toBeNull();
    expect(spreadTurnTarget(8, 1, 10)).toBe(9);
    expect(spreadTurnTarget(0, 1, 1)).toBeNull();
  });
});

describe('spreadGeometry', () => {
  it('fits both pages and the peek slices inside the available width', () => {
    for (const width of [900, 1400, 1700, 2400])
      for (const columns of [3, 4])
        for (const peek of [0, 1, 2] as const) {
          const geometry = spreadGeometry(width, columns, peek);
          expect(geometry.viewportWidth).toBeLessThanOrEqual(width);
          expect(geometry.offset).toBe(geometry.offsetRight);
        }
  });

  it('puts page 1 on the right and pairs odd-left, even-right after it', () => {
    const g = spreadGeometry(1700, 3, 1);
    expect(g.pageLeft(0)).toBe(g.pageWidth + g.binding);
    expect(g.pageLeft(1)).toBe(g.spreadStride);
    expect(g.pageLeft(2)).toBe(g.spreadStride + g.pageWidth + g.binding);
    expect(g.pageLeft(3)).toBe(2 * g.spreadStride);
    // The previous spread's right page ends one spine before the next spread starts, as
    // single pages do, so the peek shows the same outer column.
    expect(g.pageLeft(2) + g.pageWidth + g.spine).toBe(g.pageLeft(3));
  });

  it('draws the outer column of each neighbouring spread in the peek slices', () => {
    const g = spreadGeometry(1700, 3, 1);
    const shown = g.offset - g.spine;
    expect(shown).toBe(g.pad + g.pocketWidth + g.gap);
  });

  it('never peeks more columns than a page has', () => {
    const narrow = spreadGeometry(1700, 1, 2);
    const one = spreadGeometry(1700, 1, 1);
    expect(narrow.offset).toBe(one.offset);
    expect(narrow.pocketWidth).toBe(one.pocketWidth);
    expect(narrow.offset - narrow.spine).toBe(narrow.pad + narrow.pocketWidth + narrow.gap);
  });

  it('reaches the readable threshold at about 1050px of room, not before', () => {
    expect(spreadGeometry(1000, 3, 1).pocketWidth).toBeLessThan(SPREAD_MIN_POCKET);
    expect(spreadGeometry(1100, 3, 1).pocketWidth).toBeGreaterThanOrEqual(SPREAD_MIN_POCKET);
    expect(spreadGeometry(1100, 4, 1).pocketWidth).toBeLessThan(SPREAD_MIN_POCKET);
  });
});

it.each([
  [
    { entryKind: 'exact-card', cardId: 'print-1' },
    { kind: 'exact-card', cardId: 'print-1' },
  ],
  [
    { entryKind: 'pokemon', pokemonNumber: 7 },
    { kind: 'pokemon', pokemonNumber: 7 },
  ],
  [
    { entryKind: 'set', setId: 'base', setLanguage: 'ja' },
    { kind: 'set', setId: 'base', setLanguage: 'ja' },
  ],
  [
    { entryKind: 'illustrator', groupKey: 'tayu' },
    { kind: 'illustrator', key: 'tayu' },
  ],
  [
    { entryKind: 'trainer', groupKey: 'brock' },
    { kind: 'trainer', key: 'brock' },
  ],
  [
    { entryKind: 'energy', groupKey: 'special' },
    { kind: 'energy', key: 'special' },
  ],
  [
    { entryKind: 'reserved', label: 'Promos' },
    { kind: 'reserved', label: 'Promos' },
  ],
] satisfies Array<[Partial<BinderSlotView>, Record<string, unknown>]>)(
  'copies only the target fields for %o',
  (slot, target) => {
    expect(
      pocketCopyTarget({
        pageId: 'page-1',
        row: 0,
        column: 0,
        cardId: null,
        assignedCardId: 'placed-card',
        orderedCardId: 'ordered-card',
        startsNewPage: true,
        rotation: 90,
        ...slot,
      }),
    ).toEqual(target.kind === 'reserved' ? target : { ...target, startsNewPage: false });
  },
);

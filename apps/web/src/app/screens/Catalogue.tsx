import { useSearchDraft } from '../ui/useSearchDraft';
import { uniqueItems } from '../api/infinite-data';
import {
  artistKey,
  energyGroupName,
  TRAINER_CHARACTERS,
  NATIONAL_POKEDEX,
  RARITY_LABELS,
  type FrameType,
  type RarityKey,
} from '@pokedex/shared';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { flushSync } from 'react-dom';
import { useCatalogueSearch } from '../api/queries/catalogue';
import { useIllustrators, useSetIllustratorFavorite } from '../api/queries/illustrators';
import { useSetTrainerFavorite, useTrainers } from '../api/queries/trainers';
import { recentlyDiscoveredSpecies, useDiscoverSpecies } from '../api/queries/pokedex';
import { useSets } from '../api/queries/sets';
import {
  catalogueSearch,
  illustratorsSearch,
  trainersSearch,
  pokedexSearch,
  type CatalogueOwnedFilter,
  type CatalogueSearch,
} from '../routes/search-params';
import { FilterChips, type FilterChipItem } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { Icon } from '../ui/icons';
import { isPlainLinkClick } from '../ui/link-click';
import { MenuButton, MenuItem } from '../ui/MenuButton';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Sheet } from '../ui/Sheet';
import { SidePanel } from '../ui/SidePanel';
import { SummaryDoneButton, SummaryPill } from '../ui/SummaryPill';
import { useToast } from '../ui/Toast';
import { BulkAddToBinder } from './catalogue/BulkAddToBinder';
import { CatalogueGallery } from './catalogue/CatalogueGallery';
import { CopyMenu } from './catalogue/CopyMenu';
import { FiltersPanel, FRAME_TYPE_LABELS } from './catalogue/FiltersPanel';
import { InfiniteLoader } from '../ui/InfiniteLoader';
import { useIsDesktop } from './catalogue/useIsDesktop';
import { CardInspector } from './card/CardInspector';
import './catalogue/catalogue.css';

// The single canonical "no filters at all" state, derived from the schema's own
// defaults rather than duplicated here, so it never drifts from search-params.ts.
const BLANK_SEARCH = catalogueSearch.parse({});
const BLANK_POKEDEX_SEARCH = pokedexSearch.parse({});
const BLANK_ILLUSTRATORS_SEARCH = illustratorsSearch.parse({});
const BLANK_TRAINERS_SEARCH = trainersSearch.parse({});

function equalSearchFields(left: Pick<CatalogueSearch, 'q' | 'number'>, right: typeof left) {
  return left.q === right.q && left.number.trim() === right.number.trim();
}

export function Catalogue({ search }: { search: CatalogueSearch }): ReactElement {
  const navigate = useNavigate({ from: '/catalogue' });
  const query = useCatalogueSearch(search);
  const setsFacet = useSets();
  const isDesktop = useIsDesktop();
  // Phones open straight to the cards; search, filters and the copy/bulk tools sit
  // behind one summary pill until it's tapped.
  const [phoneControlsOpen, setPhoneControlsOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [rareAction, setRareAction] = useState<'bulk-add' | null>(null);
  const discover = useDiscoverSpecies();
  const galleryRef = useRef<HTMLDivElement>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [dirtyInspector, setDirtyInspector] = useState(false);
  const toast = useToast();

  const updateSearch = useCallback(
    (patch: Partial<CatalogueSearch>, resetPage = true, replace = false) => {
      void navigate({
        search: (prev) => ({ ...prev, ...patch, page: resetPage ? 1 : (patch.page ?? prev.page) }),
        resetScroll: !('card' in patch) && !replace,
        replace,
      });
    },
    [navigate],
  );

  const searchFields = useMemo(
    () => ({ q: search.q, number: search.number }),
    [search.q, search.number],
  );
  const { draft, setDraft, submit, reset } = useSearchDraft(
    searchFields,
    (fields) => {
      if (!equalSearchFields(fields, searchFields)) {
        updateSearch({ q: fields.q, number: fields.number.trim() }, true, true);
      }
    },
    equalSearchFields,
  );

  const searchEditing = !equalSearchFields(draft, searchFields);

  const speciesEntry = search.dex
    ? NATIONAL_POKEDEX.find((entry) => entry.number === search.dex)
    : undefined;
  const discoveredNumber = useRef<number | undefined>(undefined);
  const discoverMutate = discover.mutate;
  // Only the species number decides whether a fresh discovery request is needed —
  // discoverMutate is stable across renders (react-query memoises mutate), so this
  // fires once per newly opened species, not on every render.
  useEffect(() => {
    if (!speciesEntry || discoveredNumber.current === speciesEntry.number) return;
    discoveredNumber.current = speciesEntry.number;
    if (recentlyDiscoveredSpecies(speciesEntry.number)) return;
    discoverMutate({ number: speciesEntry.number, name: speciesEntry.name });
  }, [speciesEntry, discoverMutate]);

  const cards = query.data?.cards ?? [];
  const total = query.data?.total ?? 0;
  const busy = query.isLoading || (query.isFetching && !query.isFetchingNextPage);
  // A new filter has its own cache entry; appended chunks keep the existing cards visible.
  const galleryLoading = query.isLoading || query.isPlaceholderData;
  // An illustrator's gallery: arrived from their tile or a card's artist link, with
  // nothing else narrowing it, so it gets their name as the title and their star.
  const artistGallery = Boolean(search.artist) && !speciesEntry && search.set.length === 0;
  const illustrators = useIllustrators({ enabled: artistGallery });
  const setFavorite = useSetIllustratorFavorite();
  const galleryArtist = artistGallery
    ? illustrators.data?.find((entry) => artistKey(entry.name) === artistKey(search.artist ?? ''))
    : undefined;
  // A trainer's Pokémon, the same way: their name as the title and their star.
  const trainerGallery =
    Boolean(search.trainer) && !speciesEntry && search.set.length === 0 && !search.artist;
  const trainers = useTrainers({ enabled: Boolean(search.trainer) });
  const setTrainerFavorite = useSetTrainerFavorite();
  const galleryTrainer = search.trainer
    ? trainers.data?.find((entry) => entry.key === search.trainer)
    : undefined;
  const character = TRAINER_CHARACTERS.find((t) => t.key === search.character);
  const energyLabel = search.energy ? energyGroupName(search.energy) : undefined;
  const contextual =
    Boolean(energyLabel) ||
    Boolean(character) ||
    Boolean(speciesEntry) ||
    search.set.length === 1 ||
    artistGallery ||
    trainerGallery;
  const contextSetName = search.set.length === 1 ? cards[0]?.setName : undefined;

  function togglePhoneControls(): void {
    if (phoneControlsOpen) {
      setPhoneControlsOpen(false);
      return;
    }

    // iOS Safari needs focus during the tap to open its software keyboard.
    flushSync(() => setPhoneControlsOpen(true));
    searchInputRef.current?.focus();
  }

  function openCard(cardId: string): void {
    updateSearch({ card: cardId }, false);
  }

  // FEATURES.md: "a failed autosave keeps the inspector open and blocks leaving
  // until the draft saves or the user retries" — Escape, the backdrop, and the
  // chevrons all funnel through here rather than each re-implementing the guard.
  function requestCloseCard(): void {
    if (dirtyInspector) {
      toast(
        'error',
        'Notes are still saving. Wait a moment, or fix the save error, then try again.',
      );
      return;
    }
    updateSearch({ card: undefined }, false);
  }

  const selectedIndex = search.card ? cards.findIndex((card) => card.id === search.card) : -1;
  const preloadedArt = useRef<Map<string, HTMLImageElement>>(new Map());
  // Preloads the open card's immediate neighbours' high-res art so pressing
  // Next/Previous never shows a load flash — bounded the same way the old app's
  // did (evict the oldest once the cache grows past a handful of images).
  useEffect(() => {
    if (selectedIndex < 0 || cards.length < 2) return;
    for (const offset of [-1, 1]) {
      const neighbour = cards[(selectedIndex + offset + cards.length) % cards.length];
      const source = neighbour?.imageHighUrl;
      if (!source || preloadedArt.current.has(source)) continue;
      const image = new Image();
      image.decoding = 'async';
      image.src = source;
      preloadedArt.current.set(source, image);
    }
    while (preloadedArt.current.size > 6) {
      const oldest = preloadedArt.current.keys().next().value;
      if (typeof oldest !== 'string') break;
      preloadedArt.current.delete(oldest);
    }
  }, [cards, selectedIndex]);

  const cardNavigationAlive = useRef(true);
  useEffect(() => {
    cardNavigationAlive.current = true;
    return () => {
      cardNavigationAlive.current = false;
    };
  }, []);
  const activeCard = useRef(search.card);
  activeCard.current = search.card;
  function moveCard(delta: 1 | -1): void {
    if (cards.length === 0 || selectedIndex < 0 || query.isFetchingNextPage) return;
    if (dirtyInspector) {
      toast(
        'error',
        'Notes are still saving. Wait a moment, or fix the save error, then try again.',
      );
      return;
    }
    if (delta === 1 && selectedIndex === cards.length - 1 && query.hasNextPage) {
      const requestedCard = search.card;
      void query.fetchNextPage({ cancelRefetch: false }).then((result) => {
        if (!cardNavigationAlive.current || activeCard.current !== requestedCard) return;
        const expanded = uniqueItems(
          result.data?.pages.flatMap((page) => page.cards) ?? [],
          (card) => card.id,
        );
        const index = expanded.findIndex((card) => card.id === requestedCard);
        const next = index >= 0 ? expanded[index + 1] : undefined;
        if (next) openCard(next.id);
      });
      return;
    }
    const nextIndex = (Math.max(0, selectedIndex) + delta + cards.length) % cards.length;
    const next = cards[nextIndex];
    if (next) openCard(next.id);
  }

  // Listens on the window rather than the overlay's own element: the panel focuses its
  // Close button on open, which sits outside the chrome, so an element-level handler
  // missed the first arrow press after opening a card.
  const moveCardRef = useRef(moveCard);
  moveCardRef.current = moveCard;
  const cardOpen = Boolean(search.card);
  useEffect(() => {
    if (!cardOpen) return undefined;
    function onKeyDown(event: globalThis.KeyboardEvent): void {
      const target = event.target;
      const editing =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable);
      if (editing || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        moveCardRef.current(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        moveCardRef.current(1);
      }
    }
    globalThis.addEventListener('keydown', onKeyDown);
    return () => globalThis.removeEventListener('keydown', onKeyDown);
  }, [cardOpen]);

  const activeChips: FilterChipItem[] = [
    ...search.type.map((type) => ({
      key: `type:${type}`,
      label: `Type: ${FRAME_TYPE_LABELS[type as FrameType] ?? type}`,
    })),
    ...search.rarity.map((rarity) => ({
      key: `rarity:${rarity}`,
      label: `Rarity: ${RARITY_LABELS[rarity as RarityKey] ?? rarity}`,
    })),
    ...search.set.map((setId) => ({
      key: `set:${setId}`,
      label: `Set: ${setsFacet.data?.find((set) => set.setId === setId)?.setName ?? setId}`,
    })),
    ...(search.region ? [{ key: 'region', label: `Region: ${search.region}` }] : []),
    ...(energyLabel ? [{ key: 'energy', label: energyLabel }] : []),
    ...(search.artist
      ? [{ key: 'artist', label: search.artist, icon: 'illustrator' as const }]
      : []),
    ...(search.character
      ? [{ key: 'character', label: character?.name ?? search.character, icon: 'people' as const }]
      : []),
    ...(search.trainer
      ? [
          {
            key: 'trainer',
            label: galleryTrainer?.name ?? search.trainer,
            icon: 'people' as const,
          },
        ]
      : []),
  ];
  const activeFilterCount = activeChips.length;
  // Named filters are displayed separately in the phone summary.
  const countedFilters =
    search.type.length + search.rarity.length + search.set.length + (search.region ? 1 : 0);
  const phoneSummary = [
    search.q
      ? `“${search.q}”`
      : search.artist || search.number || energyLabel
        ? null
        : 'Search cards',
    search.number ? `No. ${search.number}` : null,
    search.artist ?? null,
    energyLabel,
    search.trainer ? (galleryTrainer?.name ?? search.trainer) : null,
    character?.name ?? null,
    search.owned === 'owned' ? 'Owned' : search.owned === 'missing' ? 'Missing' : null,
    countedFilters > 0 ? `${countedFilters} filter${countedFilters === 1 ? '' : 's'}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  function removeChip(key: string): void {
    if (key === 'region') return updateSearch({ region: undefined });
    if (key === 'energy') return updateSearch({ energy: undefined });
    if (key === 'artist') return updateSearch({ artist: undefined });
    if (key === 'trainer') return updateSearch({ trainer: undefined });
    if (key === 'character') return updateSearch({ character: undefined });
    const [kind, value] = key.split(':');
    if (kind === 'type') updateSearch({ type: search.type.filter((item) => item !== value) });
    else if (kind === 'rarity')
      updateSearch({ rarity: search.rarity.filter((item) => item !== value) });
    else if (kind === 'set') updateSearch({ set: search.set.filter((item) => item !== value) });
  }

  const filtersPanel = <FiltersPanel filters={search} onChange={(patch) => updateSearch(patch)} />;

  return (
    <div className="catalogue-screen">
      <header className="page-heading">
        <div>
          {speciesEntry ? (
            <Link className="text-button back-link" to="/pokedex" search={BLANK_POKEDEX_SEARCH}>
              Back to National Pokédex
            </Link>
          ) : search.set.length === 1 ? (
            <Link className="text-button back-link" to="/sets">
              Back to Sets
            </Link>
          ) : artistGallery ? (
            <Link
              className="text-button back-link"
              to="/illustrators"
              search={BLANK_ILLUSTRATORS_SEARCH}
            >
              Back to Illustrators
            </Link>
          ) : trainerGallery ? (
            <Link className="text-button back-link" to="/trainers" search={BLANK_TRAINERS_SEARCH}>
              Back to Trainers
            </Link>
          ) : null}
          {contextual ? (
            <Link
              className="text-button back-link"
              to="/catalogue"
              search={BLANK_SEARCH}
              onClick={(event) => {
                if (isPlainLinkClick(event)) reset();
              }}
            >
              Show full catalogue
            </Link>
          ) : null}
          {character ? (
            <>
              <Link
                className="text-button back-link"
                to="/trainer-dex"
                search={{ q: '', region: character.regions[0] ?? 'all', available: true, page: 1 }}
              >
                Back to Trainer Dex
              </Link>
              <h1>{character.name} card gallery</h1>
              <p>English Trainer cards · {character.regions.join(' · ')}</p>
            </>
          ) : trainerGallery && search.trainer ? (
            <div className="artist-heading">
              <h1>
                <Icon name="people" title="Trainer" /> {galleryTrainer?.name ?? search.trainer}
              </h1>
              {galleryTrainer ? (
                <button
                  type="button"
                  className="artist-favorite"
                  aria-pressed={galleryTrainer.favorite}
                  aria-label={
                    galleryTrainer.favorite
                      ? `Unfavourite ${galleryTrainer.name}`
                      : `Favourite ${galleryTrainer.name}`
                  }
                  title={galleryTrainer.favorite ? 'Unfavourite' : 'Favourite'}
                  onClick={() =>
                    setTrainerFavorite.mutate({
                      key: galleryTrainer.key,
                      favorite: !galleryTrainer.favorite,
                    })
                  }
                >
                  <Icon name="star" />
                </button>
              ) : null}
            </div>
          ) : artistGallery && search.artist ? (
            <div className="artist-heading">
              <h1>
                <Icon name="illustrator" title="Illustrator" />{' '}
                {galleryArtist?.name ?? search.artist}
              </h1>
              {galleryArtist ? (
                <button
                  type="button"
                  className="artist-favorite"
                  aria-pressed={galleryArtist.favorite}
                  aria-label={
                    galleryArtist.favorite
                      ? `Unfavourite ${galleryArtist.name}`
                      : `Favourite ${galleryArtist.name}`
                  }
                  title={galleryArtist.favorite ? 'Unfavourite' : 'Favourite'}
                  onClick={() =>
                    setFavorite.mutate({
                      name: galleryArtist.name,
                      favorite: !galleryArtist.favorite,
                    })
                  }
                >
                  <Icon name="star" />
                </button>
              ) : null}
            </div>
          ) : (
            <h1>
              {speciesEntry
                ? `${speciesEntry.name} card gallery.`
                : contextSetName
                  ? `${contextSetName} card gallery.`
                  : (energyLabel ?? 'Find a physical card.')}
            </h1>
          )}
          {speciesEntry ? (
            <p className="indexing-status">
              {discover.isPending ? (
                'Checking TCGdex for additional printings…'
              ) : discover.isError ? (
                <>
                  Printing refresh failed.{' '}
                  <button
                    type="button"
                    className="text-button"
                    onClick={() =>
                      discover.mutate({ number: speciesEntry.number, name: speciesEntry.name })
                    }
                  >
                    Try again
                  </button>
                </>
              ) : (
                'English physical printings'
              )}
            </p>
          ) : null}
        </div>
      </header>

      {!isDesktop ? (
        <SummaryPill
          className="catalogue-summary-pill"
          summary={phoneSummary}
          count={total}
          expanded={phoneControlsOpen}
          controlsId="catalogue-controls"
          onToggle={togglePhoneControls}
        />
      ) : null}
      {isDesktop || phoneControlsOpen ? (
        <div
          id="catalogue-controls"
          className={isDesktop ? 'catalogue-controls' : 'catalogue-controls summary-panel'}
        >
          <form
            className="catalogue-search-bar"
            role="search"
            onSubmit={(event) => {
              event.preventDefault();
              submit(draft);
            }}
          >
            <label className="catalogue-search-field">
              Search
              <input
                ref={searchInputRef}
                value={draft.q}
                maxLength={200}
                placeholder="Name, set, number or artist"
                onChange={(event) => {
                  const q = event.target.value;
                  setDraft((previous) => ({ ...previous, q }));
                }}
              />
            </label>
            {/* A species gallery's search box already takes a number; everywhere else a
                second box narrows the search to one printing ("Squirtle" + "33"). */}
            {!speciesEntry ? (
              <label className="catalogue-number-field">
                Card no.
                <input
                  value={draft.number}
                  maxLength={32}
                  placeholder="e.g. 33"
                  autoCapitalize="characters"
                  onChange={(event) => {
                    const number = event.target.value;
                    setDraft((previous) => ({ ...previous, number }));
                  }}
                />
              </label>
            ) : null}
            <div className="bar-field">
              <span className="bar-field-label" aria-hidden="true">
                Collection
              </span>
              <SegmentedControl<CatalogueOwnedFilter>
                label="Collection"
                value={search.owned}
                options={[
                  { value: 'all', label: 'All' },
                  { value: 'owned', label: 'Owned' },
                  { value: 'missing', label: 'Missing' },
                ]}
                onChange={(owned) => updateSearch({ owned })}
              />
            </div>
            <button type="button" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(true)}>
              <Icon name="filter" /> Filters
              {activeFilterCount > 0 ? (
                <span className="filter-count-badge">{activeFilterCount}</span>
              ) : null}
            </button>
            <button type="submit" disabled={busy}>
              {busy ? 'Searching…' : 'Search'}
            </button>
            <CopyMenu filters={search} cards={cards} total={total} busy={busy || searchEditing} />
            <MenuButton
              className="catalogue-more-menu"
              align="end"
              triggerLabel="More catalogue actions"
              menuLabel="More catalogue actions"
              label={<Icon name="more" />}
            >
              {(close) => (
                <>
                  <MenuItem
                    label="Add these results to a binder…"
                    hint={
                      searchEditing
                        ? 'Waiting for search results.'
                        : 'Every result, in catalogue order.'
                    }
                    disabled={searchEditing}
                    onSelect={() => {
                      close();
                      setRareAction('bulk-add');
                    }}
                  />
                </>
              )}
            </MenuButton>
          </form>

          {activeChips.length > 0 ? (
            <div className="catalogue-active-filters">
              <FilterChips items={activeChips} onRemove={removeChip} />
              <button
                type="button"
                className="text-button"
                onClick={() =>
                  updateSearch({
                    type: [],
                    rarity: [],
                    set: [],
                    region: undefined,
                    artist: undefined,
                    energy: undefined,
                    character: undefined,
                    trainer: undefined,
                  })
                }
              >
                Clear all
              </button>
            </div>
          ) : null}

          {!isDesktop ? (
            <SummaryDoneButton
              className="catalogue-show-results"
              count={total}
              onDone={() => setPhoneControlsOpen(false)}
            />
          ) : null}
        </div>
      ) : null}

      {query.isError && !query.data ? (
        <p role="alert">
          Cards could not load.{' '}
          <button type="button" disabled={query.isFetching} onClick={() => void query.refetch()}>
            Try again
          </button>
        </p>
      ) : (
        <div ref={galleryRef}>
          <CatalogueGallery cards={cards} total={total} loading={galleryLoading} search={search} />
        </div>
      )}
      <InfiniteLoader
        paused={Boolean(search.card)}
        hasMore={query.hasNextPage ?? false}
        loading={query.isFetchingNextPage ?? false}
        loadedCount={cards.length}
        error={query.isFetchNextPageError ? 'More cards could not load.' : null}
        onLoadMore={() => void query.fetchNextPage({ cancelRefetch: false })}
      />

      {isDesktop ? (
        <SidePanel open={filtersOpen} onClose={() => setFiltersOpen(false)} title="Filters">
          {filtersPanel}
        </SidePanel>
      ) : (
        <Sheet open={filtersOpen} onClose={() => setFiltersOpen(false)} title="Filters">
          {filtersPanel}
        </Sheet>
      )}

      <RareActionOverlay
        desktop={isDesktop}
        open={rareAction === 'bulk-add'}
        onClose={() => setRareAction(null)}
        title="Add these results to a binder"
      >
        <BulkAddToBinder filters={search} total={total} onClose={() => setRareAction(null)} />
      </RareActionOverlay>

      {search.card ? (
        <SidePanel
          open
          onClose={requestCloseCard}
          title="Card"
          toolbar={
            <div className="card-overlay-nav">
              <button
                type="button"
                aria-label="Previous card"
                onClick={() => moveCard(-1)}
                disabled={cards.length < 2 || selectedIndex < 0 || query.isFetchingNextPage}
              >
                <Icon name="chevron-left" />
              </button>
              <button
                type="button"
                aria-label="Next card"
                onClick={() => moveCard(1)}
                disabled={cards.length < 2 || selectedIndex < 0 || query.isFetchingNextPage}
              >
                <Icon name="chevron-right" />
              </button>
              {selectedIndex >= 0 ? (
                <span>
                  {selectedIndex + 1} of {cards.length}
                </span>
              ) : null}
            </div>
          }
        >
          <CardInspector
            cardId={search.card}
            onClose={requestCloseCard}
            onDirtyChange={setDirtyInspector}
          />
        </SidePanel>
      ) : null}
    </div>
  );
}

function RareActionOverlay({
  desktop,
  open,
  onClose,
  title,
  children,
}: {
  desktop: boolean;
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}): ReactElement {
  return desktop ? (
    <Dialog open={open} onClose={onClose} title={title}>
      {children}
    </Dialog>
  ) : (
    <Sheet open={open} onClose={onClose} title={title}>
      {children}
    </Sheet>
  );
}

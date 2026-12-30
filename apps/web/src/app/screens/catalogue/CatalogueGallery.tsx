import type { CatalogueCardView } from '@pokedex/shared';
import { Link } from '@tanstack/react-router';
import type { CatalogueSearch } from '../../routes/search-params';
import type { ReactElement } from 'react';
import { CardFrame } from '../../cards/CardFrame';
import { CardFrameSkeleton } from '../../ui/Skeleton';
import { EmptyState } from '../../ui/EmptyState';

function toFrameCard(card: CatalogueCardView) {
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

export function CatalogueGallery({
  cards,
  total,
  loading,
  search,
}: {
  cards: CatalogueCardView[];
  total: number;
  loading: boolean;
  search: CatalogueSearch;
}): ReactElement {
  const first = total === 0 ? 0 : 1;
  const last = Math.min(total, cards.length);

  return (
    <section className="catalogue-gallery" aria-label="Catalogue results">
      <p className="live-status" role="status" aria-live="polite" aria-atomic="true">
        {loading ? '' : `Showing ${first} to ${last} of ${total} cards.`}
      </p>
      {loading ? (
        <div className="catalogue-grid">
          {Array.from({ length: 12 }, (_, index) => (
            <CardFrameSkeleton key={index} />
          ))}
        </div>
      ) : cards.length === 0 ? (
        <EmptyState
          icon="magnifier"
          title="No cards match this search."
          description="Try fewer words or clear the search."
        />
      ) : (
        <div className="catalogue-grid">
          {cards.map((card) => {
            const owned = (card.collection?.quantity ?? 0) > 0;
            return (
              <CardFrame
                key={card.id}
                card={toFrameCard(card)}
                state={card.ordered ? 'ordered' : owned ? 'owned' : 'unowned'}
                selected={search.card === card.id}
                renderLink={(props) => (
                  <Link
                    {...props}
                    to="/catalogue"
                    search={{ ...search, card: card.id }}
                    resetScroll={false}
                  />
                )}
              />
            );
          })}
        </div>
      )}
    </section>
  );
}

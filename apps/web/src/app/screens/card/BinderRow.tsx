import type { BinderCardMatches, SlotRef } from '@pokedex/shared';
import { Link } from '@tanstack/react-router';
import { useState, type ReactElement } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { applyMutation } from '../binders/useBinderWriter';
import { binderApi, fetchBinderPage, useBinders } from '../../api/queries/binders';
import { usePlaceCard } from '../../api/queries/card';
import { useToast } from '../../ui/Toast';

export type BinderRowMatch = BinderCardMatches;

type Destination =
  | { kind: 'ordered'; slot: SlotRef }
  | { kind: 'next'; slot: SlotRef }
  | { kind: 'end'; slot: SlotRef }
  | { kind: 'full' };

/**
 * Priority order per the lead's fix-round-1 review: a matching open target this
 * card can fill directly, else the first empty pocket at the end of the binder
 * (POST /api/cards/:id/place turns that into a new exact-card target for this
 * printing in one atomic batch), else the binder has no room left at all.
 */
function destinationFor(match: BinderRowMatch): Destination {
  if (match.ordered?.[0]) return { kind: 'ordered', slot: match.ordered[0] };
  if (match.nextTarget) return { kind: 'next', slot: match.nextTarget };
  if (match.endDestination) return { kind: 'end', slot: match.endDestination };
  return { kind: 'full' };
}

/**
 * One binder row in the card inspector's Binders section: a status tag (Target
 * waiting / In binder / Not in binder), and an inline expansion every row gets —
 * offering the one action FEATURES.md describes ("Place here" when a copy is
 * already owned, "Add a copy and place" when it isn't), or "Binder is full" with a
 * link to the binder when there's nowhere left to put it.
 */
export function BinderRow({
  cardId,
  looseCopies,
  match,
  autoExpand,
}: {
  cardId: string;
  looseCopies: number;
  match: BinderRowMatch;
  autoExpand: boolean;
}): ReactElement {
  const [open, setOpen] = useState(autoExpand);
  const [placing, setPlacing] = useState(false);
  const destination = destinationFor(match);
  const orderSlot = match.nextTarget ?? match.endDestination;
  const inBinder = match.placed.length > 0;
  const tag = inBinder
    ? 'In binder'
    : match.ordered?.length
      ? 'Ordered'
      : match.nextTarget
        ? 'Target waiting'
        : 'Not in binder';
  const place = usePlaceCard(cardId);
  const toast = useToast();
  const binders = useBinders();
  const queryClient = useQueryClient();

  async function confirmPlace(ordered = false): Promise<void> {
    const slot = ordered ? orderSlot : destination.kind === 'full' ? null : destination.slot;
    if (!slot || placing || place.isPending) return;
    const activeVersionId = binders.data?.find(
      (binder) => binder.id === match.binderId,
    )?.activeVersionId;
    if (!activeVersionId) {
      toast('error', `${match.name} isn't loaded yet. Try again in a moment.`);
      return;
    }
    setPlacing(true);
    try {
      // /api/cards/:id/place takes the binder VERSION's expectedRevision (optimistic
      // concurrency on the binder mutation, not the card's own collection revision)
      // — read fresh right before placing, the same two-hop lookup the old app's
      // "Add to selected binder" flow used.
      const page = await fetchBinderPage(activeVersionId, 0);
      if (!ordered && destination.kind === 'ordered') {
        const result = await binderApi.orderStatus(
          activeVersionId,
          { page: slot.page, row: slot.row, column: slot.col },
          cardId,
          'received',
          page.version.revision,
        );
        applyMutation(queryClient, result);
      } else
        await place.mutateAsync({
          binderId: match.binderId,
          slotId: slot.slotId,
          addCopy: !ordered && looseCopies === 0,
          ...(ordered ? { ordered: true } : {}),
          expectedRevision: page.version.revision,
        });
      toast(
        'success',
        `${ordered ? 'Ordered for' : 'Placed in'} ${match.name} — page ${slot.page + 1}.`,
      );
      setOpen(false);
    } catch (cause) {
      toast('error', cause instanceof Error ? cause.message : 'Could not place this card.');
    } finally {
      setPlacing(false);
    }
  }

  return (
    <div className={open ? 'binder-row binder-row-open' : 'binder-row'}>
      <button
        type="button"
        className="binder-row-toggle"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <span>
          <strong>{match.name}</strong>
          {match.ordered?.length ? <small>{match.ordered.length} on order</small> : null}
          {inBinder ? <small>{match.placed.length} placed here</small> : null}
        </span>
        <span
          className={`binder-row-tag binder-row-tag-${tag === 'In binder' ? 'in' : tag === 'Target waiting' ? 'waiting' : 'none'}`}
        >
          {tag}
        </span>
      </button>
      {open ? (
        <div className="binder-row-detail">
          {destination.kind === 'full' ? (
            <>
              <p>Binder is full — there's no empty pocket left to place this card.</p>
              <Link
                to="/binders/$binderId"
                params={{ binderId: match.binderId }}
                search={{ page: 1, q: '' }}
              >
                Open {match.name}
              </Link>
            </>
          ) : (
            <>
              <p>
                {destination.kind === 'ordered'
                  ? `Receive the ordered copy — page ${destination.slot.page + 1}, pocket ${destination.slot.pocketIndex + 1}.`
                  : destination.kind === 'next'
                    ? `Place in the waiting target — page ${destination.slot.page + 1}, pocket ${destination.slot.pocketIndex + 1}.`
                    : `Add at the end — page ${destination.slot.page + 1}, pocket ${destination.slot.pocketIndex + 1}. This becomes a new exact target for this printing.`}
              </p>
              <button
                type="button"
                onClick={() => void confirmPlace()}
                disabled={placing || place.isPending || !binders.data}
              >
                {placing || place.isPending
                  ? 'Placing…'
                  : destination.kind === 'ordered'
                    ? 'Mark received'
                    : looseCopies === 0
                      ? 'Add a copy and place'
                      : 'Place here'}
              </button>
              {orderSlot ? (
                <>
                  {destination.kind === 'ordered' ? (
                    <p>
                      New order goes to page {orderSlot.page + 1}, pocket{' '}
                      {orderSlot.pocketIndex + 1}.
                    </p>
                  ) : null}
                  <button
                    className="binder-order-button"
                    type="button"
                    disabled={placing || place.isPending || !binders.data}
                    onClick={() => void confirmPlace(true)}
                  >
                    Add ordered copy
                  </button>
                </>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

import type { BinderCardMatches, SlotRef } from '@pokedex/shared';
import { Link } from '@tanstack/react-router';
import { useState, type ReactElement } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { applyMutation } from '../binders/useBinderWriter';
import { binderApi, fetchBinderPage, useBinders } from '../../api/queries/binders';
import { queryKeys } from '../../api/keys';
import { slotIdOf, binderErrorMessage } from '../binders/model';
import { usePlaceCard } from '../../api/queries/card';
import { useToast } from '../../ui/Toast';

export type BinderRowMatch = BinderCardMatches;

type Destination =
  { kind: 'next'; slot: SlotRef } | { kind: 'end'; slot: SlotRef } | { kind: 'full' };

// Fill a matching target before creating an exact-card target in a new pocket.
function destinationFor(match: BinderRowMatch): Destination {
  if (match.nextTarget) return { kind: 'next', slot: match.nextTarget };
  if (match.endDestination) return { kind: 'end', slot: match.endDestination };
  return { kind: 'full' };
}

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
  const statusActions = [
    ...match.placed.map((slot) => ({ slot, status: 'ordered' as const, label: 'Mark ordered' })),
    ...(match.ordered ?? []).map((slot) => ({
      slot,
      status: 'received' as const,
      label: 'Mark received',
    })),
  ];
  const hasOrders = Boolean(match.ordered?.length);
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

  async function confirmPlace(
    action: 'place' | 'add-order' | 'ordered' | 'received',
    statusSlot?: SlotRef,
  ): Promise<void> {
    const slot =
      statusSlot ??
      (action === 'add-order' ? orderSlot : destination.kind === 'full' ? null : destination.slot);
    if (!slot || placing || place.isPending) return;
    const activeVersionId = binders.data?.find(
      (binder) => binder.id === match.binderId,
    )?.activeVersionId;
    if (!activeVersionId) {
      toast('error', `${match.name} isn't loaded yet. Try again in a moment.`);
      return;
    }
    setPlacing(true);
    const matches = { queryKey: queryKeys.catalogue.binderMatches(cardId) };
    try {
      const page = await fetchBinderPage(activeVersionId, slot.page);
      if (action === 'ordered' || action === 'received') {
        const currentPage = page.pages[0];
        const pocket = currentPage?.slots.find((p) => p.row === slot.row && p.column === slot.col);
        const currentCard = action === 'ordered' ? pocket?.assignedCardId : pocket?.orderedCardId;
        if (
          !currentPage ||
          slotIdOf(currentPage.id, slot.row, slot.col) !== slot.slotId ||
          currentCard !== cardId
        ) {
          void queryClient.invalidateQueries(matches);
          toast('error', 'This pocket changed. Check its current status and try again.');
          return;
        }
        const result = await binderApi.orderStatus(
          activeVersionId,
          { page: slot.page, row: slot.row, column: slot.col },
          cardId,
          action,
          page.version.revision,
        );
        applyMutation(queryClient, result);
        if (action === 'received')
          void queryClient.invalidateQueries({ queryKey: queryKeys.pokedex.national() });
        await queryClient.refetchQueries({ ...matches, type: 'active' }, { cancelRefetch: false });
        toast('success', action === 'ordered' ? 'Card marked ordered.' : 'Card marked received.');
        return;
      }
      const ordered = action === 'add-order';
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
      void queryClient.invalidateQueries(matches);
      toast('error', binderErrorMessage(cause));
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
            <p>
              {hasOrders
                ? `New order goes to page ${destination.slot.page + 1}, pocket ${destination.slot.pocketIndex + 1}.`
                : destination.kind === 'next'
                  ? `Place in the waiting target — page ${destination.slot.page + 1}, pocket ${destination.slot.pocketIndex + 1}.`
                  : `Add at the end — page ${destination.slot.page + 1}, pocket ${destination.slot.pocketIndex + 1}. This becomes a new exact target for this printing.`}
            </p>
          )}
          {destination.kind !== 'full' || statusActions.length > 0 ? (
            <div className="binder-row-actions">
              {destination.kind !== 'full' ? (
                <>
                  {!hasOrders ? (
                    <button
                      type="button"
                      onClick={() => void confirmPlace('place')}
                      disabled={placing || place.isPending || !binders.data}
                    >
                      {placing || place.isPending
                        ? 'Placing…'
                        : looseCopies === 0
                          ? 'Add a copy and place'
                          : 'Place here'}
                    </button>
                  ) : null}
                  <button
                    className="binder-order-button"
                    type="button"
                    disabled={placing || place.isPending || !binders.data}
                    onClick={() => void confirmPlace('add-order')}
                  >
                    Add ordered copy
                  </button>
                </>
              ) : null}
              {statusActions.map(({ slot, status, label }) => (
                <button
                  key={slot.slotId}
                  type="button"
                  className="binder-order-button"
                  disabled={placing || place.isPending || !binders.data}
                  onClick={() => void confirmPlace(status, slot)}
                >
                  {label} · Page {slot.page + 1}, pocket {slot.pocketIndex + 1}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

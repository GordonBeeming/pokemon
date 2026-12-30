import type { BinderOrderListItem } from '@pokedex/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type ReactElement } from 'react';
import { ApiError } from '../api/client';
import { binderApi } from '../api/queries/binders';
import { useBinderOrders } from '../api/queries/orders';
import { queryKeys } from '../api/keys';
import { CardFrame } from '../cards/CardFrame';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { InfiniteLoader } from '../ui/InfiniteLoader';
import { useLocalSearch } from '../ui/useSearchDraft';
import { useToast } from '../ui/Toast';
import { binderErrorMessage, frameCardFrom } from './binders/model';
import { applyMutation } from './binders/useBinderWriter';
import './wanted.css';

function orderWasChanged(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === 'binder_revision_conflict' ||
      error.code === 'binder_order_not_found' ||
      error.code === 'binder_order_active_only' ||
      error.code === 'binder_version_not_found')
  );
}

export function Ordered(): ReactElement {
  const { query, draft, setDraft } = useLocalSearch();
  const list = useBinderOrders(query);
  const client = useQueryClient();
  const toast = useToast();
  const [cancel, setCancel] = useState<BinderOrderListItem | null>(null);
  const mutation = useMutation({
    mutationFn: ({
      order,
      status,
    }: {
      order: BinderOrderListItem;
      status: 'received' | 'cancelled';
    }) =>
      binderApi.orderStatus(
        order.versionId,
        { page: order.page, row: order.row, column: order.column },
        order.cardId,
        status,
        order.revision,
        status === 'cancelled' ? true : undefined,
      ),
    onSuccess: (result, { status }) => {
      applyMutation(client, result);
      void client.invalidateQueries({ queryKey: queryKeys.pokedex.national() });
      if (status === 'received') toast('success', 'Card marked received.');
      return client.refetchQueries(
        { queryKey: queryKeys.binders.orders(), type: 'active' },
        { cancelRefetch: false },
      );
    },
    onError: (error, { status }) => {
      const stale = orderWasChanged(error);
      if (stale) setCancel(null);
      if (stale || status === 'received') toast('error', binderErrorMessage(error));
      return client.invalidateQueries({ queryKey: queryKeys.binders.orders() });
    },
  });

  return (
    <section className="wanted-screen ordered-screen">
      <header className="wanted-header">
        <h1>Ordered</h1>
      </header>
      <div className="wanted-filters">
        <label>
          Search
          <input
            type="search"
            value={draft}
            maxLength={200}
            placeholder="Card, set, number or binder"
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
      </div>
      {list.isPending ? (
        <p role="status">Loading orders…</p>
      ) : list.isError && !list.data ? (
        <p role="alert">
          Orders could not load.{' '}
          <button type="button" onClick={() => void list.refetch()}>
            Try again
          </button>
        </p>
      ) : list.orders.length === 0 ? (
        <div className="wanted-empty">
          <h2>{query.trim() ? 'No matching orders' : 'No cards on order'}</h2>
        </div>
      ) : (
        <>
          <ul className="wanted-grid">
            {list.orders.map((order) => (
              <li key={order.slotId} className="wanted-item">
                {order.card ? (
                  <div className="wanted-art">
                    <CardFrame state="ordered" card={frameCardFrom(order.card)} forceSolid />
                  </div>
                ) : null}
                <div className="wanted-details">
                  <h2>
                    {order.card ? (
                      <Link to="/card/$cardId" params={{ cardId: order.cardId }}>
                        {order.card.name}
                      </Link>
                    ) : (
                      'Card unavailable'
                    )}
                  </h2>
                  {order.card ? (
                    <p>
                      {order.card.setName} · {order.card.number}
                    </p>
                  ) : null}
                  <Link
                    className="wanted-scope"
                    to="/binders/$binderId"
                    params={{ binderId: order.binderId }}
                    search={{ page: order.page + 1, q: '', sel: order.slotId }}
                  >
                    {order.binderName} · Page {order.page + 1}, row {order.row + 1}, pocket{' '}
                    {order.column + 1}
                  </Link>
                </div>
                <div className="wanted-item-actions">
                  <button
                    type="button"
                    disabled={mutation.isPending}
                    onClick={() => mutation.mutate({ order, status: 'received' })}
                  >
                    Mark received
                  </button>
                  <button
                    type="button"
                    disabled={mutation.isPending}
                    onClick={() => setCancel(order)}
                  >
                    Cancel order
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <InfiniteLoader
            hasMore={list.hasNextPage}
            loading={list.isFetchingNextPage}
            error={list.isFetchNextPageError ? 'More orders could not load.' : null}
            loadedCount={list.orders.length}
            label="orders"
            paused={cancel !== null || mutation.isPending}
            onLoadMore={() => void list.fetchNextPage({ cancelRefetch: false })}
          />
        </>
      )}
      {cancel && (
        <ConfirmDialog
          open
          title={`Cancel order for ${cancel.card?.name ?? 'this card'}?`}
          description={
            cancel.hasOwnedCopy
              ? 'This will remove one copy from your collection and clear its binder placement. The binder target will stay in place.'
              : 'This will clear the order from its binder pocket. The binder target will stay in place.'
          }
          confirmLabel="Yes, cancel order"
          cancelLabel="No, keep order"
          destructive
          pending={mutation.isPending}
          success="Order cancelled."
          describeError={(error) => (orderWasChanged(error) ? '' : binderErrorMessage(error))}
          onConfirm={() => mutation.mutateAsync({ order: cancel, status: 'cancelled' })}
          onCancel={() => setCancel(null)}
        />
      )}
    </section>
  );
}

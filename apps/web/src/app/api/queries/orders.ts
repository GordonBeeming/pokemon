import { binderOrdersResultSchema } from '@pokedex/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { queryKeys } from '../keys';
import { apiFetch } from '../client';
import { uniqueItems } from '../infinite-data';

const envelope = z.object({ ok: z.literal(true), list: binderOrdersResultSchema });

export function useBinderOrders(q: string) {
  const query = useInfiniteQuery({
    queryKey: [...queryKeys.binders.orders(), q],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      apiFetch(`/api/orders?${new URLSearchParams({ q, offset: String(pageParam) })}`, envelope, {
        signal,
      }).then(({ list }) => list),
    getNextPageParam: (last) => last.nextOffset ?? undefined,
  });
  return {
    ...query,
    orders: uniqueItems(
      query.data?.pages.flatMap((page) => page.orders) ?? [],
      (order) => order.slotId,
    ),
  };
}

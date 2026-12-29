import { createRoute, useNavigate } from '@tanstack/react-router';
import { z } from 'zod';
import { authedRoute } from './authed-layout';
import { Wanted } from '../screens/Wanted';
export const wantedSearchSchema = z.object({
  scope: z.string().min(1).max(128).catch('all'),
  placement: z.enum(['all', 'placed', 'not-placed', 'ordered']).catch('all'),
  includeUnfilled: z.boolean().catch(false),
  q: z.string().max(200).catch(''),
  sort: z.enum(['binder', 'name', 'newest', 'pokedex', 'set']).catch('binder'),
  offset: z.number().int().min(0).max(1000000).catch(0),
});
export const wantedRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/wanted',
  validateSearch: (search) => wantedSearchSchema.parse(search),
  component: function WantedRoute() {
    const navigate = useNavigate();
    return (
      <Wanted
        search={wantedRoute.useSearch()}
        onSearch={(search) =>
          void navigate({
            to: '/wanted',
            search: { ...search, placement: search.placement ?? 'all' },
            replace: true,
          })
        }
      />
    );
  },
});

const missingSearchSchema = wantedSearchSchema
  .extend({
    scope: wantedSearchSchema.shape.scope.refine((scope) => scope !== 'general').catch('all'),
    placement: z.enum(['all', 'not-placed', 'ordered']).catch('all'),
    sort: z.enum(['binder', 'name', 'pokedex', 'set']).catch('binder'),
  })
  .omit({ includeUnfilled: true, offset: true });

export const missingRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/missing',
  validateSearch: (search) => missingSearchSchema.parse(search),
  component: function MissingRoute() {
    const navigate = useNavigate();
    return (
      <Wanted
        missing
        search={{ ...missingRoute.useSearch(), includeUnfilled: false, offset: 0 }}
        onSearch={(search) =>
          void navigate({
            to: '/missing',
            search: missingSearchSchema.parse(search),
            replace: true,
          })
        }
      />
    );
  },
});

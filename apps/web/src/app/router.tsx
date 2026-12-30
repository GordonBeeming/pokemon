import { createRouter } from '@tanstack/react-router';
import { APP_BASEPATH } from './lib/constants';
import { authedRoute } from './routes/authed-layout';
import { binderActivityRoute, binderDetailRoute, bindersRoute } from './routes/binders';
import { cardRoute } from './routes/card';
import { catalogueRoute } from './routes/catalogue';
import { illustratorsRoute } from './routes/illustrators';
import { trainersRoute } from './routes/trainers';
import { trainerDexRoute } from './routes/trainer-dex';
import { indexRoute } from './routes/index';
import { inviteRoute } from './routes/invite';
import { pokedexRoute } from './routes/pokedex';
import { rootRoute } from './routes/root';
import { orderedRoute } from './routes/ordered';
import { missingRoute, wantedRoute } from './routes/wanted';
import { settingsRoute } from './routes/settings';
import { setsRoute } from './routes/sets';

const authedTree = authedRoute.addChildren([
  indexRoute,
  catalogueRoute,
  cardRoute,
  pokedexRoute,
  setsRoute,
  illustratorsRoute,
  trainersRoute,
  trainerDexRoute,
  bindersRoute,
  binderDetailRoute,
  binderActivityRoute,
  settingsRoute,
  wantedRoute,
  missingRoute,
  orderedRoute,
]);

// The dev card gallery never ships in a production bundle and never sits behind the
// session gate (see authed-layout.tsx) — it's a sibling of that layout, not a child.
const devRoutes = import.meta.env.DEV ? [(await import('./routes/frames')).framesRoute] : [];

export const routeTree = rootRoute.addChildren([authedTree, inviteRoute, ...devRoutes]);

export const router = createRouter({
  routeTree,
  basepath: APP_BASEPATH,
  defaultPreload: 'intent',
  scrollRestoration: true,
  // Replacing the Pokédex entry to remember a species changes its history key.
  // Reuse the saved scroll position when Back returns to that entry.
  getScrollRestorationKey: ({ state, href }) => state.pokedexScrollKey ?? state.__TSR_key ?? href,
});

declare module '@tanstack/react-router' {
  interface HistoryState {
    pokedexScrollKey?: string;
  }
  interface Register {
    router: typeof router;
  }
}

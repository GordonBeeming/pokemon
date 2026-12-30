import { createRoute } from '@tanstack/react-router';
import { Ordered } from '../screens/Ordered';
import { authedRoute } from './authed-layout';

export const orderedRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: '/ordered',
  component: Ordered,
});

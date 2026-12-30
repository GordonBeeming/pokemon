import { listBinderOrders } from '../../lib/binder-orders';
import { binderRotationRequestSchema } from '@pokedex/shared';
import { binderOrderRequestSchema, binderOrdersQuerySchema } from '@pokedex/shared';
import { listTrainerDex } from '../../lib/trainer-dex';
import { wantedMutationSchema, wantedQuerySchema } from '@pokedex/shared';
import { listWanted, wantedScopes, setWanted } from '../../lib/wanted';
import { binderActivityQuerySchema } from '@pokedex/shared';
import { getBinderActivity, createBinderCheckpoint } from '../../lib/binder-activity';
import { catalogueRestartPending, resumeCachedCatalogueSync } from '../../lib/catalogue-recovery';
import { binderDestinationsQuerySchema } from './contracts';
import { deleteBinderBody } from './contracts';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  binderDisplayPatchRequestSchema,
  binderPasteRequestSchema,
  binderPocketPasteRequestSchema,
  binderSearchQuerySchema,
  cardPlaceRequestSchema,
  collectionRemoveRequestSchema,
  FAN_ART_IMAGE_MAX_BYTES,
  formatDexNumber,
  framePalettePutRequestSchema,
  illustratorFavoriteRequestSchema,
  setFavoriteRequestSchema,
  trainerFavoriteRequestSchema,
  languageSchema,
  NATIONAL_POKEDEX,
  setCodePatchRequestSchema,
} from '@pokedex/shared';
import {
  getFramePalette,
  resetFramePalette,
  setFramePalette,
  setFavorite,
  setFavoriteKey,
  setIllustratorFavorite,
} from '../../lib/settings';
import { dashboardBinderProgress, dashboardStillToFind } from '../../lib/dashboard';
import { signedBackupWorkflowId, verifyBackupWorkflowOwner } from '../../lib/backup';
import {
  activeBinderShortages,
  searchBinderSpaces,
  previewBinderPaste,
  fillBinderPage,
  pasteBinderCards,
  pasteBinderPocket,
} from '../../lib/binders';
import { getTcgdexPreviewArtResponse, replaceSharedFanArt } from '../../lib/art';
import {
  catalogueSyncHealth,
  applyStagedCatalogueRun,
  beginStagedCatalogueRun,
  createCustomCard,
  listNationalPokedexCoverage,
  resolveCatalogueCards,
  listSetFacets,
  listSpeciesFacets,
  setNationalPokedexRepresentative,
  setNationalRepresentativesFromSources,
  stageCatalogueCards,
  importCatalogueLanguage,
} from '../../lib/catalogue';
import { listIllustrators } from '../../lib/illustrators';
import { listTrainers } from '../../lib/trainers';
import { cachedTcgdexSpeciesPreviews, discoverTcgdexSpecies } from '../../lib/tcgdex-discovery';
import { collectionSummary } from '../../lib/collection';
import { asPositiveInt } from '../../lib/db';
import { requireAdmin, requireSession } from '../../lib/guards';
import { runningCatalogueSync } from '../../lib/nightly';
import { logAudit } from '../../lib/auth';
import { ApplicationError } from '../../lib/log';
import { priceCoverage } from '../../lib/pricing';
import { createPairCode, listDesktopTokens, revokeDesktopToken } from '../../lib/desktop-auth';
import type { AuthVars } from '../../lib/types';
import { apiFailure, parsedJson } from './errors';
import { catalogueFilters, ownerOperations } from './operations';
import {
  arrangementBody,
  BACKUP_CREATE_WINDOW_SECONDS,
  binderBookmarkSetRequestSchema,
  binderRevisionRequestSchema,
  binderSlotSetRequestSchema,
  binderSlotSwapRequestSchema,
  binderFillPageRequestSchema,
  binderInsertRequestSchema,
  binderCompactRemoveRequestSchema,
  binderOffsetMoveRequestSchema,
  binderAssignRequestSchema,
  binderAssignmentCandidatesQuerySchema,
  binderPageBreakRequestSchema,
  binderReservePageRequestSchema,
  binderCapacityRequestSchema,
  binderFullPokedexRequestSchema,
  collectionIncrementBody,
  collectionNotesBody,
  compatibleCollectionSetBody,
  createBinderBody,
  customCardBody,
  pageOrderBody,
  pageDeleteBody,
  pairBody,
  sessionOwner,
  syncBody,
  syncFinalizeBody,
  syncPageBody,
  syncRunBody,
} from './contracts';

export const browserApiRoutes = new Hono<{ Bindings: CloudflareEnv; Variables: AuthVars }>();

const nationalDiscoveryBody = z
  .object({ number: z.number().int().min(1).max(1025), name: z.string().trim().min(1).max(120) })
  .strict();
const nationalRepresentativeBody = z.object({ cardId: z.string().trim().min(1).max(128) }).strict();
const nationalRepresentativeSourcesBody = z
  .object({
    choices: z
      .array(
        z
          .object({
            number: z.number().int().min(1).max(1025),
            name: z.string().trim().min(1).max(120),
            sourceId: z.string().trim().min(1).max(256),
          })
          .strict(),
      )
      .min(1)
      .max(1025),
  })
  .strict();
const nationalPreviewsBody = z
  .object({ names: z.array(z.string().trim().min(1).max(120)).min(1).max(1025) })
  .strict();
const resolveCardsBody = z
  .object({ cardIds: z.array(z.string().trim().min(1).max(128)).max(200) })
  .strict();
const binderCardsBody = z
  .object({
    cardIds: z.array(z.string().trim().min(1).max(128)).min(1).max(2000),
    expectedRevision: z.number().int().positive(),
  })
  .strict();
const binderCardAssignmentsBody = z
  .object({
    assignments: z
      .array(
        z
          .object({
            page: z.number().int().nonnegative(),
            row: z.number().int().nonnegative(),
            column: z.number().int().nonnegative(),
            cardId: z.string().trim().min(1).max(128),
          })
          .strict(),
      )
      .min(1)
      .max(2000),
    expectedRevision: z.number().int().positive(),
  })
  .strict();

browserApiRoutes.use('/dashboard*', requireSession);
browserApiRoutes.use('/catalogue*', requireSession);
browserApiRoutes.use('/collection*', requireSession);
browserApiRoutes.use('/binders*', requireSession);
browserApiRoutes.use('/orders', requireSession);
browserApiRoutes.use('/settings*', requireSession);
browserApiRoutes.use('/cards*', requireSession);
browserApiRoutes.use('/backups*', requireSession);
browserApiRoutes.use('/desktop/pair', requireSession);
browserApiRoutes.use('/desktop/tokens*', requireSession);
browserApiRoutes.use('/art*', requireSession);
// Every member can browse set codes; only editing one is admin-only, so that
// guard is inline on the PATCH route below rather than on this wildcard.
browserApiRoutes.use('/sets*', requireSession);
browserApiRoutes.use('/illustrators*', requireSession);
browserApiRoutes.use('/trainers*', requireSession);
browserApiRoutes.use('/prices*', requireSession);

browserApiRoutes.get('/dashboard', async (c) => {
  try {
    const ownerId = sessionOwner(c);
    const [collection, pricing, binders, activeBinderTargets, ownedCards, binderProgress] =
      await Promise.all([
        collectionSummary(c.env.DB, ownerId),
        priceCoverage(c.env.DB, ownerId),
        ownerOperations(c.env, ownerId).listBinders(),
        activeBinderShortages(c.env.DB, ownerId),
        ownerOperations(c.env, ownerId).searchCatalogue({
          owned: true,
          limit: 50,
          offset: 0,
          cursor: null,
          // The shelf renders card frames, whose top row is the Pokédex number and region.
          includePokemonNumber: true,
        }),
        dashboardBinderProgress(c.env.DB, ownerId),
      ]);
    const stillToFind = await dashboardStillToFind(
      c.env.DB,
      ownerId,
      activeBinderTargets.shortages,
      activeBinderTargets.pokemonShortages,
    );
    return c.json({
      ok: true,
      collection,
      pricing,
      binderCount: binders.length,
      binders: binderProgress,
      activeShortages: activeBinderTargets.shortages,
      activePokemonShortages: activeBinderTargets.pokemonShortages,
      activeShortageCount: activeBinderTargets.totalMissing,
      activeShortageEntries: activeBinderTargets.totalEntries,
      stillToFind,
      cards: ownedCards.cards,
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/dashboard/shortages', async (c) => {
  const parsed = z
    .object({ offset: z.coerce.number().int().min(0).max(120000).default(0) })
    .safeParse(c.req.query());
  if (!parsed.success) return c.json({ ok: false, error: 'invalid_offset' }, 400);
  try {
    const ownerId = sessionOwner(c);
    const report = await activeBinderShortages(c.env.DB, ownerId, {
      offset: parsed.data.offset,
      limit: 50,
    });
    const cards = await resolveCatalogueCards(
      c.env.DB,
      ownerId,
      report.shortages.map((item) => item.cardId),
    );
    const byId = new Map(cards.map((card) => [card.id, card]));
    const entries = [
      ...report.shortages.map((item) => {
        const card = byId.get(item.cardId);
        return {
          ...item,
          kind: 'exact-card' as const,
          label: card ? `${card.name} · ${card.setName} · ${card.number}` : item.cardId,
          pokemonNumber: null,
          setId: card?.setId ?? null,
          number: card?.number ?? null,
          language: card?.language ?? null,
          assigned: item.assigned ?? 0,
          available: item.available ?? 0,
        };
      }),
      ...report.pokemonShortages.map((item) => {
        const pokemon = NATIONAL_POKEDEX[item.pokemonNumber - 1];
        return {
          ...item,
          kind: 'pokemon' as const,
          label: `${formatDexNumber(item.pokemonNumber)} ${pokemon?.name ?? 'Pokémon'}`,
          cardId: null,
          setId: null,
          number: null,
          language: null,
          assigned: item.assigned ?? 0,
          available: item.available ?? 0,
        };
      }),
    ];
    return c.json({
      ok: true,
      entries,
      totalMissing: report.totalMissing,
      totalEntries: report.totalEntries,
      snapshot: report.snapshot,
      nextOffset: report.nextOffset,
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/settings', async (c) => {
  try {
    const framePalette = await getFramePalette(c.env.DB, sessionOwner(c));
    return c.json({ ok: true, framePalette });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.put('/settings/frame-palette', async (c) => {
  try {
    const parsed = framePalettePutRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const framePalette = await setFramePalette(c.env.DB, sessionOwner(c), parsed.data.palette);
    return c.json({ ok: true, framePalette });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.delete('/settings/frame-palette', async (c) => {
  try {
    await resetFramePalette(c.env.DB, sessionOwner(c));
    return c.json({ ok: true, framePalette: {} });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/catalogue/search', async (c) => {
  try {
    const result = await ownerOperations(c.env, sessionOwner(c)).searchCatalogue(
      catalogueFilters(c.req.query(), true, {
        type: c.req.queries('type'),
        rarity: c.req.queries('rarity'),
        set: c.req.queries('set'),
      }),
    );
    return c.json({ ok: true, ...result });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.post('/catalogue/cards/resolve', async (c) => {
  try {
    const parsed = resolveCardsBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      cards: await resolveCatalogueCards(
        c.env.DB,
        sessionOwner(c),
        parsed.data.cardIds,
        c.req.query('includePokemonNumber') === 'true',
        c.req.query('includeArtRevision') === 'true',
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/catalogue/national', async (c) => {
  try {
    return c.json({
      ok: true,
      entries: await listNationalPokedexCoverage(c.env.DB, sessionOwner(c)),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.post('/catalogue/national/previews', async (c) => {
  try {
    const rate = await c.env.AUTH_COORDINATOR.getByName(`catalogue:${sessionOwner(c)}`).rateLimit(
      'national-previews',
      30,
      60,
      Math.floor(Date.now() / 1000),
    );
    if (!rate.allowed) {
      c.header('retry-after', String(rate.retryAfter));
      return c.json({ ok: false, error: 'rate_limited' }, 429);
    }
    const parsed = nationalPreviewsBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success || new Set(parsed.data.names).size !== parsed.data.names.length)
      return c.json({ ok: false, error: 'invalid_body' }, 400);
    const previews = await cachedTcgdexSpeciesPreviews(c.env.ART, parsed.data.names);
    return c.json({
      ok: true,
      previews: previews.map((preview) => ({
        name: preview.name,
        sourceId: preview.sourceId,
        imageLowUrl: `/api/art/preview/low?${new URLSearchParams({ source: preview.imageBase })}`,
        imageHighUrl: `/api/art/preview/high?${new URLSearchParams({ source: preview.imageBase })}`,
      })),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.post('/catalogue/national/discover', async (c) => {
  try {
    const rate = await c.env.AUTH_COORDINATOR.getByName(`catalogue:${sessionOwner(c)}`).rateLimit(
      'species-discovery',
      60,
      60 * 60,
      Math.floor(Date.now() / 1000),
    );
    if (!rate.allowed) {
      c.header('retry-after', String(rate.retryAfter));
      return c.json({ ok: false, error: 'rate_limited' }, 429);
    }
    const parsed = nationalDiscoveryBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const result = await discoverTcgdexSpecies(c.env.DB, parsed.data.name, parsed.data.number);
    await logAudit(c.env.DB, {
      actor: sessionOwner(c),
      action: 'catalogue.species_discover',
      target: String(parsed.data.number),
      meta: { name: parsed.data.name, imported: result.imported },
    });
    return c.json({ ok: true, ...result });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/catalogue/sync-status', requireAdmin, async (c) => {
  try {
    const latest = await catalogueSyncHealth(
      c.env.DB,
      async (id) => (await (await c.env.CATALOGUE_SYNC.get(id)).status()).status,
    );
    return c.json({ ok: true, latest });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/catalogue/full-sync', requireAdmin, async (c) => {
  try {
    const running = await runningCatalogueSync(
      c.env.DB,
      async (id) => (await (await c.env.CATALOGUE_SYNC.get(id)).status()).status,
    );
    if (running) return c.json({ ok: true, workflowId: running }, 202);
    const ownerId = sessionOwner(c);
    const resumed = await resumeCachedCatalogueSync(c.env.DB, ownerId, (id) =>
      c.env.CATALOGUE_SYNC.get(id),
    );
    if (resumed) return c.json({ ok: true, ...resumed }, 202);
    const rate = await c.env.AUTH_COORDINATOR.getByName(`catalogue:${ownerId}`).rateLimit(
      'full-sync',
      2,
      24 * 60 * 60,
      Math.floor(Date.now() / 1000),
    );
    if (!rate.allowed) {
      c.header('retry-after', String(rate.retryAfter));
      return c.json({ ok: false, error: 'rate_limited' }, 429);
    }
    const workflow = await c.env.CATALOGUE_SYNC.create({
      id: `catalogue-${crypto.randomUUID()}`,
      params: { language: 'en', actorId: ownerId, requestId: c.get('requestId') },
    });
    await logAudit(c.env.DB, {
      actor: ownerId,
      action: 'catalogue.full_sync_started',
      target: workflow.id,
      meta: { language: 'en', requestId: c.get('requestId') },
    });
    return c.json({ ok: true, workflowId: workflow.id }, 202);
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/catalogue/full-sync/:id', async (c) => {
  try {
    const workflowId = c.req.param('id');
    const workflow = await c.env.CATALOGUE_SYNC.get(workflowId);
    const status = await workflow.status();
    if (
      status.status === 'errored' &&
      ((await catalogueRestartPending(c.env.DB, `workflow_${workflowId}`)) ||
        (await catalogueRestartPending(c.env.DB, `sync_${workflowId}`)))
    )
      return c.json({ ok: true, status: 'queued' }, 202);
    if (status.status === 'errored' || status.status === 'terminated')
      return c.json({ ok: false, error: 'catalogue_sync_failed' }, 503);
    return c.json({ ok: true, status: status.status }, status.status === 'complete' ? 200 : 202);
  } catch (error) {
    return apiFailure(c, error);
  }
});
// Prices the cards people own or hold in binders now, rather than waiting for the
// nightly run. The run fetches its own exchange rates if today's are missing.
browserApiRoutes.post('/prices/refresh', requireAdmin, async (c) => {
  try {
    const ownerId = sessionOwner(c);
    const rate = await c.env.AUTH_COORDINATOR.getByName(`prices:${ownerId}`).rateLimit(
      'price-refresh',
      6,
      24 * 60 * 60,
      Math.floor(Date.now() / 1000),
    );
    if (!rate.allowed) {
      c.header('retry-after', String(rate.retryAfter));
      return c.json({ ok: false, error: 'rate_limited' }, 429);
    }
    const body = z
      .object({ everyCard: z.boolean().optional() })
      .strict()
      .safeParse(
        c.req.header('content-length') === '0' || !c.req.header('content-type')
          ? {}
          : await parsedJson(c.req.raw),
      );
    if (!body.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    // "Every card" walks the whole catalogue as a chain of one-page runs (see
    // nextPriceChainLink); otherwise just the cards people own or hold in binders.
    const chainId = `prices-all-${crypto.randomUUID()}`;
    const workflow = body.data.everyCard
      ? await c.env.PRICE_SYNC.create({
          id: `${chainId}-p0`,
          params: { scope: 'catalogue', chain: { id: chainId, page: 0 } },
        })
      : await c.env.PRICE_SYNC.create({
          id: `prices-refresh-${crypto.randomUUID()}`,
          params: { scope: 'in-use' },
        });
    await logAudit(c.env.DB, {
      actor: ownerId,
      action: 'prices.refresh_started',
      target: workflow.id,
      meta: { requestId: c.get('requestId') },
    });
    return c.json({ ok: true, workflowId: workflow.id }, 202);
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/prices/refresh/:id', requireAdmin, async (c) => {
  try {
    const status = await (await c.env.PRICE_SYNC.get(c.req.param('id'))).status();
    if (status.status === 'errored' || status.status === 'terminated')
      return c.json({ ok: false, error: 'price_refresh_failed' }, 503);
    return c.json({ ok: true, status: status.status }, status.status === 'complete' ? 200 : 202);
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/catalogue/national/representatives', async (c) => {
  try {
    const parsed = nationalRepresentativeSourcesBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const representatives = await setNationalRepresentativesFromSources(
      c.env.DB,
      sessionOwner(c),
      parsed.data.choices,
    );
    await logAudit(c.env.DB, {
      actor: sessionOwner(c),
      action: 'catalogue.representatives_set',
      target: 'national-pokedex',
      meta: { count: representatives.length },
    });
    return c.json({
      ok: true,
      representatives,
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.put('/catalogue/national/:number/representative', async (c) => {
  try {
    const number = Number.parseInt(c.req.param('number'), 10);
    const parsed = nationalRepresentativeBody.safeParse(await parsedJson(c.req.raw));
    if (!Number.isInteger(number) || number < 1 || number > 1025 || !parsed.success)
      return c.json({ ok: false, error: 'invalid_body' }, 400);
    await setNationalPokedexRepresentative(c.env.DB, sessionOwner(c), number, parsed.data.cardId);
    return c.json({ ok: true });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/catalogue/:id', async (c) => {
  try {
    const operations = ownerOperations(c.env, sessionOwner(c));
    return c.json({
      ok: true,
      card: await operations.cardDetail(
        c.req.param('id'),
        c.req.query('includePokemonNumber') === 'true',
        c.req.query('includeArtRevision') === 'true',
        c.req.query('includeOrdered') === 'true',
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/sets', async (c) => {
  try {
    const { sets, codeClashes } = await ownerOperations(c.env, sessionOwner(c)).listSets();
    return c.json({ ok: true, sets, codeClashes });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.patch('/sets/:setId', requireAdmin, async (c) => {
  try {
    const parsed = setCodePatchRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    await ownerOperations(c.env, sessionOwner(c)).setSetCode(
      c.req.param('setId'),
      parsed.data.code,
    );
    const { sets, codeClashes } = await ownerOperations(c.env, sessionOwner(c)).listSets();
    return c.json({ ok: true, sets, codeClashes });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/illustrators', async (c) => {
  try {
    return c.json({ ok: true, illustrators: await listIllustrators(c.env.DB, sessionOwner(c)) });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.put('/illustrators/favorites', async (c) => {
  try {
    const parsed = illustratorFavoriteRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    await setIllustratorFavorite(c.env.DB, sessionOwner(c), parsed.data.name, parsed.data.favorite);
    return c.json({ ok: true });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/trainers', async (c) => {
  try {
    return c.json({ ok: true, trainers: await listTrainers(c.env.DB, sessionOwner(c)) });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.put('/trainers/favorites', async (c) => {
  try {
    const parsed = trainerFavoriteRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    await setFavorite(c.env.DB, sessionOwner(c), 'trainers', parsed.data.key, parsed.data.favorite);
    return c.json({ ok: true });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.put('/sets/favorites', async (c) => {
  try {
    const parsed = setFavoriteRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    await setFavorite(
      c.env.DB,
      sessionOwner(c),
      'sets',
      setFavoriteKey(parsed.data.setId, parsed.data.language),
      parsed.data.favorite,
    );
    return c.json({ ok: true });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/catalogue/facets/sets', async (c) => {
  const parsed = c.req.query('language')
    ? languageSchema.safeParse(c.req.query('language'))
    : undefined;
  if (parsed && !parsed.success) return c.json({ ok: false, error: 'invalid_filter' }, 400);
  try {
    return c.json({
      ok: true,
      sets: await listSetFacets(
        c.env.DB,
        sessionOwner(c),
        parsed?.success ? parsed.data : undefined,
        c.req.query('preview') === 'true',
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/catalogue/facets/species', async (c) => {
  const parsed = c.req.query('language')
    ? languageSchema.safeParse(c.req.query('language'))
    : undefined;
  if (parsed && !parsed.success) return c.json({ ok: false, error: 'invalid_filter' }, 400);
  try {
    return c.json({
      ok: true,
      species: await listSpeciesFacets(
        c.env.DB,
        sessionOwner(c),
        parsed?.success ? parsed.data : undefined,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.post('/catalogue/sync', requireAdmin, async (c) => {
  try {
    const parsed = syncBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    if (parsed.data.cards.some((card) => card.language !== parsed.data.language))
      return c.json({ ok: false, error: 'language_mismatch' }, 400);
    const result = await importCatalogueLanguage(c.env.DB, parsed.data);
    await logAudit(c.env.DB, {
      actor: sessionOwner(c),
      action: 'catalogue.sync',
      target: result.runId,
      meta: {
        language: parsed.data.language,
        imported: result.imported,
        inactive: result.inactive,
      },
    });
    return c.json({ ok: true, ...result }, 201);
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/catalogue/sync/runs', requireAdmin, async (c) => {
  try {
    const parsed = syncRunBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json(
      { ok: true, runId: await beginStagedCatalogueRun(c.env.DB, parsed.data.language) },
      201,
    );
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/catalogue/sync/runs/:id/cards', requireAdmin, async (c) => {
  try {
    const parsed = syncPageBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    await stageCatalogueCards(c.env.DB, c.req.param('id'), parsed.data.cards);
    return c.json({ ok: true, accepted: parsed.data.cards.length });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/catalogue/sync/runs/:id/finalize', requireAdmin, async (c) => {
  try {
    const parsed = syncFinalizeBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      ...(await applyStagedCatalogueRun(
        c.env.DB,
        c.req.param('id'),
        parsed.data.allowDestructiveDrop ?? false,
      )),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/catalogue/custom', async (c) => {
  try {
    const parsed = customCardBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const id = await createCustomCard(c.env.DB, sessionOwner(c), parsed.data);
    await logAudit(c.env.DB, {
      actor: sessionOwner(c),
      action: 'catalogue.custom.create',
      target: id,
    });
    return c.json({ ok: true, id }, 201);
  } catch (error) {
    return apiFailure(c, error);
  }
});

const fanArtImage = z
  .string()
  .min(4)
  .max(Math.ceil(FAN_ART_IMAGE_MAX_BYTES / 3) * 4);
const fanArtReplacement = z.object({ high: fanArtImage, low: fanArtImage }).strict();

function decodeFanArtImage(value: string): Uint8Array<ArrayBuffer> {
  try {
    return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  } catch {
    throw new ApplicationError('invalid_art_image', 400);
  }
}

browserApiRoutes.put('/catalogue/:cardId/fan-art', requireAdmin, async (c) => {
  try {
    const parsed = fanArtReplacement.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const cardId = c.req.param('cardId');
    const result = await replaceSharedFanArt(c.env.DB, c.env.ART, cardId, sessionOwner(c), {
      high: decodeFanArtImage(parsed.data.high),
      low: decodeFanArtImage(parsed.data.low),
    });
    return c.json({ ok: true, changed: result.changed });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.put('/collection/:cardId', async (c) => {
  try {
    const parsed = compatibleCollectionSetBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const ownerId = sessionOwner(c);
    const result = await ownerOperations(c.env, ownerId).setCollection(
      c.req.param('cardId'),
      parsed.data,
    );
    await logAudit(c.env.DB, {
      actor: ownerId,
      action: 'collection.set',
      target: c.req.param('cardId'),
      meta: { quantity: result.state.quantity, replayed: result.replayed },
    });
    return c.json({ ok: true, ...result });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/collection/:cardId/increment', async (c) => {
  try {
    const parsed = collectionIncrementBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const result = await ownerOperations(c.env, sessionOwner(c)).incrementCollection(
      c.req.param('cardId'),
      parsed.data,
    );
    return c.json({ ok: true, ...result });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.patch('/collection/:cardId/notes', async (c) => {
  try {
    const parsed = collectionNotesBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const result = await ownerOperations(c.env, sessionOwner(c)).patchCollectionNotes(
      c.req.param('cardId'),
      parsed.data,
    );
    return c.json({ ok: true, ...result });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.post('/collection/:cardId/remove', async (c) => {
  try {
    const parsed = collectionRemoveRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const state = await ownerOperations(c.env, sessionOwner(c)).removeCollectionCopy(
      c.req.param('cardId'),
      parsed.data,
    );
    return c.json({ ok: true, state });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/cards/:id/binder-matches', async (c) => {
  try {
    const binders = await ownerOperations(c.env, sessionOwner(c)).cardBinderMatches(
      c.req.param('id'),
    );
    return c.json({ ok: true, binders });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.post('/cards/:id/place', async (c) => {
  try {
    const parsed = cardPlaceRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const result = await ownerOperations(c.env, sessionOwner(c)).placeCard(
      c.req.param('id'),
      parsed.data.binderId,
      parsed.data.slotId,
      parsed.data.addCopy,
      parsed.data.expectedRevision,
      parsed.data.ordered,
    );
    return c.json({ ok: true, ...result });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/binders/inactive-targets', async (c) => {
  try {
    const targets = await ownerOperations(c.env, sessionOwner(c)).inactiveBinderTargets();
    return c.json({ ok: true, targets });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/binders', async (c) => {
  try {
    return c.json({
      ok: true,
      binders: await ownerOperations(c.env, sessionOwner(c)).listBinders(),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders', async (c) => {
  try {
    const parsed = createBinderBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json(
      {
        ok: true,
        binder: await ownerOperations(c.env, sessionOwner(c)).createBinder(
          parsed.data.name,
          parsed.data.layout,
          parsed.data.capacity,
        ),
      },
      201,
    );
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/cards', async (c) => {
  try {
    const parsed = binderCardsBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const result = await ownerOperations(c.env, sessionOwner(c)).addCardsToBinderVersion(
      c.req.param('id'),
      parsed.data.cardIds,
      parsed.data.expectedRevision,
    );
    return c.json({ ok: true, ...result });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.put('/binders/versions/:id/cards', async (c) => {
  try {
    const parsed = binderCardAssignmentsBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).setBinderSlots(
        c.req.param('id'),
        parsed.data.assignments,
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/binders/versions/:id', async (c) => {
  try {
    const result = await ownerOperations(c.env, sessionOwner(c)).binderVersion(
      c.req.param('id'),
      Math.max(0, Number.parseInt(c.req.query('page') ?? '0', 10) || 0),
      asPositiveInt(c.req.query('limit'), 1, 4),
    );
    return c.json({
      ok: true,
      binder: result,
      ...result,
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/binders/versions/:id/search', async (c) => {
  const input = binderSearchQuerySchema.safeParse(c.req.query());
  if (!input.success) return c.json({ ok: false, error: 'invalid_search' }, 400);
  try {
    return c.json({
      ok: true,
      ...(await searchBinderSpaces(c.env.DB, sessionOwner(c), c.req.param('id'), input.data)),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/binders/versions/:id/shortages', async (c) => {
  try {
    return c.json({
      ok: true,
      ...(await ownerOperations(c.env, sessionOwner(c)).binderShortages(
        c.req.param('id'),
        Math.max(0, Number.parseInt(c.req.query('offset') ?? '0', 10) || 0),
        asPositiveInt(c.req.query('limit'), 100, 100),
      )),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/binders/versions/:id/planner-summary', async (c) => {
  try {
    return c.json({
      ok: true,
      summary: await ownerOperations(c.env, sessionOwner(c)).binderPlannerSummary(
        c.req.param('id'),
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/binders/versions/:id/assignment-candidates', async (c) => {
  try {
    const parsed = binderAssignmentCandidatesQuerySchema.safeParse({
      page: Number(c.req.query('page')),
      row: Number(c.req.query('row')),
      column: Number(c.req.query('column')),
    });
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_query' }, 400);
    return c.json({
      ok: true,
      ...(await ownerOperations(c.env, sessionOwner(c)).binderAssignmentCandidates(
        c.req.param('id'),
        parsed.data,
      )),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.delete('/binders/versions/:id', async (c) => {
  try {
    const parsed = binderRevisionRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    await ownerOperations(c.env, sessionOwner(c)).discardBinderDraftVersion(
      c.req.param('id'),
      parsed.data.expectedRevision,
    );
    return c.json({ ok: true });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/clone', async (c) => {
  try {
    const parsed = binderRevisionRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json(
      {
        ok: true,
        binder: await ownerOperations(c.env, sessionOwner(c)).cloneBinderVersion(
          c.req.param('id'),
          parsed.data.expectedRevision,
        ),
      },
      201,
    );
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/activate', async (c) => {
  try {
    const parsed = binderRevisionRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).activateBinderVersion(
        c.req.param('id'),
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.put('/binders/versions/:id/slot', async (c) => {
  try {
    const parsed = binderSlotSetRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).setBinderSlot(
        c.req.param('id'),
        parsed.data,
        parsed.data.cardId,
        parsed.data.expectedRevision,
        parsed.data.copyChoice,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/swap', async (c) => {
  try {
    const parsed = binderSlotSwapRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).swapBinderSlots(
        c.req.param('id'),
        parsed.data.source,
        parsed.data.target,
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/arrange', async (c) => {
  try {
    const parsed = arrangementBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).arrangeBinderVersion(
        c.req.param('id'),
        parsed.data.mode,
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
// Adds blank pages in the middle of a binder; later pages move back as whole pages.
browserApiRoutes.post('/binders/versions/:id/pages/insert', async (c) => {
  try {
    const parsed = z
      .object({
        beforePosition: z.number().int().nonnegative(),
        count: z.number().int().min(1).max(20),
        expectedRevision: z.number().int().nonnegative(),
      })
      .strict()
      .safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json(
      {
        ok: true,
        binder: await ownerOperations(c.env, sessionOwner(c)).insertBlankBinderPages(
          c.req.param('id'),
          parsed.data.beforePosition,
          parsed.data.count,
          parsed.data.expectedRevision,
        ),
      },
      201,
    );
  } catch (error) {
    return apiFailure(c, error);
  }
});
// Marks exact-card pockets as holding copies the owner already has (see
// assignOwnedExactTargets); `apply: false` previews the pockets it would mark.
browserApiRoutes.post('/binders/versions/:id/assign-owned', async (c) => {
  try {
    const parsed = z
      .object({ expectedRevision: z.number().int().nonnegative(), apply: z.boolean() })
      .strict()
      .safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const result = await ownerOperations(c.env, sessionOwner(c)).assignOwnedExactTargets(
      c.req.param('id'),
      parsed.data.expectedRevision,
      parsed.data.apply,
    );
    return c.json({ ok: true, count: result.locations.length, locations: result.locations });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/pages', async (c) => {
  try {
    const parsed = binderRevisionRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json(
      {
        ok: true,
        binder: await ownerOperations(c.env, sessionOwner(c)).addBinderPage(
          c.req.param('id'),
          parsed.data.expectedRevision,
        ),
      },
      201,
    );
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.delete('/binders/versions/:id/pages/:pageId', async (c) => {
  try {
    const parsed = pageDeleteBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).deleteBinderPage(
        c.req.param('id'),
        c.req.param('pageId'),
        parsed.data.expectedRevision,
        parsed.data.confirmedTargetCount,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.put('/binders/versions/:id/pages/order', async (c) => {
  try {
    const parsed = pageOrderBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).reorderBinderPages(
        c.req.param('id'),
        parsed.data.pageIds,
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.put('/binders/versions/:id/pocket-target', async (c) => {
  try {
    const parsed = binderPocketPasteRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await pasteBinderPocket(c.env.DB, sessionOwner(c), c.req.param('id'), parsed.data),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/entries/paste/preview', async (c) => {
  try {
    const parsed = binderPasteRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      preview: await previewBinderPaste(c.env.DB, sessionOwner(c), c.req.param('id'), parsed.data),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/entries/paste', async (c) => {
  try {
    const parsed = binderPasteRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await pasteBinderCards(c.env.DB, sessionOwner(c), c.req.param('id'), parsed.data),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/entries/insert', async (c) => {
  try {
    const parsed = binderInsertRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).insertBinderEntries(
        c.req.param('id'),
        parsed.data.at,
        parsed.data.entries,
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/pages/fill', async (c) => {
  try {
    const parsed = binderFillPageRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await fillBinderPage(
        c.env.DB,
        sessionOwner(c),
        c.req.param('id'),
        parsed.data.page,
        { ...parsed.data.target, startsNewPage: false },
        parsed.data.expectedRevision,
        parsed.data.pages,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/entries/remove', async (c) => {
  try {
    const parsed = binderCompactRemoveRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).compactRemoveBinderEntry(
        c.req.param('id'),
        parsed.data.at,
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/entries/move', async (c) => {
  try {
    const parsed = binderOffsetMoveRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).moveBinderEntryByOffset(
        c.req.param('id'),
        parsed.data.from,
        parsed.data.offset,
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.put('/binders/versions/:id/rotation', async (c) => {
  try {
    const parsed = binderRotationRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const d = parsed.data;
    const operations = ownerOperations(c.env, sessionOwner(c));
    return c.json({
      ok: true,
      binder: await operations.setBinderSlotRotation(
        c.req.param('id'),
        d.at,
        d.rotation,
        d.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/orders', async (c) => {
  try {
    const query = binderOrdersQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ ok: false, error: 'invalid_filter' }, 400);
    const { q, offset } = query.data;
    return c.json({ ok: true, list: await listBinderOrders(c.env.DB, sessionOwner(c), q, offset) });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.put('/binders/versions/:id/order', async (c) => {
  try {
    const parsed = binderOrderRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const d = parsed.data;
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).setBinderOrderStatus(
        c.req.param('id'),
        d.at,
        d.cardId,
        d.status,
        d.expectedRevision,
        d.removeCopy,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.put('/binders/versions/:id/assignment', async (c) => {
  try {
    const parsed = binderAssignRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).setBinderEntryAssignment(
        c.req.param('id'),
        parsed.data.at,
        parsed.data.cardId,
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.put('/binders/versions/:id/page-break', async (c) => {
  try {
    const parsed = binderPageBreakRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).setBinderEntryPageBreak(
        c.req.param('id'),
        parsed.data.at,
        parsed.data.startsNewPage,
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.put('/binders/versions/:id/reserved-page', async (c) => {
  try {
    const parsed = binderReservePageRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).reserveBinderPage(
        c.req.param('id'),
        parsed.data.page,
        parsed.data.reserved,
        parsed.data.label ?? null,
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/binders/versions/:id/bookmarks', async (c) => {
  try {
    return c.json({
      ok: true,
      bookmarks: await ownerOperations(c.env, sessionOwner(c)).binderBookmarks(c.req.param('id')),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.put('/binders/versions/:id/bookmarks', async (c) => {
  try {
    const parsed = binderBookmarkSetRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      bookmark: await ownerOperations(c.env, sessionOwner(c)).setBinderBookmark(
        c.req.param('id'),
        parsed.data,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.delete('/binders/versions/:id/bookmarks/:bookmarkId', async (c) => {
  try {
    await ownerOperations(c.env, sessionOwner(c)).removeBinderBookmark(
      c.req.param('id'),
      c.req.param('bookmarkId'),
    );
    return c.json({ ok: true });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.put('/binders/versions/:id/capacity', async (c) => {
  try {
    const parsed = binderCapacityRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).resizeBinderCapacity(
        c.req.param('id'),
        parsed.data.capacity,
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/full-pokedex', async (c) => {
  try {
    const parsed = binderFullPokedexRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      binder: await ownerOperations(c.env, sessionOwner(c)).insertFullPokedex(
        c.req.param('id'),
        parsed.data.at,
        parsed.data.regionPageBreaks,
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/versions/:id/full-pokedex/preview', async (c) => {
  try {
    const parsed = binderFullPokedexRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      preview: await ownerOperations(c.env, sessionOwner(c)).previewFullPokedex(
        c.req.param('id'),
        parsed.data.at,
        parsed.data.regionPageBreaks,
        parsed.data.expectedRevision,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.post('/backups', async (c) => {
  try {
    const ownerId = sessionOwner(c);
    const rate = await c.env.AUTH_COORDINATOR.getByName(`backup:${ownerId}`).rateLimit(
      'create',
      1,
      BACKUP_CREATE_WINDOW_SECONDS,
      Math.floor(Date.now() / 1000),
    );
    if (!rate.allowed) {
      c.header('retry-after', String(rate.retryAfter));
      return c.json({ ok: false, error: 'rate_limited', requestId: c.get('requestId') }, 429);
    }
    const workflow = await c.env.BACKUP.create({
      id: await signedBackupWorkflowId('backup', ownerId, c.env.SESSION_SECRET),
      params: { ownerId, operation: 'create' },
    });
    return c.json({ ok: true, workflowId: workflow.id }, 202);
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/backups/workflows/:id', async (c) => {
  try {
    const workflowId = c.req.param('id');
    // A workflow instance never exposes the params it was created with, so
    // ownership is verified via the keyed-hash proof signedBackupWorkflowId
    // bound into the id itself, not a lookup - see that function's comment.
    if (
      !(await verifyBackupWorkflowOwner(
        workflowId,
        sessionOwner(c),
        c.env.SESSION_SECRET,
        c.env.SESSION_SECRET_PREV,
      ))
    )
      return c.json(
        { ok: false, error: 'backup_workflow_not_found', requestId: c.get('requestId') },
        404,
      );
    const workflow = await c.env.BACKUP.get(workflowId);
    const status = await workflow.status();
    if (status.status === 'complete') {
      const output = z
        .union([
          z
            .object({ id: z.string().min(1), checksum: z.string().regex(/^[a-f0-9]{64}$/u) })
            .strict(),
          z.object({ restored: z.literal(true), backupId: z.string().min(1) }).strict(),
        ])
        .safeParse(status.output);
      if (!output.success) throw new ApplicationError('backup_workflow_output_invalid', 500);
      return c.json({ ok: true, status: status.status, ...output.data });
    }
    if (status.status === 'errored' || status.status === 'terminated')
      return c.json({ ok: false, error: 'backup_failed', requestId: c.get('requestId') }, 503);
    return c.json({ ok: true, status: status.status }, 202);
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/backups/:id/restore', async (c) => {
  try {
    const ownerId = sessionOwner(c);
    const backupId = c.req.param('id');
    const workflow = await c.env.BACKUP.create({
      id: await signedBackupWorkflowId('restore', ownerId, c.env.SESSION_SECRET),
      params: { ownerId, operation: 'restore', backupId },
    });
    return c.json({ ok: true, workflowId: workflow.id }, 202);
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/desktop/pair', async (c) => {
  try {
    const parsed = pairBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json(
      { ok: true, code: await createPairCode(c.env.DB, sessionOwner(c), parsed.data.scopes) },
      201,
    );
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/desktop/tokens', async (c) => {
  try {
    return c.json({ ok: true, tokens: await listDesktopTokens(c.env.DB, sessionOwner(c)) });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.delete('/desktop/tokens/:id', async (c) => {
  try {
    const revoked = await revokeDesktopToken(c.env.DB, sessionOwner(c), c.req.param('id'));
    return revoked
      ? c.json({ ok: true })
      : c.json({ ok: false, error: 'desktop_token_not_found' }, 404);
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/art/manifest', async (c) => {
  try {
    const operations = ownerOperations(c.env, sessionOwner(c));
    return c.json({
      ok: true,
      ...(await operations.artManifest(
        c.req.query('cursor') ?? null,
        asPositiveInt(c.req.query('limit'), 100, 500),
      )),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/art/preview/:variant', async (c) => {
  try {
    const variant = c.req.param('variant');
    if (variant !== 'high' && variant !== 'low')
      return c.json({ ok: false, error: 'invalid_variant' }, 400);
    const source = c.req.query('source');
    if (!source) return c.json({ ok: false, error: 'invalid_art_source' }, 400);
    const response = await getTcgdexPreviewArtResponse(c.env.ART, source, variant);
    return response ?? c.json({ ok: false, error: 'art_not_found' }, 404);
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/art/:cardId/:variant', async (c) => {
  try {
    const operations = ownerOperations(c.env, sessionOwner(c));
    const variant = c.req.param('variant');
    if (variant !== 'high' && variant !== 'low')
      return c.json({ ok: false, error: 'invalid_variant' }, 400);
    const response = await operations.art(c.req.param('cardId'), variant, c.req.raw);
    return response ?? c.json({ ok: false, error: 'art_not_found' }, 404);
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.delete('/binders/:id', async (c) => {
  try {
    const parsed = deleteBinderBody.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    await ownerOperations(c.env, sessionOwner(c)).deleteBinder(
      c.req.param('id'),
      parsed.data.confirmationName,
    );
    return c.json({ ok: true });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.patch('/binders/:id', async (c) => {
  try {
    const parsed = binderDisplayPatchRequestSchema.safeParse(await parsedJson(c.req.raw));
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    const binder = await ownerOperations(c.env, sessionOwner(c)).patchBinderDisplay(
      c.req.param('id'),
      parsed.data,
    );
    return c.json({ ok: true, binder });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/binders/versions/:id/destinations', async (c) => {
  try {
    const parsed = binderDestinationsQuerySchema.safeParse({ cardId: c.req.query('cardId') });
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_query' }, 400);
    const destinations = await ownerOperations(c.env, sessionOwner(c)).binderInsertDestinations(
      c.req.param('id'),
      parsed.data.cardId,
    );
    return c.json({ ok: true, destinations });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.get('/binders/:id/activity', async (c) => {
  try {
    const ownerId = sessionOwner(c);
    const parsed = binderActivityQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_filter' }, 400);
    return c.json({
      ok: true,
      activity: await getBinderActivity(c.env.DB, ownerId, c.req.param('id'), parsed.data),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.post('/binders/:id/checkpoints', async (c) => {
  try {
    return c.json({
      ok: true,
      ...(await createBinderCheckpoint(c.env.DB, sessionOwner(c), c.req.param('id'))),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.use('/wanted*', requireSession);
browserApiRoutes.get('/wanted', async (c) => {
  try {
    const input = wantedQuerySchema.safeParse(c.req.query());
    if (!input.success) return c.json({ ok: false, error: 'invalid_filter' }, 400);
    return c.json({ ok: true, list: await listWanted(c.env.DB, sessionOwner(c), input.data) });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.get('/wanted/cards/:id', async (c) => {
  try {
    return c.json({
      ok: true,
      scopes: await wantedScopes(c.env.DB, sessionOwner(c), c.req.param('id')),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});
browserApiRoutes.put('/wanted', async (c) => {
  try {
    const input = wantedMutationSchema.safeParse(await parsedJson(c.req.raw));
    if (!input.success) return c.json({ ok: false, error: 'invalid_body' }, 400);
    return c.json({
      ok: true,
      scopes: await setWanted(
        c.env.DB,
        sessionOwner(c),
        input.data.cardId,
        input.data.binderId,
        input.data.wanted,
      ),
    });
  } catch (error) {
    return apiFailure(c, error);
  }
});

browserApiRoutes.use('/trainer-dex*', requireSession);
browserApiRoutes.get('/trainer-dex', async (c) => {
  try {
    return c.json({ ok: true, ...(await listTrainerDex(c.env.DB, sessionOwner(c))) });
  } catch (error) {
    return apiFailure(c, error);
  }
});

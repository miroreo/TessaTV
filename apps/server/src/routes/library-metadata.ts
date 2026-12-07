import { externalIdFor, type LibraryNode, type LibraryRepository, type MediaTypeId } from "@tessatv/domain";
import {
  applyIdentification,
  autoIdentifyLibrary,
  type MetadataProvidersByKind,
  normalizeSeriesTitle,
  parseTitleAndYear,
  syncSeriesEpisodeTitles,
} from "@tessatv/library";
import { type MetadataMediaKind, type MetadataProvider, toMetadataMediaKind } from "@tessatv/metadata";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

const idParams = z.object({ id: z.string() });
const providerField = z.string().min(1).optional();

/**
 * `toMetadataMediaKind` alone isn't enough here: "series" is also used for season
 * collection nodes, which aren't independently identifiable against a metadata provider —
 * only root-level nodes (movies, and top-level series) are.
 */
function toIdentifiableMediaKind(mediaType: MediaTypeId, parentId: string | null): MetadataMediaKind | null {
  if (parentId !== null) return null;
  return toMetadataMediaKind(mediaType);
}

/** Explicit `?provider=`/`{provider}` override wins; otherwise falls back to the default
 * provider for this media kind (movies -> TMDB, series -> TheTVDB, per providers config). */
function resolveProvider(
  providers: MetadataProvidersByKind,
  mediaKind: MetadataMediaKind,
  explicitProviderId: string | undefined,
): MetadataProvider | null {
  if (explicitProviderId) {
    return Object.values(providers).find((provider) => provider?.id === explicitProviderId) ?? null;
  }
  return providers[mediaKind] ?? null;
}

const DISABLED_RESPONSE = {
  error: "metadata_disabled",
  message: "No metadata provider configured for this media type — set TMDB_API_KEY and/or TVDB_API_KEY",
};

type Identifiable = { node: LibraryNode; mediaKind: MetadataMediaKind; provider: MetadataProvider };

export function registerLibraryMetadataRoutes(
  server: FastifyInstance,
  libraryRepository: LibraryRepository,
  metadataProviders: MetadataProvidersByKind,
): void {
  const app = server.withTypeProvider<ZodTypeProvider>();

  /** The node, its media kind and the provider to ask about it; or, having already sent the
   * 404/400/503 that explains why there's none, null. */
  async function loadIdentifiable(
    reply: FastifyReply,
    id: string,
    providerOverride: string | undefined,
  ): Promise<Identifiable | null> {
    const node = await libraryRepository.getNode(id);
    if (!node) {
      await reply.code(404).send({ error: "not_found" });
      return null;
    }
    const mediaKind = toIdentifiableMediaKind(node.mediaType, node.parentId);
    if (!mediaKind) {
      await reply.code(400).send({ error: "unsupported_media_type", mediaType: node.mediaType });
      return null;
    }
    const provider = resolveProvider(metadataProviders, mediaKind, providerOverride);
    if (!provider) {
      await reply.code(503).send(DISABLED_RESPONSE);
      return null;
    }
    return { node, mediaKind, provider };
  }

  app.get(
    "/api/library/:id/metadata/candidates",
    {
      schema: {
        params: idParams,
        querystring: z.object({
          year: z.coerce.number().int().optional(),
          provider: providerField,
          /** Free-text search, for when the folder name itself is a poor guess. */
          query: z.string().trim().min(1).optional(),
        }),
      },
    },
    async (request, reply) => {
      const identifiable = await loadIdentifiable(reply, request.params.id, request.query.provider);
      if (!identifiable) return reply;
      const { node, mediaKind, provider } = identifiable;

      // Searched by what the folder was called, not `node.title`: after a wrong match that is
      // already the wrong provider's canonical name, and re-searching it would find it again.
      const typed = request.query.query;
      const title = typed ?? normalizeSeriesTitle(node.sourceKey);
      const year = request.query.year ?? (typed ? null : parseTitleAndYear(node.sourceKey).year);
      const candidates = await provider.search({ title, year, mediaKind });
      return { provider: provider.id, source: node.sourceKey, query: title, items: candidates };
    },
  );

  app.post(
    "/api/library/:id/metadata/identify",
    { schema: { params: idParams, body: z.object({ externalId: z.string().min(1), provider: providerField }) } },
    async (request, reply) => {
      const identifiable = await loadIdentifiable(reply, request.params.id, request.body.provider);
      if (!identifiable) return reply;
      const { node, mediaKind, provider } = identifiable;

      const { externalId } = request.body;
      const details = await provider.fetchDetails(externalId, mediaKind);
      if (!details) {
        reply.code(404);
        return { error: "external_id_not_found" };
      }

      const identified = await applyIdentification(libraryRepository, node, provider.id, externalId, details);

      // A series' episodes take the new match's names now, not at the next import. Best effort:
      // the identify itself has already succeeded, and the scheduled sync retries.
      if (mediaKind === "series") {
        await syncSeriesEpisodeTitles(libraryRepository, provider, identified).catch((error: unknown) =>
          request.log.warn({ err: error }, "episode title sync after identify failed"),
        );
      }

      return { node: identified, details };
    },
  );

  app.get(
    "/api/library/:id/metadata",
    { schema: { params: idParams, querystring: z.object({ provider: providerField }) } },
    async (request, reply) => {
      const node = await libraryRepository.getNode(request.params.id);
      if (!node) {
        reply.code(404);
        return { error: "not_found" };
      }
      const mediaKind = toIdentifiableMediaKind(node.mediaType, node.parentId);
      const provider = mediaKind ? resolveProvider(metadataProviders, mediaKind, request.query.provider) : null;
      const existing = provider && externalIdFor(node, provider.id);
      if (!mediaKind || !provider || !existing) {
        reply.code(404);
        return { error: "not_identified" };
      }

      const details = await provider.fetchDetails(existing.providerId, mediaKind);
      if (!details) {
        reply.code(404);
        return { error: "external_id_not_found" };
      }
      return { details };
    },
  );

  app.post("/api/library/auto-identify", async (_request, reply) => {
    if (!metadataProviders.movie && !metadataProviders.series) {
      reply.code(503);
      return DISABLED_RESPONSE;
    }

    return autoIdentifyLibrary(libraryRepository, metadataProviders);
  });
}

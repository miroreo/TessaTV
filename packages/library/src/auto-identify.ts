import { externalIdFor, type LibraryNode, type LibraryRepository } from "@tessatv/domain";
import type { MetadataMediaKind, MetadataProvider } from "@tessatv/metadata";
import { applyIdentification, type NodeFailure, nodeFailure } from "./identify.js";
import { listIdentifiableRoots, type MetadataProvidersByKind } from "./metadata-sweep.js";

export interface AutoIdentifyMatch {
  readonly nodeId: string;
  readonly previousTitle: string;
  readonly matchedTitle: string;
  readonly externalId: string;
  readonly provider: string;
}

export interface AutoIdentifyMiss {
  readonly nodeId: string;
  readonly title: string;
}

export type AutoIdentifyError = NodeFailure;

export interface AutoIdentifySummary {
  readonly identified: readonly AutoIdentifyMatch[];
  readonly noMatch: readonly AutoIdentifyMiss[];
  readonly errors: readonly AutoIdentifyError[];
  readonly alreadyIdentified: number;
  /** Nodes whose media kind has no provider configured (e.g. TVDB_API_KEY unset). */
  readonly unavailable: number;
}

async function identifyOne(
  repository: LibraryRepository,
  provider: MetadataProvider,
  node: LibraryNode,
  mediaKind: MetadataMediaKind,
): Promise<AutoIdentifyMatch | null> {
  const candidates = await provider.search({ title: node.title, year: null, mediaKind });
  const topMatch = candidates[0];
  if (!topMatch) return null;

  const details = await provider.fetchDetails(topMatch.externalId, mediaKind);
  if (!details) return null;

  await applyIdentification(repository, node, provider.id, topMatch.externalId, details);

  return {
    nodeId: node.id,
    previousTitle: node.title,
    matchedTitle: details.title,
    externalId: topMatch.externalId,
    provider: provider.id,
  };
}

/**
 * Sweeps every root-level library node that doesn't already have an external id from its
 * kind's provider, searches by title, and auto-applies the top-ranked candidate. Movies
 * and series can use different providers (e.g. TMDB for movies, TheTVDB for TV numbering
 * accuracy) — nothing here is provider-specific, so adding a third media kind/provider
 * later needs no changes beyond a new map entry.
 *
 * A failure on one node (e.g. a transient network error calling the provider) is recorded
 * in `errors` and does not abort the rest of the sweep — losing 55 already-identified
 * items because the 56th request hit a network blip would be worse than the failure itself.
 */
export async function autoIdentifyLibrary(
  repository: LibraryRepository,
  providers: MetadataProvidersByKind,
): Promise<AutoIdentifySummary> {
  const { roots, unavailable } = await listIdentifiableRoots(repository, providers);
  const identified: AutoIdentifyMatch[] = [];
  const noMatch: AutoIdentifyMiss[] = [];
  const errors: AutoIdentifyError[] = [];
  let alreadyIdentified = 0;

  for (const { node, mediaKind, provider } of roots) {
    if (externalIdFor(node, provider.id)) {
      alreadyIdentified++;
      continue;
    }

    try {
      const match = await identifyOne(repository, provider, node, mediaKind);
      if (match) {
        identified.push(match);
      } else {
        noMatch.push({ nodeId: node.id, title: node.title });
      }
    } catch (error) {
      errors.push(nodeFailure(node, error));
    }
  }

  return { identified, noMatch, errors, alreadyIdentified, unavailable };
}

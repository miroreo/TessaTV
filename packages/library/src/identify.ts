import { errorMessage, type ExternalId, type LibraryNode, type LibraryRepository, sortTitleFor } from "@tessatv/domain";
import type { MetadataDetails } from "@tessatv/metadata";

/** One root node a metadata sweep couldn't process; the sweep records it and moves on. */
export interface NodeFailure {
  readonly nodeId: string;
  readonly title: string;
  readonly message: string;
}

export function nodeFailure(node: LibraryNode, error: unknown): NodeFailure {
  return { nodeId: node.id, title: node.title, message: errorMessage(error) };
}

/**
 * Records `providerExternalId` as the node's id at `providerId` (replacing any earlier one from
 * that provider) and takes the provider's title. Shared by auto-identify and the manual
 * identify route, so both write a match the same way. Returns the node as saved.
 */
export async function applyIdentification(
  repository: LibraryRepository,
  node: LibraryNode,
  providerId: string,
  providerExternalId: string,
  details: Pick<MetadataDetails, "title">,
): Promise<LibraryNode> {
  const externalIds: ExternalId[] = [
    ...node.externalIds.filter((externalId) => externalId.provider !== providerId),
    { provider: providerId, entityType: "library_node", entityId: node.id, providerId: providerExternalId },
  ];
  const updated: LibraryNode = {
    ...node,
    title: details.title,
    sortTitle: sortTitleFor(details.title),
    externalIds,
    updatedAt: new Date(),
  };
  await repository.updateNode(updated);
  return updated;
}

import type { ExternalId } from "./external-id.js";
import type { MediaTypeId } from "./media-type.js";

/**
 * "collection" nodes only ever have child LibraryNodes (e.g. a Series, or a Season).
 * "leaf" nodes own exactly one Unit and have no children (e.g. a Movie, or an Episode).
 * This single recursive shape covers both a flat Movie and a deep Series->Season->Episode
 * tree without separate Movie/Series/Season/Episode types.
 */
export type LibraryNodeKind = "collection" | "leaf";

export interface LibraryNode {
  readonly id: string;
  readonly mediaType: MediaTypeId;
  readonly kind: LibraryNodeKind;
  readonly parentId: string | null;
  readonly title: string;
  readonly sortTitle: string;
  /**
   * A stable identity for matching this node back to where it came from (e.g. the scanned
   * folder name), set once at creation and never touched by identification. `title` gets
   * overwritten with a provider's canonical name on identify — matching new import scans
   * against `title` instead of this would silently create a duplicate node every time a
   * previously-identified item's folder is rescanned.
   */
  readonly sourceKey: string;
  /**
   * Other source folder names that now belong to this node: when two folders turn out to be
   * the same show and get merged, the survivor keeps the other's `sourceKey` here so the next
   * scan of that folder lands on it instead of recreating the series it was merged into.
   */
  readonly sourceAliases?: readonly string[];
  readonly externalIds: readonly ExternalId[];
  readonly monitored: boolean;
  readonly qualityProfileId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** How a title sorts: case-insensitively. One place, so every writer of `sortTitle` agrees. */
export function sortTitleFor(title: string): string {
  return title.toLowerCase();
}

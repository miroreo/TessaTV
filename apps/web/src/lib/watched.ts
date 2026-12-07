import { api } from "./api.js";

/** Marks episodes or movies watched or unwatched, in viewing order. */
export function setWatched(unitIds: readonly string[], watched: boolean): Promise<void> {
  return api<void>(fetch, "/api/progress/watched", { method: "POST", body: JSON.stringify({ unitIds, watched }) });
}

/** Discards a saved position, so the next play starts from the beginning. */
export function forgetPosition(unitId: string): Promise<void> {
  return api<void>(fetch, `/api/progress/${unitId}/position`, { method: "DELETE" });
}

/** Saves a playback position. Best effort: the next report retries, so a failure is dropped.
 * `keepalive` lets the request finish while the page unloads. */
export function saveProgress(
  unitId: string,
  progress: { positionSeconds: number; durationSeconds: number; ended?: boolean },
  { keepalive = false } = {},
): void {
  void fetch(`/api/progress/${unitId}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(progress),
    keepalive,
  }).catch(() => {});
}

/** Stops a transcode the player no longer needs. Best effort: the server reaps idle ones anyway. */
export function endTranscode(transcodeId: string, { keepalive = false } = {}): void {
  void fetch(`/api/transcodes/${transcodeId}`, { method: "DELETE", keepalive }).catch(() => {});
}

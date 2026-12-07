import type { ImportedWatchProgress, WatchProgress, WatchProgressRepository } from "@tessatv/domain";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Database } from "./db.js";
import { heldWatchHistory, watchProgress } from "./schema.js";

function toDomain(row: typeof watchProgress.$inferSelect): WatchProgress {
  return {
    userId: row.userId,
    unitId: row.unitId,
    positionSeconds: row.positionSeconds,
    durationSeconds: row.durationSeconds,
    completed: row.completed,
    watchedAt: row.watchedAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * The `on conflict do update` set that merges an incoming progress row into a stored one: the
 * newer row's position wins, and the watched-at and updated-at times only move forward. Shared
 * by the progress table and the history held for users who haven't signed in yet.
 */
function progressMergeSet(table: typeof watchProgress | typeof heldWatchHistory) {
  const newerWins = (column: AnyPgColumn) =>
    sql`case when excluded.updated_at > ${table.updatedAt} then excluded.${sql.identifier(column.name)} else ${column} end`;
  return {
    positionSeconds: newerWins(table.positionSeconds),
    durationSeconds: sql`coalesce(${newerWins(table.durationSeconds)}, ${table.durationSeconds}, excluded.duration_seconds)`,
    completed: newerWins(table.completed),
    watchedAt: sql`greatest(${table.watchedAt}, excluded.watched_at)`,
    updatedAt: sql`greatest(${table.updatedAt}, excluded.updated_at)`,
  };
}

export class DrizzleWatchProgressRepository implements WatchProgressRepository {
  constructor(private readonly db: Database) {}

  async get(userId: string, unitId: string): Promise<WatchProgress | null> {
    const [row] = await this.db
      .select()
      .from(watchProgress)
      .where(and(eq(watchProgress.userId, userId), eq(watchProgress.unitId, unitId)));
    return row ? toDomain(row) : null;
  }

  async save(progress: WatchProgress): Promise<void> {
    const values = {
      positionSeconds: progress.positionSeconds,
      durationSeconds: progress.durationSeconds,
      completed: progress.completed,
      updatedAt: progress.updatedAt,
    };
    await this.db
      .insert(watchProgress)
      .values({ userId: progress.userId, unitId: progress.unitId, ...values, watchedAt: progress.watchedAt })
      .onConflictDoUpdate({
        target: [watchProgress.userId, watchProgress.unitId],
        // `greatest` ignores nulls, so a rewatch's save can't clear "watched".
        set: { ...values, watchedAt: sql`greatest(${watchProgress.watchedAt}, excluded.watched_at)` },
      });
  }

  async markWatched(userId: string, unitIds: readonly string[], at: Date): Promise<void> {
    if (unitIds.length === 0) return;
    const rows = unitIds.map((unitId, order) => {
      const when = new Date(at.getTime() + order);
      return { userId, unitId, positionSeconds: 0, durationSeconds: null, completed: true, watchedAt: when, updatedAt: when };
    });
    await this.db
      .insert(watchProgress)
      .values(rows)
      .onConflictDoUpdate({
        target: [watchProgress.userId, watchProgress.unitId],
        set: {
          // At the end, where it's known.
          positionSeconds: sql`coalesce(${watchProgress.durationSeconds}, ${watchProgress.positionSeconds})`,
          completed: true,
          watchedAt: sql`greatest(${watchProgress.watchedAt}, excluded.watched_at)`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
  }

  async markUnwatched(userId: string, unitIds: readonly string[]): Promise<void> {
    if (unitIds.length === 0) return;
    await this.db
      .update(watchProgress)
      .set({ positionSeconds: 0, completed: false, watchedAt: null })
      .where(and(eq(watchProgress.userId, userId), inArray(watchProgress.unitId, [...unitIds])));
  }

  async forgetPosition(userId: string, unitId: string): Promise<void> {
    await this.db
      .update(watchProgress)
      .set({ positionSeconds: 0, completed: false })
      .where(and(eq(watchProgress.userId, userId), eq(watchProgress.unitId, unitId)));
  }

  async listRecent(userId: string, limit: number): Promise<WatchProgress[]> {
    const rows = await this.db
      .select()
      .from(watchProgress)
      .where(eq(watchProgress.userId, userId))
      .orderBy(desc(watchProgress.updatedAt))
      .limit(limit);
    return rows.map(toDomain);
  }

  async listForUnits(userId: string, unitIds: readonly string[]): Promise<WatchProgress[]> {
    if (unitIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(watchProgress)
      .where(and(eq(watchProgress.userId, userId), inArray(watchProgress.unitId, [...unitIds])));
    return rows.map(toDomain);
  }

  async importHistory(userId: string, entries: readonly ImportedWatchProgress[]): Promise<void> {
    if (entries.length === 0) return;
    await this.db
      .insert(watchProgress)
      .values(entries.map((entry) => ({ userId, ...entry })))
      .onConflictDoUpdate({
        target: [watchProgress.userId, watchProgress.unitId],
        set: progressMergeSet(watchProgress),
      });
  }

  async holdHistory(username: string, entries: readonly ImportedWatchProgress[]): Promise<void> {
    if (entries.length === 0) return;
    await this.db
      .insert(heldWatchHistory)
      .values(entries.map((entry) => ({ usernameLower: username.toLowerCase(), ...entry })))
      .onConflictDoUpdate({
        target: [heldWatchHistory.usernameLower, heldWatchHistory.unitId],
        set: progressMergeSet(heldWatchHistory),
      });
  }

  async claimHeldHistory(username: string, userId: string): Promise<number> {
    const key = username.toLowerCase();
    return this.db.transaction(async (tx) => {
      const held = await tx.select().from(heldWatchHistory).where(eq(heldWatchHistory.usernameLower, key));
      if (held.length === 0) return 0;
      await new DrizzleWatchProgressRepository(tx as unknown as Database).importHistory(
        userId,
        held.map((row) => ({
          unitId: row.unitId,
          positionSeconds: row.positionSeconds,
          durationSeconds: row.durationSeconds,
          completed: row.completed,
          watchedAt: row.watchedAt,
          updatedAt: row.updatedAt,
        })),
      );
      await tx.delete(heldWatchHistory).where(eq(heldWatchHistory.usernameLower, key));
      return held.length;
    });
  }
}

import { and, eq, isNull } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { Database } from "../client";
import { tofuState } from "../schema/tofu-state";

export interface TofuStateRow {
  id: string;
  projectId: string;
  data: string | null;
  lockId: string | null;
  lockInfo: string | null;
}

export interface TofuLockAcquisition {
  acquired: boolean;
  /** The current holder when acquisition was refused, for the 423 body. */
  holder: { lockId: string; lockInfo: string | null } | null;
}

/**
 * OpenTofu remote state. The protocol is the built-in `http` backend: clients
 * GET/POST the state document and LOCK/UNLOCK with an opaque lock ID. Every
 * claim here is a single atomic statement, so two concurrent applies cannot
 * both win — the loser receives the holder's info instead.
 */
export function createTofuStateRepo(db: Database) {
  return {
    /** The row for a project, or null when the backend was never written. */
    async getState(projectId: string): Promise<TofuStateRow | null> {
      const [row] = await db
        .select()
        .from(tofuState)
        .where(eq(tofuState.projectId, projectId))
        .limit(1);
      return row ?? null;
    },

    /**
     * Upsert the state document. The lock is deliberately untouched: the
     * client holds it while pushing, and this must not drop it mid-apply.
     */
    async updateState(projectId: string, data: string): Promise<TofuStateRow> {
      const [row] = await db
        .insert(tofuState)
        .values({ id: `tfs_${randomUUID()}`, projectId, data })
        .onConflictDoUpdate({
          target: tofuState.projectId,
          set: { data, updatedAt: new Date() },
        })
        .returning();
      return row;
    },

    /** Purge the whole row (rare: explicit client request, project admin). */
    async deleteState(projectId: string): Promise<void> {
      await db.delete(tofuState).where(eq(tofuState.projectId, projectId));
    },

    /**
     * Acquire the lock, atomically:
     *   • a row already holding THIS lock ID → a refresh, still acquired;
     *   • an unlocked row (or no row) → claimed, lock minted in the same
     *     statement that would otherwise have been refused;
     *   • a row holding someone else's ID → refused, holder returned.
     */
    async acquireLock(
      projectId: string,
      lockId: string,
      lockInfo: string,
    ): Promise<TofuLockAcquisition> {
      const refreshed = await db
        .update(tofuState)
        .set({ lockInfo, updatedAt: new Date() })
        .where(and(eq(tofuState.projectId, projectId), eq(tofuState.lockId, lockId)))
        .returning();
      if (refreshed.length === 1) return { acquired: true, holder: null };

      const claimed = await db
        .insert(tofuState)
        .values({ id: `tfs_${randomUUID()}`, projectId, lockId, lockInfo })
        .onConflictDoUpdate({
          target: tofuState.projectId,
          set: { lockId, lockInfo, updatedAt: new Date() },
          setWhere: isNull(tofuState.lockId),
        })
        .returning();
      if (claimed.length === 1) return { acquired: true, holder: null };

      const [row] = await db
        .select()
        .from(tofuState)
        .where(eq(tofuState.projectId, projectId))
        .limit(1);
      return {
        acquired: false,
        holder: row?.lockId ? { lockId: row.lockId, lockInfo: row.lockInfo } : null,
      };
    },

    /**
     * Release only on an exact ID match. A mismatch (stale client, lost
     * memory) leaves the lock untouched — force-breaking is a deliberate
     * admin act, not a side effect of a wrong ID.
     */
    async releaseLock(projectId: string, lockId: string): Promise<boolean> {
      const released = await db
        .update(tofuState)
        .set({ lockId: null, lockInfo: null, updatedAt: new Date() })
        .where(and(eq(tofuState.projectId, projectId), eq(tofuState.lockId, lockId)))
        .returning();
      return released.length === 1;
    },
  };
}

export type TofuStateRepo = ReturnType<typeof createTofuStateRepo>;

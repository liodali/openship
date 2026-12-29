import { and, asc, eq, like } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../client";
import { pulumiStateObject } from "../schema/pulumi-state";

export interface PulumiStateObjectRow {
  id: string;
  projectId: string;
  key: string;
  data: Uint8Array;
  etag: string;
  size: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface PulumiStateObjectMeta {
  key: string;
  etag: string;
  size: number;
  updatedAt: Date;
}

/** ETag for an object payload: sha256 hex — stable across identical writes. */
export function etagFor(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Pulumi remote state — the platform's implementation of the S3 wire protocol
 * (the four operations Pulumi's `s3://` backend uses: list, get, put, delete).
 * Objects are opaque bytes keyed by project + key; locks are ordinary objects
 * whose lifetime Pulumi manages by creating and deleting them.
 */
export function createPulumiStateRepo(db: Database) {
  return {
    /** The object, or null when it does not exist. */
    async getObject(projectId: string, key: string): Promise<PulumiStateObjectRow | null> {
      const [row] = await db
        .select()
        .from(pulumiStateObject)
        .where(and(eq(pulumiStateObject.projectId, projectId), eq(pulumiStateObject.key, key)))
        .limit(1);
      return row ?? null;
    },

    /** Create or replace an object (an idempotent S3 PUT). */
    async putObject(projectId: string, key: string, data: Uint8Array): Promise<PulumiStateObjectRow> {
      const etag = etagFor(data);
      const [row] = await db
        .insert(pulumiStateObject)
        .values({
          id: `pso_${randomUUID()}`,
          projectId,
          key,
          data,
          etag,
          size: data.byteLength,
        })
        .onConflictDoUpdate({
          target: [pulumiStateObject.projectId, pulumiStateObject.key],
          set: { data, etag, size: data.byteLength, updatedAt: new Date() },
        })
        .returning();
      return row;
    },

    /** Delete an object. Returns false when it did not exist (S3 delete is idempotent too). */
    async deleteObject(projectId: string, key: string): Promise<boolean> {
      const rows = await db
        .delete(pulumiStateObject)
        .where(and(eq(pulumiStateObject.projectId, projectId), eq(pulumiStateObject.key, key)))
        .returning();
      return rows.length > 0;
    },

    /** Keys under a prefix, ordered by key (ListObjectsV2 semantics, recursive). */
    async listObjects(projectId: string, prefix: string): Promise<PulumiStateObjectMeta[]> {
      const rows = await db
        .select({
          key: pulumiStateObject.key,
          etag: pulumiStateObject.etag,
          size: pulumiStateObject.size,
          updatedAt: pulumiStateObject.updatedAt,
        })
        .from(pulumiStateObject)
        .where(
          and(
            eq(pulumiStateObject.projectId, projectId),
            prefix ? like(pulumiStateObject.key, escapeLike(prefix) + "%") : undefined,
          ),
        )
        .orderBy(asc(pulumiStateObject.key));
      return rows;
    },

    /** Remove everything under a prefix (stack removal). Returns the deleted count. */
    async deleteByPrefix(projectId: string, prefix: string): Promise<number> {
      const keys = await this.listObjects(projectId, prefix);
      let deleted = 0;
      for (const meta of keys) {
        if (await this.deleteObject(projectId, meta.key)) deleted++;
      }
      return deleted;
    },
  };
}

/** LIKE wildcards in object keys must match literally. */
function escapeLike(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (ch) => "\\" + ch);
}

import { customType, integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { project } from "./project";

/** Drizzle has no built-in bytea column; both pg and PGlite accept Uint8Array. */
const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

/**
 * Pulumi remote state — the platform's implementation of the S3 wire protocol
 * (the four operations Pulumi's `s3://` backend uses: list, get, put, delete).
 * One row per object, keyed by project + object key: Pulumi addresses its
 * state as `s3://openship/<projectId>` with `.pulumi/…` keys underneath, so a
 * project token can only ever reach its own objects.
 *
 * Unlike `tofuState` (one document per project), Pulumi writes many small
 * objects — stack state, backup/history blobs, lock files — and manages lock
 * lifetime itself by creating and deleting them. The server never interprets
 * the bytes.
 */
export const pulumiStateObject = pgTable(
  "pulumi_state_objects",
  {
    id: text("id").primaryKey(), // "pso_..."
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),

    /** Object key, relative to the project prefix (no bucket segment). */
    key: text("key").notNull(),

    /** Object bytes, verbatim. Pulumi state is opaque to the server. */
    data: bytea("data").notNull(),

    /** Content hash returned in ETag headers (sha256 hex, quoted by the wire layer). */
    etag: text("etag").notNull(),
    size: integer("size").notNull(),

    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("pulumi_state_objects_project_key_uq").on(table.projectId, table.key)],
);

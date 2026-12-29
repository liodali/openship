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

/**
 * Issued Pulumi state credentials — the SigV4 secrets a Pulumi operator uses
 * for ONE project's state backend (docs/pulumi-integration-plan.md §10).
 *
 * Each row is revocable and expirable: the wire layer verifies a request only
 * against ACTIVE rows for the project, so revoking (or expiry passing) makes
 * the next request fail closed. The raw secret is returned exactly once at
 * mint; it is stored both hashed (identity) and encrypted (the AES-256-GCM
 * instance cipher) — the encrypted form is what SigV4 verification decrypts.
 */
export const pulumiStateCredential = pgTable(
  "pulumi_state_credentials",
  {
    id: text("id").primaryKey(), // "psc_..."
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),

    name: text("name").notNull(),

    /** sha256 hex of the raw secret — identifies without revealing. */
    secretHash: text("secret_hash").notNull(),
    /** "enc1:…" — the raw secret under the instance cipher, decrypted for SigV4 checks. */
    encryptedSecret: text("encrypted_secret").notNull(),

    /** null = does not expire. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),

    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("pulumi_state_credentials_project_name_uq").on(table.projectId, table.name)],
);

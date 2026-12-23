import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { project } from "./project";

/**
 * OpenTofu remote state — the platform's implementation of the built-in
 * `http` backend protocol. One row per project: the state document verbatim
 * (stored exactly as the client pushed it, so pulls are byte-identical) plus
 * the current lock.
 *
 * The lock is what makes two applies race-safe: the protocol hands out an
 * opaque lock ID; a second client either re-uses that ID (its own lock) or
 * receives the holding lock's info to report (or force-break, deliberately).
 */
export const tofuState = pgTable("tofu_state", {
  id: text("id").primaryKey(), // "tfs_..."
  projectId: text("project_id")
    .notNull()
    .references(() => project.id, { onDelete: "cascade" }),

  /** The state document, verbatim. null = initialized backend, no state yet. */
  data: text("data"),

  /** Opaque lock ID minted by the platform; null = unlocked. */
  lockId: text("lock_id"),
  /** The lock holder's info JSON (who/operation/created), returned to rivals. */
  lockInfo: text("lock_info"),

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

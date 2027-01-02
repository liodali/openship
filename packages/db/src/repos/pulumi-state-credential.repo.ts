import { and, asc, eq, gt, isNull, or } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { Database } from "../client";
import { pulumiStateCredential } from "../schema/pulumi-state";

export interface PulumiStateCredentialRow {
  id: string;
  projectId: string;
  name: string;
  secretHash: string;
  encryptedSecret: string;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

/** A credential that can still authenticate: not revoked, not expired. */
export function isActiveCredential(row: {
  revokedAt: Date | null;
  expiresAt: Date | null;
}): boolean {
  if (row.revokedAt !== null) return false;
  if (row.expiresAt !== null && row.expiresAt.getTime() <= Date.now()) return false;
  return true;
}

export interface CreatePulumiStateCredentialInput {
  projectId: string;
  name: string;
  /** sha256 hex of the raw secret — identity without disclosure. */
  secretHash: string;
  /** The raw secret under the instance cipher ("enc1:…"), decrypted for SigV4 checks. */
  encryptedSecret: string;
  expiresAt: Date | null;
}

/**
 * Issued Pulumi state credentials for one project. The wire layer decrypts the
 * active rows' secrets as SigV4 verification candidates; revoking or expiring
 * a row removes it from that set — the next request fails closed.
 */
export function createPulumiStateCredentialRepo(db: Database) {
  return {
    /** Mint a credential. The raw secret is returned once by the caller; here
     *  it is only ever persisted hashed + encrypted. */
    async create(input: CreatePulumiStateCredentialInput): Promise<PulumiStateCredentialRow> {
      const [row] = await db
        .insert(pulumiStateCredential)
        .values({
          id: `psc_${randomUUID()}`,
          projectId: input.projectId,
          name: input.name,
          secretHash: input.secretHash,
          encryptedSecret: input.encryptedSecret,
          expiresAt: input.expiresAt,
        })
        .returning();
      return row;
    },

    /** All active credentials for a project, oldest first (stable candidates). */
    async listActive(projectId: string): Promise<PulumiStateCredentialRow[]> {
      const now = new Date();
      return db
        .select()
        .from(pulumiStateCredential)
        .where(
          and(
            eq(pulumiStateCredential.projectId, projectId),
            isNull(pulumiStateCredential.revokedAt),
            or(isNull(pulumiStateCredential.expiresAt), gt(pulumiStateCredential.expiresAt, now)),
          ),
        )
        .orderBy(asc(pulumiStateCredential.createdAt));
    },

    /** Every credential for a project, including revoked/expired — listing view. */
    async listAll(projectId: string): Promise<PulumiStateCredentialRow[]> {
      return db
        .select()
        .from(pulumiStateCredential)
        .where(eq(pulumiStateCredential.projectId, projectId))
        .orderBy(asc(pulumiStateCredential.createdAt));
    },

    async findById(projectId: string, credentialId: string): Promise<PulumiStateCredentialRow | null> {
      const [row] = await db
        .select()
        .from(pulumiStateCredential)
        .where(
          and(
            eq(pulumiStateCredential.projectId, projectId),
            eq(pulumiStateCredential.id, credentialId),
          ),
        )
        .limit(1);
      return row ?? null;
    },

    /** Revoke by stamping the timestamp; already-revoked rows stay untouched. */
    async revoke(projectId: string, credentialId: string): Promise<boolean> {
      const rows = await db
        .update(pulumiStateCredential)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(pulumiStateCredential.projectId, projectId),
            eq(pulumiStateCredential.id, credentialId),
            isNull(pulumiStateCredential.revokedAt),
          ),
        )
        .returning();
      return rows.length > 0;
    },
  };
}

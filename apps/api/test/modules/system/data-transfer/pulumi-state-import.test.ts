/**
 * Regression test (P1): a project import that REMAPS the project id must also
 * remap the leading project-id prefix of every Pulumi state-object key.
 *
 * Pulumi addresses state as s3://openship/<projectId>/…, so the stored key's
 * leading segment is the id of the project that minted it. Destination
 * credentials are minted for the DESTINATION id — without the key remap the
 * imported checkpoints, history blobs and locks sit under the source prefix
 * and become unreachable (every read 404s).
 *
 * The flow is the real one: planProjectImport (the real import planner, with
 * the destination project resolved through the slug match) followed by a real
 * database restore (restoreSubgraph, merge mode with project overwrite —
 * production project imports refuse wipe). The file's Pulumi payloads arrive
 * as base64 strings, exactly as the transfer codec puts them on the wire.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Buffer } from "node:buffer";
import { db, schema, DUMP_FORMAT_VERSION, restoreSubgraph } from "@repo/db";
import type { ImportContext } from "../../../../src/modules/system/data-transfer/project-import";
import { planProjectImport } from "../../../../src/modules/system/data-transfer/project-import";
import type { DataTransferFile } from "../../../../src/modules/system/data-transfer/types";

const ORG_DEST = "org_dest";
const USER_DEST = "user_dest";
const PROJECT_SRC = "proj_src";
const PROJECT_DST = "proj_dst";

const checkpointBytes = (seed: number): Uint8Array => {
  const bytes = new Uint8Array(64);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * seed) % 251;
  return bytes;
};

const wireFile = (): DataTransferFile => {
  // Checkpoint payloads travel base64 on the wire (the transfer codec); the
  // restore decodes them back to bytes before insert.
  const live = Buffer.from(checkpointBytes(7)).toString("base64");
  const backup = Buffer.from(checkpointBytes(11)).toString("base64");
  return {
    kind: "openship-project-export",
    envelopeVersion: 4,
    createdAt: "2027-01-02T00:00:00.000Z",
    sourceDriver: "pglite",
    dump: {
      formatVersion: DUMP_FORMAT_VERSION,
      exportedAt: "2027-01-02T00:00:00.000Z",
      sourceDriver: "pglite",
      scope: { kind: "project", projectId: PROJECT_SRC },
      tables: {
        project: [
          {
            id: PROJECT_SRC,
            organizationId: "org_src",
            groupId: "group_src",
            name: "Imported",
            slug: "imported-proj",
            environmentName: "production",
            environmentSlug: "production",
            environmentType: "server",
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
        project_app: [
          {
            id: "group_src",
            organizationId: "org_src",
            name: "Imported",
            slug: "imported-proj",
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
        pulumi_state_objects: [
          {
            id: "pso_1",
            projectId: PROJECT_SRC,
            key: `${PROJECT_SRC}/.pulumi/stacks/prod/state.json`,
            data: live,
            etag: "etag-live",
            size: checkpointBytes(7).byteLength,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
          {
            id: "pso_2",
            projectId: PROJECT_SRC,
            key: `${PROJECT_SRC}/.pulumi/stacks/prod/state.json.bak`,
            data: backup,
            etag: "etag-bak",
            size: checkpointBytes(11).byteLength,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
      },
    },
    secrets: null,
  };
};

const selection = {
  scope: "projects" as const,
  projectIds: [PROJECT_SRC],
  projectActions: { [PROJECT_SRC]: "overwrite" as const },
  includeSecrets: false,
};

const context: ImportContext = { organizationId: ORG_DEST, userId: USER_DEST };

beforeAll(async () => {
  // The DESTINATION: its own org, user, and an existing project whose SLUG
  // matches the source group's — the planner resolves the import onto it and
  // remaps proj_src → proj_dst (the reviewer's id-changing scenario).
  await db.insert(schema.organization).values({
    id: ORG_DEST,
    name: "Destination Org",
    slug: "dest-org",
    createdAt: new Date(),
  });
  await db.insert(schema.user).values({
    id: USER_DEST,
    name: "Destination",
    email: "dest@test.local",
    emailVerified: true,
    role: "owner",
    autoProvisioned: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.insert(schema.projectGroup).values({
    id: "group_dst",
    organizationId: ORG_DEST,
    name: "Imported",
    slug: "imported-proj",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.insert(schema.project).values({
    id: PROJECT_DST,
    organizationId: ORG_DEST,
    groupId: "group_dst",
    name: "Imported",
    slug: "imported-proj",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
});

describe("project import remaps Pulumi state keys with the project id", () => {
  it("the import planner rewrites state-object keys to the destination project prefix", async () => {
    const plan = await planProjectImport(wireFile(), selection, context);
    const rows = plan.dump.tables["pulumi_state_objects"] ?? [];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(String(row.projectId)).toBe(PROJECT_DST);
      expect(String(row.key).startsWith(`${PROJECT_SRC}/`), `key kept the source prefix: ${row.key}`).toBe(false);
      expect(String(row.key).startsWith(`${PROJECT_DST}/.pulumi/`)).toBe(true);
    }
    // The project itself is remapped onto the destination id (the premise).
    expect(String((plan.dump.tables.project ?? [])[0]?.id)).toBe(PROJECT_DST);
  });

  it("the planned rows restore into the destination project and the bytes survive", async () => {
    const plan = await planProjectImport(wireFile(), selection, context);

    // Production project imports refuse wipe — they overwrite their own rows
    // through merge with the project tables listed for conflict updates.
    await restoreSubgraph(plan.dump, {
      mode: "merge",
      mergeConflictUpdate: ["project", "project_app"],
    });

    const rows = await db
      .select()
      .from(schema.pulumiStateObject)
      .where(eq(schema.pulumiStateObject.projectId, PROJECT_DST));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.key.startsWith(`${PROJECT_DST}/.pulumi/`)).toBe(true);
    }
    // Byte-exact against the ORIGINAL payloads (the base64 wire form decoded).
    const restoredLive = rows.find((row) => row.key.endsWith("state.json"));
    const restoredBak = rows.find((row) => row.key.endsWith("state.json.bak"));
    expect(Buffer.from(restoredLive!.data).equals(checkpointBytes(7))).toBe(true);
    expect(Buffer.from(restoredBak!.data).equals(checkpointBytes(11))).toBe(true);

    // The destination project survives under its own id.
    const [dst] = await db.select().from(schema.project).where(eq(schema.project.id, PROJECT_DST));
    expect(dst?.id).toBe(PROJECT_DST);
  });
});

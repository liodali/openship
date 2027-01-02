import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Buffer } from "node:buffer";
import type { ExportSelection } from "@repo/core";
import { db, repos, schema } from "./index";
import { restoreSubgraph, type DatabaseDump } from "./dump";
import { selectProjectTransfer, dumpProjectTransfer, type TransferRowReader } from "./project-transfer";

const selection: ExportSelection = {
  scope: "projects",
  projectIds: ["project-a"],
  history: [],
  includeEnvironments: false,
  includeLinkedProjects: false,
  includeIntegrations: false,
};

function reader(databaseProjectId: string): TransferRowReader {
  const tables: Record<string, Record<string, unknown>[]> = {
    project: [{ id: "project-a", groupId: "group-a", organizationId: "org-a" }],
    project_app: [{ id: "group-a", organizationId: "org-a" }],
    cluster_database: [{ id: "database-a", projectId: databaseProjectId }],
  };
  return async (table, column, values) =>
    (tables[table] ?? []).filter((row) => values.includes(row[column]));
}

describe("project transfer Pulumi state round trip", () => {
  it("carries checkpoint bytes through a real export → JSON → import byte-exact", async () => {
    // Real rows in the real in-memory database — not fixtures.
    const orgId = "org-pulumi-rt";
    await db.insert(schema.organization).values({
      id: orgId,
      name: "RoundTrip Org",
      slug: "roundtrip-org",
      createdAt: new Date(),
    });
    const group = await repos.projectGroup.create({ organizationId: orgId, name: "RoundTrip", slug: "roundtrip" });
    const project = await repos.project.create({
      organizationId: orgId,
      groupId: group.id,
      name: "RoundTrip",
      slug: "roundtrip",
    });

    // Distinctive checkpoint bytes: every byte position is identifiable.
    const original = new Uint8Array(777);
    for (let i = 0; i < original.length; i++) original[i] = (i * 31) % 251;
    await db.insert(schema.pulumiStateObject).values({
      id: "pso_rt1",
      projectId: project.id,
      key: ".pulumi/stacks/rt/state.json",
      data: original,
      etag: "rt-etag",
      size: original.byteLength,
    });
    await db.insert(schema.pulumiStateCredential).values({
      id: "psc_rt1",
      projectId: project.id,
      name: "rt",
      secretHash: "hash-rt",
      encryptedSecret: "enc1:opaque",
      expiresAt: null,
    });

    // 1. REAL export — the transactional path production uses.
    const selection: ExportSelection = {
      scope: "projects",
      projectIds: [project.id],
      history: [],
      includeEnvironments: true,
      includeLinkedProjects: false,
      includeIntegrations: false,
    };
    const graph = await dumpProjectTransfer(selection);
    expect(graph.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("issue fresh credentials")]),
    );

    // 2. The wire: the dump envelope through JSON — exactly where a
    //    Uint8Array used to explode into an index-object.
    const wire = JSON.parse(JSON.stringify(graph.dump)) as DatabaseDump;

    // 3. REAL import — merge mode, like production project imports (a project
    //    archive can never wipe an instance; it overwrites its own project's
    //    rows). Clear the source-project rows from the "destination" first so
    //    every wire row must be INSERTed for the comparison to be meaningful.
    await db.delete(schema.pulumiStateObject).where(eq(schema.pulumiStateObject.projectId, project.id));
    await db.delete(schema.pulumiStateCredential).where(eq(schema.pulumiStateCredential.projectId, project.id));
    await db.delete(schema.project).where(eq(schema.project.id, project.id));
    await db.delete(schema.projectGroup).where(eq(schema.projectGroup.id, group.id));
    await restoreSubgraph(wire, { mode: "merge" });

    // 4. The restored checkpoint bytes must equal the originals, byte for byte.
    const [restored] = await db
      .select()
      .from(schema.pulumiStateObject)
      .where(eq(schema.pulumiStateObject.id, "pso_rt1"));
    expect(restored).toBeDefined();
    expect(restored!.data.byteLength).toBe(original.byteLength);
    expect(Buffer.compare(Buffer.from(restored!.data), Buffer.from(original))).toBe(0);

    // The credential did not travel (reissued on the destination).
    const credentials = await db.select().from(schema.pulumiStateCredential);
    expect(credentials.length).toBe(0);
  });
});

describe("project transfer runtime ownership", () => {
  it("carries Pulumi state objects but drops credentials for reissuance on the destination", async () => {
    const rows: Record<string, Record<string, unknown>[]> = {
      project: [{ id: "project-a", groupId: "group-a", organizationId: "org-a" }],
      project_app: [{ id: "group-a", organizationId: "org-a" }],
      // Checkpoints, history blobs and lock files — opaque bytes that must travel.
      pulumi_state_objects: [
        { id: "pso_1", projectId: "project-a", key: ".pulumi/stacks/prod/state.json", data: new Uint8Array([1, 2, 3]), etag: "aa", size: 3 },
        { id: "pso_2", projectId: "project-a", key: ".pulumi/stacks/prod/state.json.bak", data: new Uint8Array([4, 5]), etag: "bb", size: 2 },
      ],
      // Sealed with the source instance's BETTER_AUTH_SECRET — undecryptable
      // on the destination, so the transfer drops them (reissued there).
      pulumi_state_credentials: [
        { id: "psc_1", projectId: "project-a", name: "ci", secretHash: "h", encryptedSecret: "enc1:sealed", expiresAt: null, revokedAt: null },
      ],
    };
    const read: TransferRowReader = async (table, column, values) =>
      (rows[table] ?? []).filter((row) => values.includes(row[column]));
    const result = await selectProjectTransfer(read, selection);
    expect(result.tables.pulumi_state_objects).toHaveLength(2);
    expect(result.tables.pulumi_state_credentials).toBeUndefined();
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining("issue fresh credentials")]),
    );
  });

  it("does not transfer automatic security consent or replay source refresh attempts", async () => {
    const rows: Record<string, Record<string, unknown>[]> = {
      project: [{ id: "project-a", groupId: "group-a", organizationId: "org-a" }],
      project_app: [{ id: "group-a", organizationId: "org-a" }],
      project_security: [{ projectId: "project-a", autoRefresh: true, approvedBy: "source-user" }],
      security_refresh_attempt: [{ id: "source-attempt", projectId: "project-a", status: "queued" }],
    };
    const read: TransferRowReader = async (table, column, values) =>
      (rows[table] ?? []).filter((row) => values.includes(row[column]));
    const result = await selectProjectTransfer(read, selection);
    expect(result.tables.project).toHaveLength(1);
    expect(result.tables.project_security).toBeUndefined();
    expect(result.tables.security_refresh_attempt).toBeUndefined();
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("consent are reset"),
      expect.stringContaining("not replayed"),
    ]));
  });
  it("rejects exporting a managed preview without its source and cleanup ownership", async () => {
    const rows: Record<string, Record<string, unknown>[]> = {
      project: [{ id: "project-a", groupId: "group-a", organizationId: "org-a" }],
      pull_request_preview: [{ id: "preview", projectId: "project-a", sourceProjectId: "source" }],
    };
    const read: TransferRowReader = async (table, column, values) =>
      (rows[table] ?? []).filter(row => values.includes(row[column]));
    await expect(selectProjectTransfer(read, selection, ["pull_request_preview"]))
      .rejects.toMatchObject({ code: "CLUSTER_TRANSFER_UNSUPPORTED" });
  });

  it("follows the server identity without collecting unrelated hosts through composite owner keys", async () => {
    const project = {
      id: "project-a",
      groupId: "group-a",
      organizationId: "org-a",
      serverId: "server-a",
    };
    const server = { id: "server-a", organizationId: "org-a", sshHost: "203.0.113.10" };
    const tables: Record<string, Record<string, unknown>[]> = {
      project: [project],
      project_app: [{ id: "group-a", organizationId: "org-a" }],
      servers: [
        server,
        {
          id: "server-b",
          organizationId: "org-a",
          sshHost: "203.0.113.20",
          sshPrivateKey: "unrelated-key",
        },
      ],
    };
    const read: TransferRowReader = async (table, column, values) =>
      (tables[table] ?? []).filter((row) => values.includes(row[column]));

    const result = await selectProjectTransfer(read, selection);

    expect(result.serverIds).toEqual(["server-a"]);
    expect(result.tables.servers).toEqual([server]);
    expect(result.tables.project).toEqual([project]);
  });

  it.each([{ excluded: [] }, { excluded: ["cluster_database"] }])(
    "refuses to drop cluster database ownership with exclusions $excluded",
    async ({ excluded }) => {
      await expect(
        selectProjectTransfer(reader("project-a"), selection, excluded),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "CLUSTER_TRANSFER_UNSUPPORTED",
        message: expect.stringContaining("whole-instance export"),
      });
    },
  );

  it("does not block an unrelated project because another project owns a database", async () => {
    const result = await selectProjectTransfer(reader("project-b"), selection);
    expect(result.tables.project).toHaveLength(1);
    expect(result.tables.project?.[0]?.id).toBe("project-a");
    expect(result.tables.cluster_database).toBeUndefined();
  });
});

describe("project transfer indirect ingress ownership", () => {
  const read = (ownerProject: string): TransferRowReader => {
    const tables: Record<string, Record<string, unknown>[]> = {
      project: [{ id: "project-a", groupId: "group-a", organizationId: "org-a" }],
      project_app: [{ id: "group-a", organizationId: "org-a" }],
      domain: [{ id: "domain-a", projectId: ownerProject }],
      ingress_hostname: [{ id: "host-a", domainId: "domain-a", connectionId: "connection-a" }],
    };
    return async (table, column, values) =>
      (tables[table] ?? []).filter((row) => values.includes(row[column]));
  };
  it.each([
    { excluded: [] },
    { excluded: ["ingress_hostname"] },
    { excluded: ["ingress_hostname", "domain"] },
  ])("preserves cleanup ownership despite excluded tables $excluded", async ({ excluded }) => {
    await expect(
      selectProjectTransfer(read("project-a"), selection, excluded),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("Disconnect managed Cloudflare hostnames"),
    });
  });
  it("allows a project unrelated to a managed hostname", async () => {
    const result = await selectProjectTransfer(read("project-b"), selection);
    expect(result.tables.project?.map((p) => p.id)).toEqual(["project-a"]);
    expect(result.tables.ingress_hostname).toBeUndefined();
  });
});

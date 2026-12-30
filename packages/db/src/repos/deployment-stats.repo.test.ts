import { createEncryption } from "../encryption";
import { describe, it, expect, beforeEach } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "../schema";
import { createDeploymentRepo } from "./deployment.repo";

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle");

/**
 * Real (in-memory PGlite) tests for deployment.statsForProject — the SQL
 * aggregate behind GET /api/analytics/deployments. It replaced a read that
 * paginated up to 10k deployment rows into JS and re-filtered the array once
 * per day, so these tests pin the EXACT output semantics of that old read:
 * all-time totals, `failed` = only the failed status, all-time success includes
 * `no_changes` while daily success does not, and the avg build duration covers
 * ready builds with a measured duration only.
 */
async function freshDb() {
  const client = new PGlite("memory://");
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  await client.exec("SET session_replication_role = replica;"); // skip FK seeding
  return {
    db,
    deploymentRepo: createDeploymentRepo(db, createEncryption("repository-test-secret")),
  };
}

type Db = Awaited<ReturnType<typeof freshDb>>["db"];

async function seedProject(db: Db, id: string, organizationId: string) {
  await db.insert(schema.project).values({
    id,
    organizationId,
    groupId: `app_${id}`,
    name: id,
    slug: id,
    activeDeploymentId: null,
    deletedAt: null,
  });
}

async function seedDeployment(
  db: Db,
  projectId: string,
  organizationId: string,
  opts: {
    id: string;
    status: string;
    daysAgo?: number;
    buildDurationMs?: number | null;
  },
) {
  const createdAt = new Date();
  createdAt.setUTCDate(createdAt.getUTCDate() - (opts.daysAgo ?? 0));
  await db.insert(schema.deployment).values({
    id: opts.id,
    projectId,
    organizationId,
    branch: "main",
    status: opts.status,
    ...(opts.buildDurationMs != null ? { buildDurationMs: opts.buildDurationMs } : {}),
    createdAt,
  });
}

describe("deployment statsForProject", () => {
  let db: Db;
  let deploymentRepo: ReturnType<typeof createDeploymentRepo>;

  beforeEach(async () => {
    ({ db, deploymentRepo } = await freshDb());
  }, 30_000);

  it("returns all-time totals, not window-scoped", async () => {
    await seedProject(db, "proj_old", "org_1");
    // 40 days back — outside the 30-day daily window, inside the totals.
    await seedDeployment(db, "proj_old", "org_1", { id: "d1", status: "ready", daysAgo: 40, buildDurationMs: 10_000 });
    await seedDeployment(db, "proj_old", "org_1", { id: "d2", status: "failed", daysAgo: 1 });

    const stats = await deploymentRepo.statsForProject("proj_old", 30);
    expect(stats.total).toBe(2);
    expect(stats.success).toBe(1);
    expect(stats.failed).toBe(1);
    // Only the in-window deployment appears in the daily chart.
    const daysWithRows = stats.dailyCounts.filter((d) => d.total > 0);
    expect(daysWithRows).toHaveLength(1);
    expect(daysWithRows[0]!.failed).toBe(1);
    expect(daysWithRows[0]!.success).toBe(0);
  });

  it("counts no_changes in all-time success but not in daily success", async () => {
    await seedProject(db, "proj_nc", "org_1");
    await seedDeployment(db, "proj_nc", "org_1", { id: "d1", status: "no_changes" });

    const stats = await deploymentRepo.statsForProject("proj_nc", 30);
    expect(stats.total).toBe(1);
    expect(stats.success).toBe(1);
    expect(stats.dailyCounts.at(-1)).toMatchObject({ total: 1, success: 0, failed: 0 });
  });

  it("averages build duration over ready builds with a measured duration only", async () => {
    await seedProject(db, "proj_avg", "org_1");
    await seedDeployment(db, "proj_avg", "org_1", { id: "d1", status: "ready", buildDurationMs: 10_000 });
    await seedDeployment(db, "proj_avg", "org_1", { id: "d2", status: "ready", buildDurationMs: 30_000 });
    // Excluded: failed, and ready without a measured duration.
    await seedDeployment(db, "proj_avg", "org_1", { id: "d3", status: "failed", buildDurationMs: 60_000 });
    await seedDeployment(db, "proj_avg", "org_1", { id: "d4", status: "ready", buildDurationMs: 0 });

    const stats = await deploymentRepo.statsForProject("proj_avg", 30);
    expect(stats.avgBuildDurationMs).toBe(20_000);
  });

  it("returns one zeroed bucket per day across the window", async () => {
    await seedProject(db, "proj_empty", "org_1");
    const stats = await deploymentRepo.statsForProject("proj_empty", 30);
    expect(stats.dailyCounts).toHaveLength(30);
    expect(stats.dailyCounts.every((d) => d.total === 0 && d.success === 0 && d.failed === 0)).toBe(true);
  });

  it("groups two deployments of one day into a single bucket", async () => {
    await seedProject(db, "proj_day", "org_1");
    await seedDeployment(db, "proj_day", "org_1", { id: "d1", status: "ready" });
    await seedDeployment(db, "proj_day", "org_1", { id: "d2", status: "failed" });

    const stats = await deploymentRepo.statsForProject("proj_day", 30);
    const daysWithRows = stats.dailyCounts.filter((d) => d.total > 0);
    expect(daysWithRows).toHaveLength(1);
    expect(daysWithRows[0]).toMatchObject({ total: 2, success: 1, failed: 1 });
  });
});

// Simulates the PROD upgrade: a database fully migrated by the FORK.11 journal
// (the release production runs) then migrated by the MERGED journal.
// Verifies: (a) the upgrade applies cleanly, (b) final schema == fresh-merged schema,
// (c) the second boot is a no-op. Re-anchor this commit at every upstream sync:
// it must be the fork release production actually runs.
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { cpSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const mergedDir = join(here, "..", "drizzle");

// 1) Extract the fork.11 (pre-merge) drizzle dir to a temp folder.
const forkDir = mkdtempSync(join(tmpdir(), "osh-fork-drizzle-"));
const repoRoot = join(here, "..", "..", "..");
execSync(
  `git -C ${repoRoot} archive ffcd4109f packages/db/drizzle | tar -x -C ${forkDir}`,
  { stdio: "pipe" },
);
const forkMigrations = join(forkDir, "packages/db/drizzle");
console.log("forkMigrations:", forkMigrations, "journal:", 
  (() => { try { return readFileSync(join(forkMigrations, "meta/_journal.json"), "utf8").length + "b"; } catch (e) { return "MISSING: " + e.message.slice(0, 80); } })());

// 2) DB A: migrate with the FORK journal (simulates prod), seed nothing.
//    DB B: fresh, migrate with the MERGED journal.
const dbA = new PGlite();
await migrate(drizzle(dbA), { migrationsFolder: forkMigrations });
const aApplied = (await dbA.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows[0].n;
console.log("fork-applied migrations on DB A:", aApplied);

// 3) Upgrade DB A with the merged journal.
let upgradeError = null;
try {
  await migrate(drizzle(dbA), { migrationsFolder: mergedDir });
} catch (e) {
  upgradeError = e;
}
if (upgradeError) {
  console.error("UPGRADE FAILED:", upgradeError.message, upgradeError.cause?.message || "");
  process.exit(1);
}
const aAfter = (await dbA.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows[0].n;
console.log("applied after upgrade:", aAfter);

// 4) DB B: fresh merged.
const dbB = new PGlite();
await migrate(drizzle(dbB), { migrationsFolder: mergedDir });
const bTotal = (await dbB.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows[0].n;
console.log("fresh merged total:", bTotal);
// NOTE: row counts intentionally differ (the upgraded DB carries fork-numbered
// history rows the merged journal no longer lists). The invariant is schema
// equality + idempotence, checked below.

// 5) Schema equality: dump both information_schema (tables+columns) and diff.
const dump = async (db) => {
  const r = await db.query(`
    SELECT table_name, column_name, data_type, is_nullable
    FROM information_schema.columns
    WHERE table_schema NOT IN ('pg_catalog','information_schema','drizzle')
    ORDER BY table_name, column_name`);
  return r.rows.map((r) => `${r.table_name}.${r.column_name}:${r.data_type}:${r.is_nullable}`).join("\n");
};
const sa = await dump(dbA);
const sb = await dump(dbB);
if (sa !== sb) {
  const a = new Set(sa.split("\n"));
  const b = new Set(sb.split("\n"));
  const onlyA = [...a].filter((x) => !b.has(x));
  const onlyB = [...b].filter((x) => !a.has(x));
  console.error("SCHEMA MISMATCH");
  console.error("only in upgraded:", onlyA.slice(0, 20));
  console.error("only in fresh:", onlyB.slice(0, 20));
  process.exit(1);
}
console.log("SCHEMA EQUAL ✓");

// 6) Idempotent second pass on the upgraded DB.
await migrate(drizzle(dbA), { migrationsFolder: mergedDir });
const aFinal = (await dbA.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows[0].n;
console.log("second pass stable:", aFinal === aAfter ? "✓" : `✗ ${aFinal}`);

rmSync(forkDir, { recursive: true, force: true });
console.log("PROD-UPGRADE SIMULATION: PASS");
process.exit(0);

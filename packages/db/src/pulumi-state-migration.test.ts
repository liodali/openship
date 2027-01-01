import { expect, test } from "vitest";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";

// The Pulumi state migrations must behave on BOTH installation paths:
//
//   fresh install  — the whole chain, then verify, then a second boot;
//   upgrade        — a database left at the pre-Pulumi cursor (current main /
//                    the PR #68 candidate, journal through 0284) gains the two
//                    appended migrations WITHOUT losing its OpenTofu state or
//                    discovery data, then verifies and boots again.
//
// PGlite on a real data directory (not memory://) so a second connection can
// reopen the same database — that is the "second boot".

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../drizzle");
const FULL_ENTRY_COUNT = 286;
const PRE_PULUMI_ENTRY_COUNT = 284; // journal through 0284_upgrade_upstream_v2_1_5

type Journal = { version: string; dialect: string; entries: Array<Record<string, unknown>> };

function readJournal(dir: string): Journal {
  return JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as Journal;
}

/** A migrations folder holding only the first `count` entries. */
function prefixDir(count: number): string {
  const dir = mkdtempSync(join(tmpdir(), "pulumi-migrations-prefix-"));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  const journal = readJournal(dir);
  journal.entries = journal.entries.slice(0, count);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

async function appliedMigrations(client: PGlite): Promise<number> {
  const res = await client.query<{ n: number }>(
    `select count(*)::int as n from drizzle."__drizzle_migrations"`,
  );
  return res.rows[0]?.n ?? 0;
}

async function tableExists(client: PGlite, table: string): Promise<boolean> {
  const res = await client.query<{ n: number }>(
    `select count(*)::int as n from information_schema.tables
      where table_schema = 'public' and table_name = $1`,
    [table],
  );
  return (res.rows[0]?.n ?? 0) > 0;
}

/** One row into `table`, filling required columns by introspecting the schema AS OF NOW. */
async function seedRow(client: PGlite, table: string): Promise<void> {
  const cols = await client.query<{
    column_name: string;
    data_type: string;
  }>(
    `select column_name, data_type
       from information_schema.columns
      where table_schema = 'public' and table_name = $1
        and is_nullable = 'NO' and column_default is null
        and is_generated = 'NEVER' and identity_generation is null`,
    [table],
  );
  const names: string[] = [];
  const values: string[] = [];
  for (const col of cols.rows) {
    names.push(`"${col.column_name}"`);
    values.push(
      col.data_type.startsWith("timestamp") || col.data_type === "date"
        ? "now()"
        : col.data_type.includes("int") || col.data_type.startsWith("numeric") || col.data_type.includes("real")
          ? "0"
          : col.data_type === "boolean"
            ? "false"
            : col.data_type === "bytea"
              ? "'\\x7b'::bytea"
              : `'seed'`,
    );
  }
  await client.exec(`SET session_replication_role = replica`);
  await client.exec(`INSERT INTO "${table}" (${names.join(", ")}) VALUES (${values.join(", ")})`);
  await client.exec(`SET session_replication_role = origin`);
}

async function rowCount(client: PGlite, table: string): Promise<number> {
  const res = await client.query<{ n: number }>(`select count(*)::int as n from "${table}"`);
  return res.rows[0]?.n ?? 0;
}

/** The verify boot's own check: the last applied migration matches the journal's last entry. */
async function expectVerifyPasses(client: PGlite): Promise<void> {
  const expected = readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR }).at(-1);
  const res = await client.query<{ hash: string; created_at: number }>(
    `select hash, created_at from drizzle."__drizzle_migrations" order by created_at desc limit 1`,
  );
  expect(res.rows[0]?.hash).toBe(expected?.hash);
  expect(Number(res.rows[0]?.created_at)).toBe(expected?.folderMillis);
}

test("fresh install: full chain applies, verify passes, second boot is idempotent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pulumi-fresh-db-"));
  const first = new PGlite(dir);
  const firstDb = drizzle(first);
  await migrate(firstDb, { migrationsFolder: MIGRATIONS_DIR });
  expect(await appliedMigrations(first)).toBe(FULL_ENTRY_COUNT);
  // The new tables exist on a fresh installation.
  expect(await tableExists(first, "pulumi_state_objects")).toBe(true);
  expect(await tableExists(first, "pulumi_state_credentials")).toBe(true);
  await first.close();

  // Verify boot — reopens the same data directory and checks the migration cursor.
  const verifyBoot = new PGlite(dir);
  await expectVerifyPasses(verifyBoot);

  // Second boot — apply again: idempotent, nothing new, nothing lost.
  const secondDb = drizzle(verifyBoot);
  await migrate(secondDb, { migrationsFolder: MIGRATIONS_DIR });
  expect(await appliedMigrations(verifyBoot)).toBe(FULL_ENTRY_COUNT);
  await verifyBoot.close();
  rmSync(dir, { recursive: true, force: true });
});

test("upgrade from current main / PR #68 candidate: OpenTofu and discovery data survive, verify passes, second boot is idempotent", async () => {
  // The deployed database: journal through 0284 (current main's cursor — the
  // PR #68 candidate carries the identical journal), holding OpenTofu state
  // and discovery settings from before the Pulumi feature existed.
  const prefix = prefixDir(PRE_PULUMI_ENTRY_COUNT);
  const dir = mkdtempSync(join(tmpdir(), "pulumi-upgrade-db-"));
  try {
    const client = new PGlite(dir);
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: prefix });
    expect(await appliedMigrations(client)).toBe(PRE_PULUMI_ENTRY_COUNT);
    expect(await tableExists(client, "tofu_state")).toBe(true);
    expect(await tableExists(client, "discovery_settings")).toBe(true);
    expect(await tableExists(client, "pulumi_state_objects")).toBe(false);

    // Seed the pre-existing rows and PROVE they landed before the upgrade —
    // unawaited inserts here would let rows arrive after the migration and
    // make the preservation assertion below misleading.
    await seedRow(client, "tofu_state");
    await seedRow(client, "discovery_settings");
    expect(await rowCount(client, "tofu_state"), "seed row missing before the upgrade").toBeGreaterThan(0);
    expect(await rowCount(client, "discovery_settings"), "seed row missing before the upgrade").toBeGreaterThan(0);

    // The upgrade: only the two appended Pulumi migrations are ahead of the
    // cursor — both apply (they sit AFTER the deployed timestamp by design).
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    expect(await appliedMigrations(client)).toBe(FULL_ENTRY_COUNT);

    // Nothing was lost.
    expect(await rowCount(client, "tofu_state"), "OpenTofu state lost").toBeGreaterThan(0);
    expect(await rowCount(client, "discovery_settings"), "discovery settings lost").toBeGreaterThan(0);
    expect(await tableExists(client, "pulumi_state_objects")).toBe(true);
    expect(await tableExists(client, "pulumi_state_credentials")).toBe(true);
    await client.close();

    // Verify boot + second boot on the upgraded database.
    const verifyBoot = new PGlite(dir);
    await expectVerifyPasses(verifyBoot);
    const secondDb = drizzle(verifyBoot);
    await migrate(secondDb, { migrationsFolder: MIGRATIONS_DIR });
    expect(await appliedMigrations(verifyBoot)).toBe(FULL_ENTRY_COUNT);
    expect(await rowCount(verifyBoot, "tofu_state")).toBeGreaterThan(0);
    expect(await rowCount(verifyBoot, "discovery_settings")).toBeGreaterThan(0);
    await verifyBoot.close();
  } finally {
    rmSync(prefix, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

import * as fs from "fs/promises";
import * as path from "path";

import { type PoolClient } from "pg";

const MIGRATIONS_DIR = path.resolve(__dirname, "migrations");

interface MigrationFile {
  id: string;
  fileName: string;
  sql: string;
}

async function ensureMigrationsTable(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS lowkie_schema_migrations (
      migration_id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function readMigrationFiles(): Promise<MigrationFile[]> {
  const fileNames = (await fs.readdir(MIGRATIONS_DIR))
    .filter((fileName) => fileName.endsWith(".sql"))
    .sort((left, right) => left.localeCompare(right));

  return await Promise.all(
    fileNames.map(async (fileName) => ({
      id: fileName.replace(/\.sql$/, ""),
      fileName,
      sql: await fs.readFile(path.join(MIGRATIONS_DIR, fileName), "utf8"),
    })),
  );
}

async function getAppliedMigrationIds(client: PoolClient): Promise<Set<string>> {
  const result = await client.query<{ migration_id: string }>(
    `SELECT migration_id FROM lowkie_schema_migrations`,
  );
  return new Set(result.rows.map((row) => row.migration_id));
}

export async function runPendingMigrations(
  client: PoolClient,
): Promise<string[]> {
  await ensureMigrationsTable(client);
  const [migrationFiles, appliedMigrationIds] = await Promise.all([
    readMigrationFiles(),
    getAppliedMigrationIds(client),
  ]);

  const appliedNow: string[] = [];

  for (const migration of migrationFiles) {
    if (appliedMigrationIds.has(migration.id)) {
      continue;
    }

    await client.query("BEGIN");
    try {
      await client.query(migration.sql);
      await client.query(
        `
          INSERT INTO lowkie_schema_migrations (migration_id)
          VALUES ($1)
        `,
        [migration.id],
      );
      await client.query("COMMIT");
      appliedNow.push(migration.id);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }

  return appliedNow;
}
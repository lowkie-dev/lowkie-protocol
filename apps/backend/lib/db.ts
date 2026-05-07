import { Pool, type PoolClient } from "pg";

import { runPendingMigrations } from "./dbMigrations";

type StorageBackend = "file" | "postgres";

const configuredStorageBackend =
  process.env.LOWKIE_STORAGE_BACKEND?.trim().toLowerCase() ?? "auto";
const connectionString =
  process.env.LOWKIE_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();

let pool: Pool | null = null;
let schemaPromise: Promise<void> | null = null;

function resolveStorageBackend(): StorageBackend {
  if (configuredStorageBackend === "postgres") {
    if (!connectionString) {
      throw new Error(
        "LOWKIE_STORAGE_BACKEND=postgres requires LOWKIE_DATABASE_URL or DATABASE_URL.",
      );
    }
    return "postgres";
  }

  if (configuredStorageBackend === "file") {
    return "file";
  }

  return connectionString ? "postgres" : "file";
}

export function getStorageBackend(): StorageBackend {
  return resolveStorageBackend();
}

function getPool(): Pool {
  if (!connectionString) {
    throw new Error(
      "Postgres storage requires LOWKIE_DATABASE_URL or DATABASE_URL.",
    );
  }

  if (!pool) {
    pool = new Pool({ connectionString });
  }

  return pool;
}

export async function ensureStorageSchema(): Promise<void> {
  if (getStorageBackend() !== "postgres") {
    return;
  }

  if (!schemaPromise) {
    schemaPromise = (async () => {
      const client = await getPool().connect();
      try {
        await runPendingMigrations(client);
      } finally {
        client.release();
      }
    })();
  }

  await schemaPromise;
}

export async function withStorageClient<T>(
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  await ensureStorageSchema();
  const client = await getPool().connect();
  try {
    return await work(client);
  } finally {
    client.release();
  }
}
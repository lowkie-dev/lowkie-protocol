import * as fs from "fs/promises";

import { getStorageBackend, withStorageClient } from "./db";
import type { RecoveryFile } from "../src/core/recoveryTypes";
import {
  decodeRecoveryRecord,
  encodeRecoveryRecord,
  type PersistedRecoveryRecord,
} from "./recoveryRecordCodec";

const RECOVERY_DIR = process.env.LOWKIE_RECOVERY_DIR ?? "./recovery";

async function ensureRecoveryDir(): Promise<void> {
  await fs.mkdir(RECOVERY_DIR, { recursive: true });
}

function recoveryFilePath(id: string): string {
  return `${RECOVERY_DIR}/${id}.json`;
}

async function writeRecoveryFileFs(data: RecoveryFile): Promise<void> {
  await ensureRecoveryDir();
  await fs.writeFile(
    recoveryFilePath(data.id),
    JSON.stringify(encodeRecoveryRecord(data), null, 2),
    {
      mode: 0o600,
    },
  );
}

async function deleteRecoveryFileFs(id: string): Promise<void> {
  try {
    await fs.unlink(recoveryFilePath(id));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function loadRecoveryFileFs(id: string): Promise<RecoveryFile | null> {
  try {
    const raw = await fs.readFile(recoveryFilePath(id), "utf8");
    return decodeRecoveryRecord(JSON.parse(raw) as PersistedRecoveryRecord);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function listRecoveryFilesFs(): Promise<string[]> {
  await ensureRecoveryDir();
  const files = await fs.readdir(RECOVERY_DIR);
  return files
    .filter((fileName) => fileName.endsWith(".json"))
    .map((fileName) => fileName.replace(/\.json$/, ""));
}

export function recoveryStorePath(id: string): string {
  return recoveryFilePath(id);
}

export async function writeRecoveryRecord(data: RecoveryFile): Promise<void> {
  if (getStorageBackend() === "file") {
    await writeRecoveryFileFs(data);
    return;
  }

  const persisted = encodeRecoveryRecord(data);

  await withStorageClient(async (client) => {
    await client.query(
      `
        INSERT INTO lowkie_recovery_records (
          recovery_id,
          sender,
          recipient,
          created_at,
          total_lamports,
          delay_ms,
          cluster_offset,
          program_id,
          rpc_url,
          transaction_note_groups,
          notes,
          record
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb)
        ON CONFLICT (recovery_id)
        DO UPDATE SET
          sender = EXCLUDED.sender,
          recipient = EXCLUDED.recipient,
          created_at = EXCLUDED.created_at,
          total_lamports = EXCLUDED.total_lamports,
          delay_ms = EXCLUDED.delay_ms,
          cluster_offset = EXCLUDED.cluster_offset,
          program_id = EXCLUDED.program_id,
          rpc_url = EXCLUDED.rpc_url,
          transaction_note_groups = EXCLUDED.transaction_note_groups,
          notes = EXCLUDED.notes,
          record = EXCLUDED.record
      `,
      [
        persisted.id,
        persisted.sender,
        persisted.recipient,
        persisted.createdAt,
        persisted.totalLamports,
        persisted.delayMs,
        persisted.clusterOffset,
        persisted.programId,
        persisted.rpcUrl,
        JSON.stringify(persisted.transactionNoteGroups ?? null),
        JSON.stringify(persisted.notes),
        JSON.stringify(persisted),
      ],
    );
  });
}

export async function deleteRecoveryRecord(id: string): Promise<void> {
  if (getStorageBackend() === "file") {
    await deleteRecoveryFileFs(id);
    return;
  }

  await withStorageClient(async (client) => {
    await client.query(
      `DELETE FROM lowkie_recovery_records WHERE recovery_id = $1`,
      [id],
    );
  });
}

export async function loadRecoveryRecord(id: string): Promise<RecoveryFile | null> {
  if (getStorageBackend() === "file") {
    return await loadRecoveryFileFs(id);
  }

  return await withStorageClient(async (client) => {
    const result = await client.query<{ record: PersistedRecoveryRecord }>(
      `
        SELECT record
        FROM lowkie_recovery_records
        WHERE recovery_id = $1
      `,
      [id],
    );
    return result.rows[0]?.record
      ? decodeRecoveryRecord(result.rows[0].record)
      : null;
  });
}

export async function listRecoveryRecordIds(): Promise<string[]> {
  if (getStorageBackend() === "file") {
    return await listRecoveryFilesFs();
  }

  return await withStorageClient(async (client) => {
    const result = await client.query<{ recovery_id: string }>(
      `SELECT recovery_id FROM lowkie_recovery_records ORDER BY created_at DESC`,
    );
    return result.rows.map((row) => row.recovery_id);
  });
}
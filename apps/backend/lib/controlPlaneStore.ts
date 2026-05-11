import * as fs from "fs/promises";

import { getStorageBackend, withStorageClient } from "./db";
import type {
  AuditEventRecord,
  SettlementInstructionRecord,
} from "./controlPlane";
import { appendComplianceAuditDisclosures } from "./complianceAudit";

const CONTROL_PLANE_DIR =
  process.env.LOWKIE_CONTROL_PLANE_DIR ?? "./control-plane";
const INSTRUCTIONS_DIR = `${CONTROL_PLANE_DIR}/instructions`;
const AUDIT_LOG_PATH = `${CONTROL_PLANE_DIR}/audit-events.ndjson`;

async function ensureControlPlaneDir(): Promise<void> {
  await fs.mkdir(INSTRUCTIONS_DIR, { recursive: true });
}

function instructionFilePath(instructionId: string): string {
  return `${INSTRUCTIONS_DIR}/${instructionId}.json`;
}

async function appendAuditEventFile(event: AuditEventRecord): Promise<void> {
  await ensureControlPlaneDir();
  await fs.appendFile(AUDIT_LOG_PATH, `${JSON.stringify(event)}\n`, {
    mode: 0o600,
  });
}

async function writeInstructionFile(
  instruction: SettlementInstructionRecord,
): Promise<void> {
  await ensureControlPlaneDir();
  await fs.writeFile(
    instructionFilePath(instruction.instructionId),
    JSON.stringify(instruction, null, 2),
    { mode: 0o600 },
  );
}

async function readInstructionFile(
  instructionId: string,
): Promise<SettlementInstructionRecord | null> {
  try {
    const raw = await fs.readFile(instructionFilePath(instructionId), "utf8");
    return JSON.parse(raw) as SettlementInstructionRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function findInstructionByIdempotencyFile(
  tenantId: string,
  idempotencyKey: string,
): Promise<SettlementInstructionRecord | null> {
  await ensureControlPlaneDir();
  const files = await fs.readdir(INSTRUCTIONS_DIR);
  for (const fileName of files.filter((name) => name.endsWith(".json"))) {
    const raw = await fs.readFile(`${INSTRUCTIONS_DIR}/${fileName}`, "utf8");
    const record = JSON.parse(raw) as SettlementInstructionRecord;
    if (
      record.tenantId === tenantId &&
      record.idempotencyKey === idempotencyKey
    ) {
      return record;
    }
  }
  return null;
}

async function listInstructionRecordsFile(input?: {
  tenantId?: string;
  limit?: number;
}): Promise<SettlementInstructionRecord[]> {
  await ensureControlPlaneDir();
  const files = await fs.readdir(INSTRUCTIONS_DIR);
  const records = await Promise.all(
    files
      .filter((name) => name.endsWith(".json"))
      .map(async (fileName) => {
        const raw = await fs.readFile(`${INSTRUCTIONS_DIR}/${fileName}`, "utf8");
        return JSON.parse(raw) as SettlementInstructionRecord;
      }),
  );

  return records
    .filter((record) =>
      input?.tenantId ? record.tenantId === input.tenantId : true,
    )
    .sort(
      (left, right) =>
        Date.parse(right.updatedAt || right.createdAt) -
        Date.parse(left.updatedAt || left.createdAt),
    )
    .slice(0, input?.limit ?? 25);
}

export async function appendInstructionAuditEvent(
  event: AuditEventRecord,
): Promise<void> {
  if (getStorageBackend() === "file") {
    await appendAuditEventFile(event);
    await appendComplianceAuditDisclosures(event);
    return;
  }

  await withStorageClient(async (client) => {
    await client.query(
      `
        INSERT INTO lowkie_control_plane_audit_events (
          event_id,
          instruction_id,
          tenant_id,
          event_type,
          event_at,
          actor,
          details
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
      `,
      [
        event.eventId,
        event.instructionId,
        event.tenantId,
        event.eventType,
        event.at,
        event.actor,
        JSON.stringify(event.details),
      ],
    );
  });

  await appendComplianceAuditDisclosures(event);
}

export async function writeInstructionRecord(
  instruction: SettlementInstructionRecord,
): Promise<void> {
  if (getStorageBackend() === "file") {
    await writeInstructionFile(instruction);
    return;
  }

  await withStorageClient(async (client) => {
    await client.query(
      `
        INSERT INTO lowkie_control_plane_instructions (
          instruction_id,
          tenant_id,
          idempotency_key,
          created_at,
          updated_at,
          record
        )
        VALUES ($1, $2, $3, $4, $5, $6::jsonb)
        ON CONFLICT (instruction_id)
        DO UPDATE SET
          tenant_id = EXCLUDED.tenant_id,
          idempotency_key = EXCLUDED.idempotency_key,
          updated_at = EXCLUDED.updated_at,
          record = EXCLUDED.record
      `,
      [
        instruction.instructionId,
        instruction.tenantId,
        instruction.idempotencyKey,
        instruction.createdAt,
        instruction.updatedAt,
        JSON.stringify(instruction),
      ],
    );
  });
}

export async function getInstructionRecord(
  instructionId: string,
): Promise<SettlementInstructionRecord | null> {
  if (getStorageBackend() === "file") {
    return await readInstructionFile(instructionId);
  }

  return await withStorageClient(async (client) => {
    const result = await client.query<{ record: SettlementInstructionRecord }>(
      `
        SELECT record
        FROM lowkie_control_plane_instructions
        WHERE instruction_id = $1
      `,
      [instructionId],
    );
    return result.rows[0]?.record ?? null;
  });
}

export async function findInstructionRecordByIdempotency(
  tenantId: string,
  idempotencyKey: string,
): Promise<SettlementInstructionRecord | null> {
  if (getStorageBackend() === "file") {
    return await findInstructionByIdempotencyFile(tenantId, idempotencyKey);
  }

  return await withStorageClient(async (client) => {
    const result = await client.query<{ record: SettlementInstructionRecord }>(
      `
        SELECT record
        FROM lowkie_control_plane_instructions
        WHERE tenant_id = $1 AND idempotency_key = $2
        LIMIT 1
      `,
      [tenantId, idempotencyKey],
    );
    return result.rows[0]?.record ?? null;
  });
}

export async function listInstructionRecords(input?: {
  tenantId?: string;
  limit?: number;
}): Promise<SettlementInstructionRecord[]> {
  if (getStorageBackend() === "file") {
    return await listInstructionRecordsFile(input);
  }

  return await withStorageClient(async (client) => {
    const params: Array<number | string> = [];
    const clauses: string[] = [];

    if (input?.tenantId) {
      params.push(input.tenantId);
      clauses.push(`tenant_id = $${params.length}`);
    }

    const limit = input?.limit ?? 25;
    params.push(limit);
    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

    const result = await client.query<{ record: SettlementInstructionRecord }>(
      `
        SELECT record
        FROM lowkie_control_plane_instructions
        ${whereClause}
        ORDER BY updated_at DESC, created_at DESC
        LIMIT $${params.length}
      `,
      params,
    );
    return result.rows.map((row) => row.record);
  });
}
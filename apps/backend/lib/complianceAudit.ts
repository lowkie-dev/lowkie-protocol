import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "crypto";
import * as fs from "fs/promises";

import type { AuditEventRecord } from "./controlPlane";
import { getStorageBackend, withStorageClient } from "./db";
import { getInstitution, type InstitutionComplianceViewKeyRecord } from "./institutions";

const CONTROL_PLANE_DIR =
  process.env.LOWKIE_CONTROL_PLANE_DIR ?? "./control-plane";
const COMPLIANCE_AUDIT_LOG_PATH = `${CONTROL_PLANE_DIR}/compliance-audit.ndjson`;
const COMPLIANCE_ENCRYPTION_ALGORITHM = "aes-256-gcm" as const;
const COMPLIANCE_AUDIT_SCHEMA_VERSION = 1 as const;

export interface ComplianceAuditEnvelope {
  algorithm: "x25519-aes-256-gcm";
  ephemeralPublicKeyPem: string;
  saltBase64: string;
  ivBase64: string;
  authTagBase64: string;
  ciphertextBase64: string;
}

export interface ComplianceAuditRecord {
  disclosureId: string;
  institutionId: string;
  instructionId: string;
  eventId: string;
  eventType: string;
  eventAt: string;
  createdAt: string;
  keyId: string;
  payloadHash: string;
  chainHash: string;
  envelope: ComplianceAuditEnvelope;
}

interface ComplianceAuditPayload {
  schemaVersion: 1;
  institutionId: string;
  disclosureProfile: string;
  capturedAt: string;
  previousChainHash: string | null;
  event: AuditEventRecord;
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function buildAad(input: {
  disclosureId: string;
  institutionId: string;
  instructionId: string;
  eventId: string;
  keyId: string;
  payloadHash: string;
  chainHash: string;
}): Buffer {
  return Buffer.from(
    JSON.stringify({
      disclosureId: input.disclosureId,
      institutionId: input.institutionId,
      instructionId: input.instructionId,
      eventId: input.eventId,
      keyId: input.keyId,
      payloadHash: input.payloadHash,
      chainHash: input.chainHash,
    }),
    "utf8",
  );
}

function encryptPayloadForViewKey(
  plaintext: string,
  viewKey: InstitutionComplianceViewKeyRecord,
  aad: Buffer,
): ComplianceAuditEnvelope {
  const ephemeralKeyPair = generateKeyPairSync("x25519");
  const sharedSecret = diffieHellman({
    privateKey: ephemeralKeyPair.privateKey,
    publicKey: createPublicKey(viewKey.publicKeyPem),
  });
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      sharedSecret,
      salt,
      Buffer.from(`lowkie-compliance-view-key:${viewKey.keyId}`, "utf8"),
      32,
    ),
  );

  const cipher = createCipheriv(COMPLIANCE_ENCRYPTION_ALGORITHM, key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(plaintext, "utf8")),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return {
    algorithm: "x25519-aes-256-gcm",
    ephemeralPublicKeyPem: ephemeralKeyPair.publicKey
      .export({ type: "spki", format: "pem" })
      .toString(),
    saltBase64: salt.toString("base64"),
    ivBase64: iv.toString("base64"),
    authTagBase64: authTag.toString("base64"),
    ciphertextBase64: ciphertext.toString("base64"),
  };
}

function decryptEnvelope(
  record: ComplianceAuditRecord,
  privateKeyPem: string,
): string {
  const envelope = record.envelope;
  const sharedSecret = diffieHellman({
    privateKey: createPrivateKey(privateKeyPem),
    publicKey: createPublicKey(envelope.ephemeralPublicKeyPem),
  });
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      sharedSecret,
      Buffer.from(envelope.saltBase64, "base64"),
      Buffer.from(`lowkie-compliance-view-key:${record.keyId}`, "utf8"),
      32,
    ),
  );
  const decipher = createDecipheriv(
    COMPLIANCE_ENCRYPTION_ALGORITHM,
    key,
    Buffer.from(envelope.ivBase64, "base64"),
  );
  decipher.setAAD(
    buildAad({
      disclosureId: record.disclosureId,
      institutionId: record.institutionId,
      instructionId: record.instructionId,
      eventId: record.eventId,
      keyId: record.keyId,
      payloadHash: record.payloadHash,
      chainHash: record.chainHash,
    }),
  );
  decipher.setAuthTag(Buffer.from(envelope.authTagBase64, "base64"));

  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertextBase64, "base64")),
    decipher.final(),
  ]).toString("utf8");

  if (sha256Hex(plaintext) !== record.payloadHash) {
    throw new Error("Compliance audit payload hash mismatch.");
  }

  return plaintext;
}

async function ensureComplianceAuditDir(): Promise<void> {
  await fs.mkdir(CONTROL_PLANE_DIR, { recursive: true });
}

async function listComplianceAuditRecordsFile(input: {
  institutionId: string;
  instructionId?: string;
  keyId?: string;
  limit?: number;
}): Promise<ComplianceAuditRecord[]> {
  try {
    const raw = await fs.readFile(COMPLIANCE_AUDIT_LOG_PATH, "utf8");
    const records = raw
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as ComplianceAuditRecord)
      .filter(
        (record) =>
          record.institutionId === input.institutionId &&
          (!input.instructionId || record.instructionId === input.instructionId) &&
          (!input.keyId || record.keyId === input.keyId),
      )
      .sort(
        (left, right) =>
          Date.parse(right.createdAt) - Date.parse(left.createdAt),
      );

    return records.slice(0, input.limit ?? 50);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function appendComplianceAuditRecordsFile(
  records: ComplianceAuditRecord[],
): Promise<void> {
  if (records.length === 0) {
    return;
  }

  await ensureComplianceAuditDir();
  await fs.appendFile(
    COMPLIANCE_AUDIT_LOG_PATH,
    records.map((record) => JSON.stringify(record)).join("\n") + "\n",
    { mode: 0o600 },
  );
}

async function getLatestComplianceChainHash(
  institutionId: string,
): Promise<string | null> {
  if (getStorageBackend() === "file") {
    const records = await listComplianceAuditRecordsFile({
      institutionId,
      limit: 1,
    });
    return records[0]?.chainHash ?? null;
  }

  return await withStorageClient(async (client) => {
    const result = await client.query<{ chain_hash: string }>(
      `
        SELECT chain_hash
        FROM lowkie_compliance_audit_records
        WHERE institution_id = $1
        ORDER BY created_at DESC, event_at DESC, disclosure_id DESC
        LIMIT 1
      `,
      [institutionId],
    );

    return result.rows[0]?.chain_hash ?? null;
  });
}

async function appendComplianceAuditRecordsPostgres(
  records: ComplianceAuditRecord[],
): Promise<void> {
  if (records.length === 0) {
    return;
  }

  await withStorageClient(async (client) => {
    for (const record of records) {
      await client.query(
        `
          INSERT INTO lowkie_compliance_audit_records (
            disclosure_id,
            institution_id,
            instruction_id,
            event_id,
            key_id,
            event_type,
            event_at,
            created_at,
            payload_hash,
            chain_hash,
            record
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
        `,
        [
          record.disclosureId,
          record.institutionId,
          record.instructionId,
          record.eventId,
          record.keyId,
          record.eventType,
          record.eventAt,
          record.createdAt,
          record.payloadHash,
          record.chainHash,
          JSON.stringify(record),
        ],
      );
    }
  });
}

export async function appendComplianceAuditDisclosures(
  event: AuditEventRecord,
): Promise<ComplianceAuditRecord[]> {
  const institution = await getInstitution(event.tenantId);
  if (!institution?.complianceConfig.requireEncryptedAudit) {
    return [];
  }

  const activeViewKeys = institution.complianceConfig.viewKeys.filter(
    (viewKey) => viewKey.status === "ACTIVE",
  );
  if (activeViewKeys.length === 0) {
    return [];
  }

  const previousChainHash = await getLatestComplianceChainHash(
    institution.institutionId,
  );
  const createdAt = new Date().toISOString();
  const payload: ComplianceAuditPayload = {
    schemaVersion: COMPLIANCE_AUDIT_SCHEMA_VERSION,
    institutionId: institution.institutionId,
    disclosureProfile: institution.disclosureConfig.defaultProfile,
    capturedAt: createdAt,
    previousChainHash,
    event,
  };
  const payloadJson = JSON.stringify(payload);
  const payloadHash = sha256Hex(payloadJson);
  const chainHash = sha256Hex(
    `${previousChainHash ?? "root"}|${payloadHash}|${event.eventId}|${event.at}`,
  );

  const records = activeViewKeys.map((viewKey) => {
    const disclosureId = `${event.eventId}:${viewKey.keyId}`;
    const aad = buildAad({
      disclosureId,
      institutionId: institution.institutionId,
      instructionId: event.instructionId,
      eventId: event.eventId,
      keyId: viewKey.keyId,
      payloadHash,
      chainHash,
    });

    return {
      disclosureId,
      institutionId: institution.institutionId,
      instructionId: event.instructionId,
      eventId: event.eventId,
      eventType: event.eventType,
      eventAt: event.at,
      createdAt,
      keyId: viewKey.keyId,
      payloadHash,
      chainHash,
      envelope: encryptPayloadForViewKey(payloadJson, viewKey, aad),
    } satisfies ComplianceAuditRecord;
  });

  if (getStorageBackend() === "file") {
    await appendComplianceAuditRecordsFile(records);
  } else {
    await appendComplianceAuditRecordsPostgres(records);
  }

  return records;
}

export async function listComplianceAuditRecords(input: {
  institutionId: string;
  instructionId?: string;
  keyId?: string;
  limit?: number;
}): Promise<ComplianceAuditRecord[]> {
  if (getStorageBackend() === "file") {
    return await listComplianceAuditRecordsFile(input);
  }

  return await withStorageClient(async (client) => {
    const params: Array<string | number> = [input.institutionId];
    const clauses = ["institution_id = $1"];

    if (input.instructionId) {
      params.push(input.instructionId);
      clauses.push(`instruction_id = $${params.length}`);
    }

    if (input.keyId) {
      params.push(input.keyId);
      clauses.push(`key_id = $${params.length}`);
    }

    params.push(input.limit ?? 50);

    const result = await client.query<{ record: ComplianceAuditRecord }>(
      `
        SELECT record
        FROM lowkie_compliance_audit_records
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at DESC, event_at DESC, disclosure_id DESC
        LIMIT $${params.length}
      `,
      params,
    );

    return result.rows.map((row) => row.record);
  });
}

export function decryptComplianceAuditRecord(
  record: ComplianceAuditRecord,
  privateKeyPem: string,
): ComplianceAuditPayload {
  return JSON.parse(decryptEnvelope(record, privateKeyPem)) as ComplianceAuditPayload;
}
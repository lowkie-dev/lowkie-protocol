import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "crypto";

import type { RecoverableNote, RecoveryFile } from "../src/core/recoveryTypes";

const RECOVERY_ENCRYPTION_ALGORITHM = "aes-256-gcm" as const;
const RECOVERY_ENCRYPTION_IV_BYTES = 12;
const RECOVERY_ENCRYPTION_AUTH_TAG_BYTES = 16;

interface RecoveryEncryptionConfig {
  key: Buffer;
  keyId: string;
}

interface RecoveryEncryptionKeyInput {
  hex?: string;
  base64?: string;
}

interface RecoveryNotesCiphertextEnvelope {
  mode: "aes-256-gcm";
  keyId: string;
  ivBase64: string;
  authTagBase64: string;
  ciphertextBase64: string;
}

export interface PersistedRecoveryRecord {
  id: string;
  createdAt: string;
  recipient: string;
  sender: string;
  totalLamports: string;
  delayMs: number;
  clusterOffset: number;
  programId: string;
  rpcUrl: string;
  notes: RecoverableNote[] | RecoveryNotesCiphertextEnvelope;
  transactionNoteGroups?: number[][];
}

function parseEncryptionKey(
  keyId: string,
  input: RecoveryEncryptionKeyInput,
): RecoveryEncryptionConfig | null {
  const keyHex = input.hex?.trim();
  const keyBase64 = input.base64?.trim();

  if (!keyHex && !keyBase64) {
    return null;
  }

  const key = keyHex
    ? Buffer.from(keyHex, "hex")
    : Buffer.from(keyBase64!, "base64");

  if (key.length !== 32) {
    throw new Error(
      "Recovery encryption key must be exactly 32 bytes (256 bits).",
    );
  }

  return { key, keyId };
}

function getActiveEncryptionKeyId(): string {
  return process.env.LOWKIE_RECOVERY_ENCRYPTION_KEY_ID?.trim() || "v1";
}

function parseConfiguredKeyring(): Map<string, RecoveryEncryptionConfig> {
  const configuredKeys = new Map<string, RecoveryEncryptionConfig>();
  const keyringJson = process.env.LOWKIE_RECOVERY_ENCRYPTION_KEYRING_JSON?.trim();

  if (keyringJson) {
    const parsed = JSON.parse(keyringJson) as Record<string, RecoveryEncryptionKeyInput>;
    for (const [keyId, input] of Object.entries(parsed)) {
      const parsedKey = parseEncryptionKey(keyId, input);
      if (parsedKey) {
        configuredKeys.set(keyId, parsedKey);
      }
    }
  }

  const activeKey = parseEncryptionKey(getActiveEncryptionKeyId(), {
    hex: process.env.LOWKIE_RECOVERY_ENCRYPTION_KEY_HEX,
    base64: process.env.LOWKIE_RECOVERY_ENCRYPTION_KEY_BASE64,
  });

  if (activeKey) {
    configuredKeys.set(activeKey.keyId, activeKey);
  }

  return configuredKeys;
}

function getActiveEncryptionKey(): RecoveryEncryptionConfig | null {
  const keyring = parseConfiguredKeyring();
  return keyring.get(getActiveEncryptionKeyId()) ?? null;
}

function getDecryptionKey(keyId: string): RecoveryEncryptionConfig | null {
  return parseConfiguredKeyring().get(keyId) ?? null;
}

function encodeNotesEnvelope(
  recoveryId: string,
  notes: RecoverableNote[],
  config: RecoveryEncryptionConfig,
): RecoveryNotesCiphertextEnvelope {
  const iv = randomBytes(RECOVERY_ENCRYPTION_IV_BYTES);
  const cipher = createCipheriv(RECOVERY_ENCRYPTION_ALGORITHM, config.key, iv);
  cipher.setAAD(Buffer.from(recoveryId, "utf8"));

  const plaintext = Buffer.from(JSON.stringify(notes), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    mode: RECOVERY_ENCRYPTION_ALGORITHM,
    keyId: config.keyId,
    ivBase64: iv.toString("base64"),
    authTagBase64: authTag.toString("base64"),
    ciphertextBase64: ciphertext.toString("base64"),
  };
}

function decodeNotesEnvelope(
  recoveryId: string,
  envelope: RecoveryNotesCiphertextEnvelope,
  decryptionKey: RecoveryEncryptionConfig,
): RecoverableNote[] {
  if (envelope.mode !== RECOVERY_ENCRYPTION_ALGORITHM) {
    throw new Error(
      `Unsupported recovery encryption mode: ${envelope.mode}.`,
    );
  }

  const iv = Buffer.from(envelope.ivBase64, "base64");
  if (iv.length !== RECOVERY_ENCRYPTION_IV_BYTES) {
    throw new Error("Recovery record encryption IV has an invalid length.");
  }

  const authTag = Buffer.from(envelope.authTagBase64, "base64");
  if (authTag.length !== RECOVERY_ENCRYPTION_AUTH_TAG_BYTES) {
    throw new Error("Recovery record encryption auth tag has an invalid length.");
  }

  const decipher = createDecipheriv(
    RECOVERY_ENCRYPTION_ALGORITHM,
    decryptionKey.key,
    iv,
  );
  decipher.setAAD(Buffer.from(recoveryId, "utf8"));
  decipher.setAuthTag(authTag);

  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertextBase64, "base64")),
    decipher.final(),
  ]);

  return JSON.parse(plaintext.toString("utf8")) as RecoverableNote[];
}

function isCiphertextEnvelope(
  value: PersistedRecoveryRecord["notes"],
): value is RecoveryNotesCiphertextEnvelope {
  return !Array.isArray(value);
}

export function encodeRecoveryRecord(
  recovery: RecoveryFile,
): PersistedRecoveryRecord {
  const encryptionConfig = getActiveEncryptionKey();
  return {
    ...recovery,
    notes: encryptionConfig
      ? encodeNotesEnvelope(recovery.id, recovery.notes, encryptionConfig)
      : recovery.notes,
  };
}

export function decodeRecoveryRecord(
  persisted: PersistedRecoveryRecord,
): RecoveryFile {
  if (!isCiphertextEnvelope(persisted.notes)) {
    return {
      ...persisted,
      notes: persisted.notes,
    };
  }

  const decryptionKey = getDecryptionKey(persisted.notes.keyId);
  if (!decryptionKey) {
    throw new Error(
      `Recovery record is encrypted with keyId ${persisted.notes.keyId}, but that key is not configured.`,
    );
  }

  return {
    ...persisted,
    notes: decodeNotesEnvelope(persisted.id, persisted.notes, decryptionKey),
  };
}

export function isRecoveryEncryptionEnabled(): boolean {
  return getActiveEncryptionKey() !== null;
}
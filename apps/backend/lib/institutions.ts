import { createPublicKey } from "crypto";
import * as fs from "fs/promises";
import bs58 from "bs58";

import { resolveOptionalKeypairFromEnv } from "../src/core/utils";
import { getStorageBackend, withStorageClient } from "./db";

const CONTROL_PLANE_DIR =
  process.env.LOWKIE_CONTROL_PLANE_DIR ?? "./control-plane";
const INSTITUTIONS_DIR = `${CONTROL_PLANE_DIR}/institutions`;

export type InstitutionStatus = "ACTIVE" | "SUSPENDED" | "OFFBOARDED";
export type ComplianceViewKeyStatus = "ACTIVE" | "REVOKED";
export type InstitutionMemberRole =
  | "admin"
  | "operator"
  | "reviewer"
  | "executor"
  | "compliance";
export type InstitutionMemberStatus = "ACTIVE" | "INVITED" | "SUSPENDED";

export interface InstitutionSettlementPolicy {
  maxInstructionAmountSol: string | null;
  reviewRequiredAmountSol: string | null;
  allowedRecipientAddresses: string[];
  allowedCounterpartyIds: string[];
}

export interface InstitutionDisclosureConfig {
  defaultProfile: string;
  supportedProfiles: string[];
}

export interface InstitutionComplianceViewKeyRecord {
  keyId: string;
  algorithm: "x25519";
  publicKeyPem: string;
  status: ComplianceViewKeyStatus;
  createdAt: string;
  description: string | null;
}

export interface InstitutionComplianceConfig {
  requireEncryptedAudit: boolean;
  viewKeys: InstitutionComplianceViewKeyRecord[];
}

export interface InstitutionMemberRecord {
  walletAddress: string;
  roles: InstitutionMemberRole[];
  status: InstitutionMemberStatus;
  displayName: string | null;
  addedAt: string;
}

export interface InstitutionRecord {
  institutionId: string;
  displayName: string;
  legalName: string | null;
  status: InstitutionStatus;
  policyProfile: string;
  settlementPolicy: InstitutionSettlementPolicy;
  disclosureConfig: InstitutionDisclosureConfig;
  complianceConfig: InstitutionComplianceConfig;
  members: InstitutionMemberRecord[];
  metadata: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface InstitutionComplianceViewKeyInput {
  keyId: string;
  algorithm?: "x25519";
  publicKeyPem: string;
  status?: ComplianceViewKeyStatus;
  createdAt?: string;
  description?: string | null;
}

export interface InstitutionComplianceConfigInput {
  requireEncryptedAudit?: boolean;
  viewKeys?: InstitutionComplianceViewKeyInput[];
}

export interface InstitutionMemberInput {
  walletAddress: string;
  roles?: InstitutionMemberRole[];
  status?: InstitutionMemberStatus;
  displayName?: string | null;
  addedAt?: string;
}

export interface InstitutionCreateRequest {
  institutionId: string;
  displayName: string;
  legalName?: string;
  policyProfile?: string;
  status?: InstitutionStatus;
  settlementPolicy?: Partial<InstitutionSettlementPolicy>;
  disclosureConfig?: Partial<InstitutionDisclosureConfig>;
  complianceConfig?: InstitutionComplianceConfigInput;
  members?: InstitutionMemberInput[];
  metadata?: Record<string, string>;
}

export interface InstitutionUpdateRequest {
  displayName?: string;
  legalName?: string | null;
  policyProfile?: string;
  status?: InstitutionStatus;
  settlementPolicy?: Partial<InstitutionSettlementPolicy>;
  disclosureConfig?: Partial<InstitutionDisclosureConfig>;
  complianceConfig?: InstitutionComplianceConfigInput;
  members?: InstitutionMemberInput[];
  metadata?: Record<string, string>;
}

const BUILTIN_DEFAULT_INSTITUTIONS: InstitutionCreateRequest[] = [
  {
    institutionId: "issuer_demo_01",
    displayName: "Issuer Demo 01",
    legalName: "Lowkie Demo Issuer 01",
    policyProfile: "standard_us_settlement",
    settlementPolicy: {
      allowedCounterpartyIds: ["merchant_acquirer_01"],
      allowedRecipientAddresses: [],
      maxInstructionAmountSol: null,
      reviewRequiredAmountSol: null,
    },
    disclosureConfig: {
      defaultProfile: "operator_plus_auditor",
      supportedProfiles: ["operator", "operator_plus_auditor"],
    },
    metadata: {
      segment: "demo",
      jurisdiction: "US",
    },
  },
  {
    institutionId: "tenant-demo",
    displayName: "Tenant Demo",
    policyProfile: "standard_us_settlement",
    disclosureConfig: {
      defaultProfile: "operator",
      supportedProfiles: ["operator", "operator_plus_auditor"],
    },
  },
  {
    institutionId: "tenant-http-smoke",
    displayName: "HTTP Smoke Tenant",
    policyProfile: "standard_us_settlement",
    disclosureConfig: {
      defaultProfile: "operator",
      supportedProfiles: ["operator", "operator_plus_auditor"],
    },
  },
  {
    institutionId: "tenant-live-smoke",
    displayName: "Live Smoke Tenant",
    policyProfile: "standard_us_settlement",
    disclosureConfig: {
      defaultProfile: "operator",
      supportedProfiles: ["operator", "operator_plus_auditor"],
    },
  },
];

const DEMO_ACCESS_ENV_PATTERN = /^(1|true|yes|on)$/i;
const ALLOW_ANY_AUTHENTICATED_WALLET_FOR_BUILTIN_DEMOS = DEMO_ACCESS_ENV_PATTERN.test(
  process.env.LOWKIE_DEMO_ALLOW_ANY_AUTHENTICATED_WALLET ?? "",
);
const BUILTIN_DEFAULT_INSTITUTION_IDS = new Set(
  BUILTIN_DEFAULT_INSTITUTIONS.map((institution) => institution.institutionId),
);

let seededDefaultsPromise: Promise<void> | null = null;

function normalizeStringArray(values: unknown): string[] {
  if (!Array.isArray(values)) {
    return [];
  }

  return Array.from(
    new Set(
      values
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    ),
  );
}

function normalizeWalletAddress(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const decoded = bs58.decode(trimmed);
    return decoded.length === 32 ? trimmed : null;
  } catch {
    return null;
  }
}

function normalizeMemberRoles(values: unknown): InstitutionMemberRole[] {
  if (!Array.isArray(values)) {
    return [];
  }

  const allowedRoles = new Set<InstitutionMemberRole>([
    "admin",
    "operator",
    "reviewer",
    "executor",
    "compliance",
  ]);

  return Array.from(
    new Set(
      values.filter(
        (value): value is InstitutionMemberRole =>
          typeof value === "string" && allowedRoles.has(value as InstitutionMemberRole),
      ),
    ),
  ).sort();
}

function parseConfiguredDefaultMembers(): InstitutionMemberInput[] {
  const raw = process.env.LOWKIE_DEFAULT_INSTITUTION_MEMBERS_JSON?.trim();
  if (!raw) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is InstitutionMemberInput =>
            !!entry && typeof entry === "object" && typeof (entry as InstitutionMemberInput).walletAddress === "string",
        )
      : [];
  } catch {
    return [];
  }
}

function buildDefaultMemberInputs(): InstitutionMemberInput[] {
  const members: InstitutionMemberInput[] = [...parseConfiguredDefaultMembers()];

  const anchorWallet = resolveOptionalKeypairFromEnv("ANCHOR_WALLET")?.keypair.publicKey.toBase58();
  if (anchorWallet) {
    members.push({
      walletAddress: anchorWallet,
      roles: ["admin", "operator", "reviewer", "compliance"],
      displayName: "Platform Admin",
      status: "ACTIVE",
    });
  }

  const senderWallet = resolveOptionalKeypairFromEnv("SENDER_WALLET")?.keypair.publicKey.toBase58();
  if (senderWallet) {
    members.push({
      walletAddress: senderWallet,
      roles: ["executor"],
      displayName: "Settlement Executor",
      status: "ACTIVE",
    });
  }

  const relayerWallet = resolveOptionalKeypairFromEnv("RELAYER_KEYPAIR_PATH")?.keypair.publicKey.toBase58();
  if (relayerWallet) {
    members.push({
      walletAddress: relayerWallet,
      roles: ["executor"],
      displayName: "Relayer Executor",
      status: "ACTIVE",
    });
  }

  return members;
}

function normalizeInstitutionMembers(
  values: InstitutionMemberInput[] | undefined,
  nowIso: string,
): InstitutionMemberRecord[] {
  const deduped = new Map<string, InstitutionMemberRecord>();

  for (const candidate of [...buildDefaultMemberInputs(), ...(values ?? [])]) {
    if (!candidate || typeof candidate !== "object") {
      continue;
    }

    const walletAddress = normalizeWalletAddress(candidate.walletAddress);
    if (!walletAddress) {
      continue;
    }

    const roles = normalizeMemberRoles(candidate.roles);
    if (roles.length === 0) {
      continue;
    }

    const existing = deduped.get(walletAddress);
    deduped.set(walletAddress, {
      walletAddress,
      roles: Array.from(
        new Set([...(existing?.roles ?? []), ...roles]),
      ).sort() as InstitutionMemberRole[],
      status:
        candidate.status === "INVITED" || candidate.status === "SUSPENDED"
          ? candidate.status
          : existing?.status ?? "ACTIVE",
      displayName:
        typeof candidate.displayName === "string"
          ? candidate.displayName.trim() || null
          : candidate.displayName === null
            ? null
            : existing?.displayName ?? null,
      addedAt: candidate.addedAt?.trim() || existing?.addedAt || nowIso,
    });
  }

  return Array.from(deduped.values()).sort((left, right) =>
    left.walletAddress.localeCompare(right.walletAddress),
  );
}

function sanitizeMetadata(metadata: unknown): Record<string, string> {
  if (!metadata || typeof metadata !== "object") {
    return {};
  }

  return Object.fromEntries(
    Object.entries(metadata).filter(
      (entry): entry is [string, string] =>
        typeof entry[0] === "string" &&
        typeof entry[1] === "string" &&
        entry[1].trim().length > 0,
    ),
  );
}

function normalizeAmountString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? trimmed : null;
}

function normalizeDisclosureConfig(
  value: InstitutionCreateRequest["disclosureConfig"],
): InstitutionDisclosureConfig {
  const supportedProfiles = normalizeStringArray(value?.supportedProfiles);
  const defaultProfile = value?.defaultProfile?.trim() || supportedProfiles[0] || "operator_plus_auditor";
  return {
    defaultProfile,
    supportedProfiles: supportedProfiles.includes(defaultProfile)
      ? supportedProfiles
      : [defaultProfile, ...supportedProfiles],
  };
}

function validateComplianceViewKeyPem(publicKeyPem: string): void {
  const parsed = createPublicKey(publicKeyPem);
  if (parsed.asymmetricKeyType !== "x25519") {
    throw new Error("Compliance view keys must use X25519 public keys in PEM format.");
  }
}

function normalizeComplianceViewKeys(
  values: InstitutionComplianceConfigInput["viewKeys"],
  nowIso: string,
): InstitutionComplianceViewKeyRecord[] {
  if (!Array.isArray(values)) {
    return [];
  }

  const deduped = new Map<string, InstitutionComplianceViewKeyRecord>();

  for (const candidate of values) {
    if (!candidate || typeof candidate !== "object") {
      continue;
    }

    const keyId = candidate.keyId?.trim();
    const publicKeyPem = candidate.publicKeyPem?.trim();
    if (!keyId || !publicKeyPem) {
      continue;
    }

    validateComplianceViewKeyPem(publicKeyPem);

    deduped.set(keyId, {
      keyId,
      algorithm: "x25519",
      publicKeyPem,
      status: candidate.status ?? "ACTIVE",
      createdAt: candidate.createdAt?.trim() || nowIso,
      description: candidate.description?.trim() || null,
    });
  }

  return Array.from(deduped.values()).sort((left, right) =>
    left.keyId.localeCompare(right.keyId),
  );
}

function normalizeComplianceConfig(
  value: InstitutionCreateRequest["complianceConfig"],
  nowIso: string,
): InstitutionComplianceConfig {
  const viewKeys = normalizeComplianceViewKeys(value?.viewKeys, nowIso);
  return {
    requireEncryptedAudit:
      typeof value?.requireEncryptedAudit === "boolean"
        ? value.requireEncryptedAudit
        : viewKeys.length > 0,
    viewKeys,
  };
}

function normalizeSettlementPolicy(
  value: InstitutionCreateRequest["settlementPolicy"],
): InstitutionSettlementPolicy {
  return {
    maxInstructionAmountSol: normalizeAmountString(value?.maxInstructionAmountSol),
    reviewRequiredAmountSol: normalizeAmountString(value?.reviewRequiredAmountSol),
    allowedRecipientAddresses: normalizeStringArray(value?.allowedRecipientAddresses),
    allowedCounterpartyIds: normalizeStringArray(value?.allowedCounterpartyIds),
  };
}

function buildInstitutionRecord(
  input: InstitutionCreateRequest,
  nowIso: string,
): InstitutionRecord {
  return {
    institutionId: input.institutionId.trim(),
    displayName: input.displayName.trim(),
    legalName: input.legalName?.trim() || null,
    status: input.status ?? "ACTIVE",
    policyProfile: input.policyProfile?.trim() || "standard_us_settlement",
    settlementPolicy: normalizeSettlementPolicy(input.settlementPolicy),
    disclosureConfig: normalizeDisclosureConfig(input.disclosureConfig),
    complianceConfig: normalizeComplianceConfig(input.complianceConfig, nowIso),
    members: normalizeInstitutionMembers(input.members, nowIso),
    metadata: sanitizeMetadata(input.metadata),
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function normalizeStoredInstitutionRecord(record: InstitutionRecord): InstitutionRecord {
  const nowIso = record.updatedAt || record.createdAt || new Date().toISOString();

  return {
    institutionId: record.institutionId.trim(),
    displayName: record.displayName?.trim() || record.institutionId.trim(),
    legalName: record.legalName?.trim() || null,
    status: record.status ?? "ACTIVE",
    policyProfile: record.policyProfile?.trim() || "standard_us_settlement",
    settlementPolicy: normalizeSettlementPolicy(record.settlementPolicy),
    disclosureConfig: normalizeDisclosureConfig(record.disclosureConfig),
    complianceConfig: normalizeComplianceConfig(record.complianceConfig, nowIso),
    members: normalizeInstitutionMembers(record.members, nowIso),
    metadata: sanitizeMetadata(record.metadata),
    createdAt: record.createdAt || nowIso,
    updatedAt: record.updatedAt || nowIso,
  };
}

function institutionFilePath(institutionId: string): string {
  return `${INSTITUTIONS_DIR}/${institutionId}.json`;
}

async function ensureInstitutionsDir(): Promise<void> {
  await fs.mkdir(INSTITUTIONS_DIR, { recursive: true });
}

async function readInstitutionFile(
  institutionId: string,
): Promise<InstitutionRecord | null> {
  try {
    const raw = await fs.readFile(institutionFilePath(institutionId), "utf8");
    return normalizeStoredInstitutionRecord(JSON.parse(raw) as InstitutionRecord);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function writeInstitutionFile(record: InstitutionRecord): Promise<void> {
  await ensureInstitutionsDir();
  await fs.writeFile(
    institutionFilePath(record.institutionId),
    JSON.stringify(record, null, 2),
    { mode: 0o600 },
  );
}

async function listInstitutionFiles(): Promise<InstitutionRecord[]> {
  await ensureInstitutionsDir();
  const fileNames = (await fs.readdir(INSTITUTIONS_DIR)).filter((name) =>
    name.endsWith(".json"),
  );
  const records = await Promise.all(
    fileNames.map(async (fileName) => {
      const raw = await fs.readFile(`${INSTITUTIONS_DIR}/${fileName}`, "utf8");
      return normalizeStoredInstitutionRecord(
        JSON.parse(raw) as InstitutionRecord,
      );
    }),
  );

  return records.sort((left, right) =>
    left.displayName.localeCompare(right.displayName),
  );
}

function parseConfiguredDefaultInstitutions(): InstitutionCreateRequest[] {
  const raw = process.env.LOWKIE_DEFAULT_INSTITUTIONS_JSON?.trim();
  if (!raw) {
    return BUILTIN_DEFAULT_INSTITUTIONS;
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return BUILTIN_DEFAULT_INSTITUTIONS;
    }

    const configured = parsed.filter(
      (entry): entry is InstitutionCreateRequest =>
        !!entry &&
        typeof entry === "object" &&
        typeof (entry as InstitutionCreateRequest).institutionId === "string" &&
        typeof (entry as InstitutionCreateRequest).displayName === "string",
    );

    return configured.length > 0 ? configured : BUILTIN_DEFAULT_INSTITUTIONS;
  } catch {
    return BUILTIN_DEFAULT_INSTITUTIONS;
  }
}

async function insertInstitutionIfMissing(record: InstitutionRecord): Promise<void> {
  if (getStorageBackend() === "file") {
    const existing = await readInstitutionFile(record.institutionId);
    if (!existing) {
      await writeInstitutionFile(record);
    }
    return;
  }

  await withStorageClient(async (client) => {
    await client.query(
      `
        INSERT INTO lowkie_institutions (
          institution_id,
          created_at,
          updated_at,
          record
        )
        VALUES ($1, $2, $3, $4::jsonb)
        ON CONFLICT (institution_id) DO NOTHING
      `,
      [
        record.institutionId,
        record.createdAt,
        record.updatedAt,
        JSON.stringify(record),
      ],
    );
  });
}

export async function ensureDefaultInstitutions(): Promise<void> {
  if (!seededDefaultsPromise) {
    seededDefaultsPromise = (async () => {
      const nowIso = new Date().toISOString();
      const defaults = parseConfiguredDefaultInstitutions().map((entry) =>
        buildInstitutionRecord(entry, nowIso),
      );

      for (const institution of defaults) {
        await insertInstitutionIfMissing(institution);
      }
    })();
  }

  await seededDefaultsPromise;
}

export function validateInstitutionCreateRequest(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return "Request body must be an object.";
  }

  const request = value as InstitutionCreateRequest;
  if (!request.institutionId?.trim()) {
    return "institutionId is required.";
  }

  if (!/^[a-z0-9][a-z0-9_-]{2,63}$/i.test(request.institutionId.trim())) {
    return "institutionId must be 3-64 characters and use only letters, numbers, _ or -.";
  }

  if (!request.displayName?.trim()) {
    return "displayName is required.";
  }

  if (Array.isArray(request.members)) {
    const seenWallets = new Set<string>();
    for (const member of request.members) {
      const walletAddress = normalizeWalletAddress(member?.walletAddress);
      if (!walletAddress) {
        return "Each institution member requires a valid walletAddress.";
      }
      if (seenWallets.has(walletAddress)) {
        return `Duplicate institution member wallet: ${walletAddress}.`;
      }
      seenWallets.add(walletAddress);

      if (normalizeMemberRoles(member.roles).length === 0) {
        return `Institution member ${walletAddress} requires at least one role.`;
      }
    }
  }

  if (Array.isArray(request.complianceConfig?.viewKeys)) {
    const seenKeyIds = new Set<string>();
    for (const key of request.complianceConfig.viewKeys) {
      if (!key?.keyId?.trim()) {
        return "Each compliance view key requires keyId.";
      }
      if (!key.publicKeyPem?.trim()) {
        return `Compliance view key ${key.keyId.trim()} requires publicKeyPem.`;
      }
      if (seenKeyIds.has(key.keyId.trim())) {
        return `Duplicate compliance view key id: ${key.keyId.trim()}.`;
      }
      seenKeyIds.add(key.keyId.trim());

      try {
        validateComplianceViewKeyPem(key.publicKeyPem.trim());
      } catch (error) {
        return error instanceof Error ? error.message : "Invalid compliance view key.";
      }
    }
  }

  return null;
}

export function validateInstitutionUpdateRequest(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return "Request body must be an object.";
  }

  const request = value as InstitutionUpdateRequest;

  if (
    typeof request.displayName === "string" &&
    request.displayName.trim().length === 0
  ) {
    return "displayName cannot be empty when provided.";
  }

  if (
    typeof request.policyProfile === "string" &&
    request.policyProfile.trim().length === 0
  ) {
    return "policyProfile cannot be empty when provided.";
  }

  if (Array.isArray(request.members)) {
    const seenWallets = new Set<string>();
    for (const member of request.members) {
      const walletAddress = normalizeWalletAddress(member?.walletAddress);
      if (!walletAddress) {
        return "Each institution member requires a valid walletAddress.";
      }
      if (seenWallets.has(walletAddress)) {
        return `Duplicate institution member wallet: ${walletAddress}.`;
      }
      seenWallets.add(walletAddress);

      if (normalizeMemberRoles(member.roles).length === 0) {
        return `Institution member ${walletAddress} requires at least one role.`;
      }
    }
  }

  if (Array.isArray(request.complianceConfig?.viewKeys)) {
    const seenKeyIds = new Set<string>();
    for (const key of request.complianceConfig.viewKeys) {
      if (!key?.keyId?.trim()) {
        return "Each compliance view key requires keyId.";
      }
      if (!key.publicKeyPem?.trim()) {
        return `Compliance view key ${key.keyId.trim()} requires publicKeyPem.`;
      }
      if (seenKeyIds.has(key.keyId.trim())) {
        return `Duplicate compliance view key id: ${key.keyId.trim()}.`;
      }
      seenKeyIds.add(key.keyId.trim());

      try {
        validateComplianceViewKeyPem(key.publicKeyPem.trim());
      } catch (error) {
        return error instanceof Error ? error.message : "Invalid compliance view key.";
      }
    }
  }

  return null;
}

export async function listInstitutions(): Promise<InstitutionRecord[]> {
  await ensureDefaultInstitutions();

  if (getStorageBackend() === "file") {
    return await listInstitutionFiles();
  }

  return await withStorageClient(async (client) => {
    const result = await client.query<{ record: InstitutionRecord }>(
      `
        SELECT record
        FROM lowkie_institutions
        ORDER BY record->>'displayName' ASC, institution_id ASC
      `,
    );

    return result.rows.map((row) => normalizeStoredInstitutionRecord(row.record));
  });
}

export function getInstitutionMember(
  institution: InstitutionRecord,
  walletAddress: string,
): InstitutionMemberRecord | null {
  const normalizedWalletAddress = normalizeWalletAddress(walletAddress);
  if (!normalizedWalletAddress) {
    return null;
  }

  const explicitMember = institution.members.find(
    (member) =>
      member.status === "ACTIVE" && member.walletAddress === normalizedWalletAddress,
  );
  if (explicitMember) {
    return explicitMember;
  }

  if (
    ALLOW_ANY_AUTHENTICATED_WALLET_FOR_BUILTIN_DEMOS &&
    BUILTIN_DEFAULT_INSTITUTION_IDS.has(institution.institutionId)
  ) {
    return {
      walletAddress: normalizedWalletAddress,
      roles: ["compliance", "executor", "operator", "reviewer"],
      status: "ACTIVE",
      displayName: "Demo Authenticated Wallet",
      addedAt: institution.updatedAt || institution.createdAt,
    };
  }

  return null;
}

export function institutionMemberHasAnyRole(
  member: InstitutionMemberRecord | null,
  roles: readonly InstitutionMemberRole[],
): boolean {
  if (!member) {
    return false;
  }

  return roles.some((role) => member.roles.includes(role));
}

export async function listInstitutionsForWallet(
  walletAddress: string,
): Promise<InstitutionRecord[]> {
  const institutions = await listInstitutions();
  return institutions.filter((institution) => !!getInstitutionMember(institution, walletAddress));
}

export async function getInstitution(
  institutionId: string,
): Promise<InstitutionRecord | null> {
  await ensureDefaultInstitutions();

  if (getStorageBackend() === "file") {
    return await readInstitutionFile(institutionId);
  }

  return await withStorageClient(async (client) => {
    const result = await client.query<{ record: InstitutionRecord }>(
      `
        SELECT record
        FROM lowkie_institutions
        WHERE institution_id = $1
      `,
      [institutionId],
    );

    return result.rows[0]?.record
      ? normalizeStoredInstitutionRecord(result.rows[0].record)
      : null;
  });
}

export async function createInstitution(
  input: InstitutionCreateRequest,
): Promise<{ created: boolean; institution: InstitutionRecord }> {
  await ensureDefaultInstitutions();

  const institutionId = input.institutionId.trim();
  const existing = await getInstitution(institutionId);
  if (existing) {
    return { created: false, institution: existing };
  }

  const institution = buildInstitutionRecord(input, new Date().toISOString());

  if (getStorageBackend() === "file") {
    await writeInstitutionFile(institution);
    return { created: true, institution };
  }

  await withStorageClient(async (client) => {
    await client.query(
      `
        INSERT INTO lowkie_institutions (
          institution_id,
          created_at,
          updated_at,
          record
        )
        VALUES ($1, $2, $3, $4::jsonb)
      `,
      [
        institution.institutionId,
        institution.createdAt,
        institution.updatedAt,
        JSON.stringify(institution),
      ],
    );
  });

  return { created: true, institution };
}

export async function updateInstitution(
  institutionId: string,
  input: InstitutionUpdateRequest,
): Promise<InstitutionRecord | null> {
  await ensureDefaultInstitutions();

  const existing = await getInstitution(institutionId);
  if (!existing) {
    return null;
  }

  const updatedAt = new Date().toISOString();
  const merged: InstitutionRecord = normalizeStoredInstitutionRecord({
    ...existing,
    displayName:
      typeof input.displayName === "string"
        ? input.displayName.trim() || existing.displayName
        : existing.displayName,
    legalName:
      typeof input.legalName === "string"
        ? input.legalName.trim() || null
        : input.legalName === null
          ? null
          : existing.legalName,
    policyProfile:
      typeof input.policyProfile === "string"
        ? input.policyProfile.trim() || existing.policyProfile
        : existing.policyProfile,
    status: input.status ?? existing.status,
    settlementPolicy: {
      ...existing.settlementPolicy,
      ...(input.settlementPolicy ?? {}),
    },
    disclosureConfig: {
      ...existing.disclosureConfig,
      ...(input.disclosureConfig ?? {}),
    },
    complianceConfig: input.complianceConfig
      ? normalizeComplianceConfig(input.complianceConfig, updatedAt)
      : existing.complianceConfig,
    members: input.members
      ? normalizeInstitutionMembers(input.members, updatedAt)
      : existing.members,
    metadata:
      input.metadata !== undefined
        ? sanitizeMetadata(input.metadata)
        : existing.metadata,
    updatedAt,
  });

  if (getStorageBackend() === "file") {
    await writeInstitutionFile(merged);
    return merged;
  }

  await withStorageClient(async (client) => {
    await client.query(
      `
        UPDATE lowkie_institutions
        SET updated_at = $2,
            record = $3::jsonb
        WHERE institution_id = $1
      `,
      [merged.institutionId, merged.updatedAt, JSON.stringify(merged)],
    );
  });

  return merged;
}
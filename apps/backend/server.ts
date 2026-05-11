import dotenv from "dotenv";
import Fastify, { FastifyRequest, FastifyReply } from "fastify";
import cors from "@fastify/cors";
import { createHash, createHmac } from "crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  lowkieSend,
  lowkieBuildDeposits,
  lowkieSubmitDeposits,
  SendResult,
  WithdrawalFailedError,
  isTransientBuildRpcError,
} from "./src/core/send";
import {
  recoverWithdrawal,
  recoverRefund,
  listRecoverableTransfers,
} from "./src/core/recover";
import { loadRecoveryFile, deleteRecoveryFile } from "./src/core/recoveryStore";
import {
  inspectLowkieReadiness,
  LowkieReadinessError,
} from "./src/core/readiness";
import {
  DEFAULT_WALLET_PATH,
  SUPPORTED_DENOMINATION_DISPLAY,
  SUPPORTED_DENOMINATION_LAMPORTS,
} from "./src/core/constants";
import { derivePoolPda } from "./src/core/arciumAccounts";
import {
  createAnchorConnection,
  createAnchorProvider,
  loadLowkieProgram,
  loadLowkieProgramRuntimeConfig,
  loadLowkieRpcRuntimeConfig,
} from "./src/core/programContext";
import { resolveRemoteRelayerConfig } from "./src/core/relayClient";
import { executeRelayRequest } from "./src/core/relayer";
import { RelayRequest } from "./src/core/relayProtocol";
import {
  redactAmountSol,
  redactErrorMessage,
  redactValue,
} from "./src/core/privacyLogging";
import {
  resolveKeypairFromEnv,
  resolveOptionalKeypairFromEnv,
  resolveOptionalPathFromEnv,
} from "./src/core/utils";
import {
  createFixedWindowRateLimiter,
  isAuthorized,
  isCorsOriginAllowed,
  INSTITUTION_ACCESS_HEADERS,
  verifyInstitutionAccessAuthorization,
  RECOVERY_AUTH_HEADERS,
  resolveApiSecurityConfig,
  verifyRecoveryAuthorization,
} from "./lib/security";
import {
  canExecuteInstruction,
  createSettlementInstruction,
  getInstructionAmountSol,
  getSettlementInstruction,
  listSettlementInstructions,
  recordInstructionExecutionOutcome,
  recordInstructionExecutionStart,
  resolveInstructionReconciliation,
  reviewSettlementInstruction,
  transitionSettlementInstruction,
  validateSettlementInstructionRequest,
} from "./lib/controlPlane";
import { listComplianceAuditRecords } from "./lib/complianceAudit";
import { getStorageBackend } from "./lib/db";
import {
  createInstitution,
  getInstitution,
  getInstitutionMember,
  institutionMemberHasAnyRole,
  type InstitutionCreateRequest,
  type InstitutionMemberInput,
  type InstitutionRecord,
  listInstitutions,
  listInstitutionsForWallet,
  updateInstitution,
  validateInstitutionCreateRequest,
  validateInstitutionUpdateRequest,
} from "./lib/institutions";

dotenv.config();

// ── Global error handlers — prevent silent crashes ──────────────────────────
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
});
process.on("uncaughtException", (error) => {
  console.error("Uncaught exception:", error);
  process.exit(1);
});

const HOST =
  process.env.HOST ??
  process.env.BACKEND_HOST ??
  process.env.FRONTEND_HOST ??
  "0.0.0.0";
const PORT = Number(
  process.env.PORT ??
    process.env.BACKEND_PORT ??
    process.env.FRONTEND_PORT ??
    "5174",
);
const {
  rpcUrl: RPC,
  network: NETWORK,
  runtimeSafety: RUNTIME_SAFETY,
} = loadLowkieRpcRuntimeConfig();
const SECURITY = resolveApiSecurityConfig({
  env: process.env,
  host: HOST,
  network: NETWORK,
});

type ActorRole = "operator" | "reviewer" | "executor";

const ACTOR_ROLE_HEADER = "x-lowkie-actor-role";
const INTERNAL_EXECUTOR_TOKEN_HEADER = "x-lowkie-internal-executor-token";
const ENFORCE_ACTOR_ROLE =
  (process.env.LOWKIE_ENFORCE_ACTOR_ROLE ?? "true").toLowerCase() === "true";
const INTERNAL_EXECUTOR_TOKEN =
  process.env.LOWKIE_INTERNAL_EXECUTION_TOKEN?.trim() || undefined;
const EXECUTION_BINDING_SECRET =
  process.env.LOWKIE_EXECUTION_BINDING_SECRET?.trim() ||
  SECURITY.apiAuthToken ||
  "local-dev-execution-binding-secret";
const EXECUTION_BINDING_TTL_MS = Number.parseInt(
  process.env.LOWKIE_EXECUTION_BINDING_TTL_MS ?? "600000",
  10,
);
const PLATFORM_ADMIN_WALLETS = (() => {
  const wallets = new Set<string>();
  const configured = process.env.LOWKIE_PLATFORM_ADMIN_WALLETS?.trim();

  if (configured) {
    for (const candidate of configured.split(",")) {
      const trimmed = candidate.trim();
      if (trimmed) {
        wallets.add(trimmed);
      }
    }
  }

  const anchorWallet = resolveOptionalKeypairFromEnv("ANCHOR_WALLET")?.keypair.publicKey.toBase58();
  if (anchorWallet) {
    wallets.add(anchorWallet);
  }

  return wallets;
})();
const DEMO_ACCESS_ENV_PATTERN = /^(1|true|yes|on)$/i;
const ALLOW_DEMO_SELF_SERVICE_INSTITUTION_CREATION = DEMO_ACCESS_ENV_PATTERN.test(
  process.env.LOWKIE_DEMO_ALLOW_ANY_AUTHENTICATED_WALLET ?? "",
);

const INSTITUTION_READ_ROLES = [
  "admin",
  "operator",
  "reviewer",
  "executor",
  "compliance",
] as const;
const INSTITUTION_CREATE_ROLES = ["admin", "operator"] as const;
const INSTITUTION_REVIEW_ROLES = ["admin", "reviewer"] as const;
const INSTITUTION_EXECUTION_ROLES = ["admin", "executor"] as const;
const INSTITUTION_COMPLIANCE_ROLES = ["admin", "reviewer", "compliance"] as const;
const INSTITUTION_ADMIN_ROLES = ["admin"] as const;

function withCreatorMembership(
  request: InstitutionCreateRequest,
  walletAddress: string,
): InstitutionCreateRequest {
  const creatorMember: InstitutionMemberInput = {
    walletAddress,
    roles: ["admin", "operator", "reviewer", "executor", "compliance"],
    displayName: "Institution Creator",
    status: "ACTIVE",
  };

  return {
    ...request,
    members: [...(request.members ?? []), creatorMember],
  };
}

function parseTenantMaxAmountSolPolicy(): Readonly<Record<string, number>> {
  const raw = process.env.LOWKIE_TENANT_MAX_AMOUNT_SOL_JSON?.trim();
  if (!raw) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, number] =>
          typeof entry[0] === "string" &&
          typeof entry[1] === "number" &&
          Number.isFinite(entry[1]) &&
          entry[1] > 0,
      ),
    );
  } catch {
    return {};
  }
}

function parseTenantRecipientAllowlistPolicy(): Readonly<Record<string, string[]>> {
  const raw = process.env.LOWKIE_TENANT_ALLOWED_RECIPIENTS_JSON?.trim();
  if (!raw) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(parsed).map(([tenantId, recipients]) => [
        tenantId,
        Array.isArray(recipients)
          ? recipients
              .filter((recipient): recipient is string => typeof recipient === "string")
              .map((recipient) => recipient.trim())
              .filter((recipient) => recipient.length > 0)
          : [],
      ]),
    );
  } catch {
    return {};
  }
}

const TENANT_MAX_AMOUNT_SOL_POLICY = parseTenantMaxAmountSolPolicy();
const TENANT_ALLOWED_RECIPIENTS_POLICY = parseTenantRecipientAllowlistPolicy();

function parseConfiguredAmountSol(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseCreateRequestTotalAmountSol(counterparties: unknown): number {
  if (!Array.isArray(counterparties)) {
    return NaN;
  }

  return counterparties.reduce((total, counterparty) => {
    if (!counterparty || typeof counterparty !== "object") {
      return total;
    }

    const amount = Number((counterparty as { amount?: string }).amount ?? "");
    return total + (Number.isFinite(amount) ? amount : 0);
  }, 0);
}

function checkTenantExecutionPolicy(input: {
  tenantId: string;
  amountSol: number;
  recipientAddress: string | null;
  counterpartyIds?: string[];
  institution?: InstitutionRecord | null;
}): string | null {
  const tenantId = input.tenantId.trim();
  if (!tenantId) {
    return "tenantId is required for tenant execution policy checks.";
  }

  const maxAmountSol =
    parseConfiguredAmountSol(input.institution?.settlementPolicy.maxInstructionAmountSol) ??
    TENANT_MAX_AMOUNT_SOL_POLICY[tenantId];
  if (typeof maxAmountSol === "number" && input.amountSol > maxAmountSol) {
    return `Instruction amount exceeds tenant policy max (${maxAmountSol} SOL).`;
  }

  const recipientAllowlist =
    input.institution?.settlementPolicy.allowedRecipientAddresses.length
      ? input.institution.settlementPolicy.allowedRecipientAddresses
      : TENANT_ALLOWED_RECIPIENTS_POLICY[tenantId];
  if (Array.isArray(recipientAllowlist) && recipientAllowlist.length > 0) {
    if (!input.recipientAddress || !recipientAllowlist.includes(input.recipientAddress)) {
      return "Instruction recipient is not allowlisted for this tenant.";
    }
  }

  const allowedCounterpartyIds = input.institution?.settlementPolicy.allowedCounterpartyIds;
  if (
    Array.isArray(allowedCounterpartyIds) &&
    allowedCounterpartyIds.length > 0 &&
    Array.isArray(input.counterpartyIds) &&
    input.counterpartyIds.some(
      (counterpartyId) => !allowedCounterpartyIds.includes(counterpartyId),
    )
  ) {
    return "Instruction counterparty is not allowlisted for this tenant.";
  }

  return null;
}

function computeExecutionIntentHash(input: {
  instructionId: string;
  tenantId: string;
  sender: string;
  recipient: string;
  totalLamports: string;
  delayMs: number;
}): string {
  const normalized = [
    input.instructionId,
    input.tenantId,
    input.sender,
    input.recipient,
    input.totalLamports,
    String(input.delayMs),
  ].join("|");

  return createHash("sha256").update(normalized).digest("hex");
}

function issueExecutionBindingToken(input: {
  instructionId: string;
  tenantId: string;
  sender: string;
  recipient: string;
  totalLamports: string;
  delayMs: number;
}): string {
  const payload = {
    v: 1,
    instructionId: input.instructionId,
    tenantId: input.tenantId,
    sender: input.sender,
    recipient: input.recipient,
    totalLamports: input.totalLamports,
    delayMs: input.delayMs,
    intentHash: computeExecutionIntentHash(input),
    exp: Date.now() + Math.max(30_000, EXECUTION_BINDING_TTL_MS),
  };
  const payloadJson = JSON.stringify(payload);
  const payloadBase64 = Buffer.from(payloadJson, "utf8").toString("base64url");
  const signature = createHmac("sha256", EXECUTION_BINDING_SECRET)
    .update(payloadBase64)
    .digest("base64url");
  return `${payloadBase64}.${signature}`;
}

function verifyExecutionBindingToken(token: string): {
  ok: boolean;
  error?: string;
  payload?: {
    instructionId: string;
    tenantId: string;
    sender: string;
    recipient: string;
    totalLamports: string;
    delayMs: number;
    intentHash: string;
    exp: number;
  };
} {
  const [payloadBase64, signature] = token.split(".", 2);
  if (!payloadBase64 || !signature) {
    return { ok: false, error: "Invalid execution binding token format." };
  }

  const expectedSignature = createHmac("sha256", EXECUTION_BINDING_SECRET)
    .update(payloadBase64)
    .digest("base64url");
  if (signature !== expectedSignature) {
    return { ok: false, error: "Invalid execution binding token signature." };
  }

  try {
    const payload = JSON.parse(
      Buffer.from(payloadBase64, "base64url").toString("utf8"),
    ) as {
      instructionId: string;
      tenantId: string;
      sender: string;
      recipient: string;
      totalLamports: string;
      delayMs: number;
      intentHash: string;
      exp: number;
    };

    if (Date.now() > payload.exp) {
      return { ok: false, error: "Execution binding token has expired." };
    }

    return { ok: true, payload };
  } catch {
    return { ok: false, error: "Execution binding token payload is invalid." };
  }
}

function resolveActorRole(request: FastifyRequest): ActorRole | null {
  const rawRole = request.headers[ACTOR_ROLE_HEADER];
  if (typeof rawRole !== "string") {
    return null;
  }

  const normalized = rawRole.trim().toLowerCase();
  if (
    normalized === "operator" ||
    normalized === "reviewer" ||
    normalized === "executor"
  ) {
    return normalized;
  }

  return null;
}

function requireActorRole(
  request: FastifyRequest,
  reply: FastifyReply,
  allowedRoles: readonly ActorRole[],
): boolean {
  if (!ENFORCE_ACTOR_ROLE) {
    return true;
  }

  const actorRole = resolveActorRole(request);
  if (!actorRole) {
    reply.status(403).send({
      success: false,
      error: `${ACTOR_ROLE_HEADER} is required and must be one of operator, reviewer, executor`,
    });
    return false;
  }

  if (!allowedRoles.includes(actorRole)) {
    reply.status(403).send({
      success: false,
      error: `Role ${actorRole} is not allowed for this operation`,
    });
    return false;
  }

  return true;
}

function requireInternalExecutorToken(
  request: FastifyRequest,
  reply: FastifyReply,
): boolean {
  if (!INTERNAL_EXECUTOR_TOKEN) {
    reply.status(503).send({
      success: false,
      error:
        "LOWKIE_INTERNAL_EXECUTION_TOKEN is not configured. Backend-signed execution is disabled.",
    });
    return false;
  }

  const provided = request.headers[INTERNAL_EXECUTOR_TOKEN_HEADER];
  if (typeof provided !== "string" || provided !== INTERNAL_EXECUTOR_TOKEN) {
    reply.status(403).send({
      success: false,
      error: "Missing or invalid internal executor token",
    });
    return false;
  }

  return true;
}

function authorizeInstitutionPrincipal(
  request: FastifyRequest,
  reply: FastifyReply,
): string | null {
  const verification = verifyInstitutionAccessAuthorization(
    request.headers as Record<string, unknown>,
  );
  if (!verification.ok) {
    reply.status(401).send({ success: false, error: verification.error });
    return null;
  }

  return verification.walletAddress;
}

async function authorizeInstitutionAccess(
  request: FastifyRequest,
  reply: FastifyReply,
  institutionId: string,
  allowedRoles: readonly (
    | "admin"
    | "operator"
    | "reviewer"
    | "executor"
    | "compliance"
  )[],
): Promise<{ walletAddress: string; institution: InstitutionRecord } | null> {
  const walletAddress = authorizeInstitutionPrincipal(request, reply);
  if (!walletAddress) {
    return null;
  }

  let institution: InstitutionRecord | null;
  try {
    institution = await getInstitution(institutionId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      "Institution access authorization error:",
      redactErrorMessage(message),
    );
    reply.status(500).send({
      success: false,
      error: "Failed to authorize institution access",
    });
    return null;
  }

  if (!institution) {
    reply.status(404).send({ success: false, error: "Institution not found" });
    return null;
  }

  if (PLATFORM_ADMIN_WALLETS.has(walletAddress)) {
    return { walletAddress, institution };
  }

  const member = getInstitutionMember(institution, walletAddress);
  if (!member) {
    reply.status(403).send({
      success: false,
      error: "You do not have access to this institution.",
    });
    return null;
  }

  if (!institutionMemberHasAnyRole(member, allowedRoles)) {
    reply.status(403).send({
      success: false,
      error: "Your institution membership does not permit this action.",
    });
    return null;
  }

  return { walletAddress, institution };
}

const REMOTE_RELAYER = resolveRemoteRelayerConfig();
const rateLimit = createFixedWindowRateLimiter(SECURITY);

let sendInFlight = false;
let relayInFlight = false;
const HEALTH_CACHE_TTL_MS = parseInt(
  process.env.LOWKIE_HEALTH_CACHE_TTL_MS ?? "15000",
);

let healthPayloadCache: {
  expiresAtMs: number;
  payload: Record<string, unknown>;
} | null = null;

function resolveRecoveryWalletAddress(request: FastifyRequest): string | null {
  const queryWallet = (request.query as Record<string, unknown> | undefined)
    ?.wallet;
  if (typeof queryWallet === "string" && queryWallet.length > 0) {
    return queryWallet;
  }

  const headerWallet = request.headers[RECOVERY_AUTH_HEADERS.wallet];
  return typeof headerWallet === "string" && headerWallet.length > 0
    ? headerWallet
    : null;
}

function authorizeRecoveryRequest(
  request: FastifyRequest,
  reply: FastifyReply,
): string | null {
  const verification = verifyRecoveryAuthorization(
    request.headers as Record<string, unknown>,
  );
  if (!verification.ok) {
    reply.status(401).send({ success: false, error: verification.error });
    return null;
  }

  const requestedWallet = resolveRecoveryWalletAddress(request);
  if (requestedWallet && requestedWallet !== verification.walletAddress) {
    reply.status(403).send({
      success: false,
      error: "Recovery authorization wallet mismatch.",
    });
    return null;
  }

  return verification.walletAddress;
}

function authorizeRecoveryOwnership(
  recoveryId: string,
  walletAddress: string,
  reply: FastifyReply,
): Promise<Awaited<ReturnType<typeof loadRecoveryFile>> | null> {
  return (async () => {
    const file = await loadRecoveryFile(recoveryId);
  if (!file) {
    reply.status(404).send({ success: false, error: "Not found" });
    return null;
  }

  if (file.sender !== walletAddress && file.recipient !== walletAddress) {
    reply.status(403).send({
      success: false,
      error: "Recovery file does not belong to this wallet.",
    });
    return null;
  }

  return file;
  })();
}

function resolveSenderWalletInfo(): {
  senderWalletConfigured: boolean;
  senderWalletAddress: string | null;
  senderWalletSource: "env" | "default";
  senderWalletError?: string;
  keypair?: Keypair;
} {
  const configuredSender = resolveOptionalKeypairFromEnv("SENDER_WALLET");
  const senderWalletSource = configuredSender ? "env" : "default";

  try {
    const keypair = resolveKeypairFromEnv(
      "SENDER_WALLET",
      DEFAULT_WALLET_PATH,
    ).keypair;
    return {
      senderWalletConfigured: true,
      senderWalletAddress: keypair.publicKey.toBase58(),
      senderWalletSource,
      keypair,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      senderWalletConfigured: false,
      senderWalletAddress: null,
      senderWalletSource,
      senderWalletError: message,
    };
  }
}

function resolveRelayerWalletInfo(): {
  relayerWalletConfigured: boolean;
  relayerWalletAddress: string | null;
  relayerWalletError?: string;
} {
  const relayerResolution = resolveOptionalKeypairFromEnv(
    "RELAYER_KEYPAIR_PATH",
  );
  if (!relayerResolution) {
    return {
      relayerWalletConfigured: false,
      relayerWalletAddress: null,
      relayerWalletError: "RELAYER_KEYPAIR_PATH is not configured.",
    };
  }

  try {
    const keypair = relayerResolution.keypair;
    return {
      relayerWalletConfigured: true,
      relayerWalletAddress: keypair.publicKey.toBase58(),
    };
  } catch (error) {
    return {
      relayerWalletConfigured: false,
      relayerWalletAddress: null,
      relayerWalletError:
        error instanceof Error ? error.message : String(error),
    };
  }
}

function resolveConfiguredProgramStatus(): {
  programId: string;
  clusterOffset: number | string;
  programRuntimeError?: string;
} {
  try {
    const { programId, configuredClusterOffset } =
      loadLowkieProgramRuntimeConfig();
    return {
      programId: programId.toBase58(),
      clusterOffset: configuredClusterOffset ?? "unset",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      programId: process.env.LOWKIE_PROGRAM_ID ?? "unset",
      clusterOffset: process.env.ARCIUM_CLUSTER_OFFSET ?? "unset",
      programRuntimeError: message,
    };
  }
}

async function resolveHealthPayload(): Promise<Record<string, unknown>> {
  if (healthPayloadCache && Date.now() < healthPayloadCache.expiresAtMs) {
    return healthPayloadCache.payload;
  }

  const senderWalletInfo = resolveSenderWalletInfo();
  const relayerWalletInfo = resolveRelayerWalletInfo();
  const configuredProgram = resolveConfiguredProgramStatus();
  const basePayload = {
    ok: true,
    rpc: RPC,
    storageBackend: getStorageBackend(),
    programId: configuredProgram.programId,
    clusterOffset: configuredProgram.clusterOffset,
    network: NETWORK,
    senderWalletConfigured: senderWalletInfo.senderWalletConfigured,
    senderWalletAddress: senderWalletInfo.senderWalletAddress,
    senderWalletSource: senderWalletInfo.senderWalletSource,
    ...(senderWalletInfo.senderWalletError
      ? { senderWalletError: senderWalletInfo.senderWalletError }
      : {}),
    relayerMode: REMOTE_RELAYER ? "remote" : "local",
    relayerRemoteUrl: REMOTE_RELAYER?.url,
    relayerExecutionConfigured: REMOTE_RELAYER
      ? true
      : relayerWalletInfo.relayerWalletConfigured,
    relayerWalletConfigured: relayerWalletInfo.relayerWalletConfigured,
    relayerWalletAddress: relayerWalletInfo.relayerWalletAddress,
    ...(relayerWalletInfo.relayerWalletError
      ? { relayerWalletError: relayerWalletInfo.relayerWalletError }
      : {}),
    ...(configuredProgram.programRuntimeError
      ? { programRuntimeError: configuredProgram.programRuntimeError }
      : {}),
    authRequired: SECURITY.requireApiAuth,
    rateLimitWindowMs: SECURITY.rateLimitWindowMs,
    rateLimitMaxRequests: SECURITY.rateLimitMaxRequests,
    serializeSendRequests: SECURITY.serializeSendRequests,
    relayEndpointEnabled: true,
    unsafeDemoFeaturesEnabled:
      RUNTIME_SAFETY.autoCompactRegistry ||
      RUNTIME_SAFETY.operatorCompactRegistry ||
      RUNTIME_SAFETY.writePlaintextNoteFile ||
      RUNTIME_SAFETY.allowPlaintextNoteFile,
  };

  try {
    const { rpcUrl, programId, configuredClusterOffset } =
      loadLowkieProgramRuntimeConfig();
    const connection = createAnchorConnection(rpcUrl);
    const wallet = senderWalletInfo.keypair
      ? senderWalletInfo.keypair
      : (resolveOptionalKeypairFromEnv("ANCHOR_WALLET")?.keypair ??
        Keypair.generate());
    const provider = createAnchorProvider(connection, wallet);
    const program = loadLowkieProgram(provider, programId);
    const clusterOffset = configuredClusterOffset ?? -1;
    const readiness = await inspectLowkieReadiness(
      provider,
      program,
      clusterOffset,
    );

    const payload = {
      ...basePayload,
      programId: programId.toBase58(),
      clusterOffset,
      readiness,
    };

    healthPayloadCache = {
      expiresAtMs: Date.now() + HEALTH_CACHE_TTL_MS,
      payload,
    };

    return payload;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const payload = {
      ...basePayload,
      ok: false,
      readiness: {
        ready: false,
        issues: [message],
      },
    };

    healthPayloadCache = {
      expiresAtMs: Date.now() + HEALTH_CACHE_TTL_MS,
      payload,
    };

    return payload;
  }
}

// ── Initialize Fastify ────────────────────────────────────────────────────────

const fastify = Fastify({
  trustProxy: SECURITY.trustProxyHeaders,
  bodyLimit: SECURITY.maxRequestBodyBytes,
});

fastify.register(cors, {
  origin(origin, callback) {
    callback(null, isCorsOriginAllowed(origin, SECURITY));
  },
  methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "authorization",
    "content-type",
    "x-lowkie-actor-role",
    "x-lowkie-internal-executor-token",
    INSTITUTION_ACCESS_HEADERS.wallet,
    INSTITUTION_ACCESS_HEADERS.signedAt,
    INSTITUTION_ACCESS_HEADERS.signature,
    RECOVERY_AUTH_HEADERS.wallet,
    RECOVERY_AUTH_HEADERS.signedAt,
    RECOVERY_AUTH_HEADERS.signature,
  ],
});

// ── Public Routes ────────────────────────────────────────────────────────────

fastify.get("/api/health", async (request, reply) => {
  return await resolveHealthPayload();
});

fastify.get("/api/relayer/health", async (request, reply) => {
  const relayerWalletInfo = resolveRelayerWalletInfo();
  return {
    ok: REMOTE_RELAYER ? true : relayerWalletInfo.relayerWalletConfigured,
    network: NETWORK,
    rpc: RPC,
    relayerMode: REMOTE_RELAYER ? "remote" : "local",
    relayerRemoteUrl: REMOTE_RELAYER?.url,
    relayerWalletConfigured: relayerWalletInfo.relayerWalletConfigured,
    relayerWalletAddress: relayerWalletInfo.relayerWalletAddress,
    ...(relayerWalletInfo.relayerWalletError
      ? { relayerWalletError: relayerWalletInfo.relayerWalletError }
      : {}),
  };
});

fastify.get("/api/denominations", async (request, reply) => {
  const denominations = SUPPORTED_DENOMINATION_LAMPORTS.map((lamports) => {
    const sol = Number(lamports) / 1_000_000_000;
    return {
      lamports: lamports.toString(),
      display: `${lamports % 100_000_000n === 0n ? sol.toFixed(1) : sol.toFixed(2)} SOL`,
    };
  });
  return { denominations };
});

fastify.get("/api/pool/status", async (request, reply) => {
  try {
    const { rpcUrl, programId } = loadLowkieProgramRuntimeConfig();
    const connection = createAnchorConnection(rpcUrl);
    const wallet =
      resolveOptionalKeypairFromEnv("ANCHOR_WALLET")?.keypair ??
      Keypair.generate();
    const provider = createAnchorProvider(connection, wallet);
    const program = loadLowkieProgram(provider, programId);
    const issues: string[] = [];

    const pools = await Promise.all(
      SUPPORTED_DENOMINATION_LAMPORTS.map(async (denominationLamports) => {
        const sol = Number(denominationLamports) / 1_000_000_000;
        const display = `${denominationLamports % 100_000_000n === 0n ? sol.toFixed(1) : sol.toFixed(2)} SOL`;
        const address = derivePoolPda(programId, denominationLamports);
        let exists = false;
        let initialized = false;
        try {
          const pool = await (program.account as any).poolState.fetch(address);
          exists = true;
          initialized = Boolean(pool.isInitialized);
          if (!initialized) {
            issues.push(`${display} pool exists but is not initialized.`);
          }
        } catch {
          issues.push(`${display} pool PDA not found.`);
        }
        return {
          denominationLamports: denominationLamports.toString(),
          denominationDisplay: display,
          address: address.toBase58(),
          exists,
          initialized,
        };
      }),
    );

    return {
      programId: programId.toBase58(),
      network: NETWORK,
      pools,
      issues,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Pool status error:", redactErrorMessage(message));
    reply.status(500).send({ error: "Failed to fetch pool status" });
  }
});

// ── Protected Routes ─────────────────────────────────────────────────────────

fastify.register(async (instance) => {
  // Authorization & Rate Limit Hook
  instance.addHook("preHandler", async (request, reply) => {
    if (request.method === "OPTIONS") {
      return;
    }

    // 1. Auth Check
    const authHeader = request.headers.authorization;
    if (!isAuthorized(authHeader, SECURITY)) {
      reply.status(401).send({
        success: false,
        error: "Missing or invalid Authorization bearer token",
      });
      return reply;
    }

    // 2. Rate Limit
    const rateLimitResult = rateLimit(request.ip);
    if (!rateLimitResult.allowed) {
      reply.header("Retry-After", String(rateLimitResult.retryAfterSec));
      reply.status(429).send({
        success: false,
        error: "Rate limit exceeded",
        retryAfterSec: rateLimitResult.retryAfterSec,
      });
      return reply;
    }
  });

  instance.post("/v1/instructions", async (request, reply) => {
    try {
      const body = request.body as {
        tenantId?: string;
        metadata?: { destinationAddress?: string };
        counterparties?: Array<{ id?: string; amount?: string }>;
      };
      const validationError = validateSettlementInstructionRequest(request.body);
      if (validationError) {
        reply.status(400).send({ success: false, error: validationError });
        return;
      }

      const institutionAccess = await authorizeInstitutionAccess(
        request,
        reply,
        body.tenantId!.trim(),
        INSTITUTION_CREATE_ROLES,
      );
      if (!institutionAccess) {
        return;
      }

      const institutionId = body.tenantId?.trim() || "";
      const institution = await getInstitution(institutionId);
      if (!institution) {
        reply.status(404).send({
          success: false,
          error: `Institution ${institutionId} is not registered.`,
        });
        return;
      }

      if (institution.status !== "ACTIVE") {
        reply.status(409).send({
          success: false,
          error: `Institution ${institutionId} is not active.`,
        });
        return;
      }

      const createPolicyError = checkTenantExecutionPolicy({
        tenantId: institutionId,
        amountSol: parseCreateRequestTotalAmountSol(body.counterparties),
        recipientAddress: body.metadata?.destinationAddress?.trim() || null,
        counterpartyIds:
          body.counterparties
            ?.map((counterparty) => counterparty.id?.trim() || "")
            .filter((counterpartyId) => counterpartyId.length > 0) ?? [],
        institution,
      });
      if (createPolicyError) {
        reply.status(403).send({ success: false, error: createPolicyError });
        return;
      }

      const result = await createSettlementInstruction(request.body as never);
      reply.status(result.created ? 201 : 200).send({
        success: true,
        created: result.created,
        instruction: result.instruction,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        "Create instruction error:",
        redactErrorMessage(message),
      );
      reply
        .status(500)
        .send({ success: false, error: "Failed to create instruction" });
    }
  });

  instance.get("/v1/institutions", async (request, reply) => {
    try {
      const walletAddress = authorizeInstitutionPrincipal(request, reply);
      if (!walletAddress) {
        return;
      }

      const institutions = PLATFORM_ADMIN_WALLETS.has(walletAddress)
        ? await listInstitutions()
        : await listInstitutionsForWallet(walletAddress);
      reply.send({ success: true, institutions });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("List institutions error:", redactErrorMessage(message));
      reply.status(500).send({
        success: false,
        error: "Failed to list institutions",
      });
    }
  });

  instance.get(
    "/v1/institutions/:id",
    async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const institutionAccess = await authorizeInstitutionAccess(
        request,
        reply,
        request.params.id,
        INSTITUTION_READ_ROLES,
      );
      if (!institutionAccess) {
        return;
      }

      try {
        reply.send({ success: true, institution: institutionAccess.institution });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("Read institution error:", redactErrorMessage(message));
        reply.status(500).send({
          success: false,
          error: "Failed to read institution",
        });
      }
    },
  );

  instance.get(
    "/v1/institutions/:id/compliance-audit",
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Querystring: { instructionId?: string; keyId?: string; limit?: string };
      }>,
      reply,
    ) => {
      const institutionAccess = await authorizeInstitutionAccess(
        request,
        reply,
        request.params.id,
        INSTITUTION_COMPLIANCE_ROLES,
      );
      if (!institutionAccess) {
        return;
      }

      try {
        const parsedLimit = request.query.limit
          ? Number.parseInt(request.query.limit, 10)
          : 50;
        const records = await listComplianceAuditRecords({
          institutionId: institutionAccess.institution.institutionId,
          instructionId: request.query.instructionId?.trim() || undefined,
          keyId: request.query.keyId?.trim() || undefined,
          limit: Number.isFinite(parsedLimit)
            ? Math.min(Math.max(parsedLimit, 1), 200)
            : 50,
        });

        reply.send({
          success: true,
          institutionId: institutionAccess.institution.institutionId,
          encrypted: true,
          records,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          "List compliance audit error:",
          redactErrorMessage(message),
        );
        reply.status(500).send({
          success: false,
          error: "Failed to list compliance audit records",
        });
      }
    },
  );

  instance.post("/v1/institutions", async (request, reply) => {
    const walletAddress = authorizeInstitutionPrincipal(request, reply);
    if (!walletAddress) {
      return;
    }

    const isPlatformAdmin = PLATFORM_ADMIN_WALLETS.has(walletAddress);
    if (!isPlatformAdmin && !ALLOW_DEMO_SELF_SERVICE_INSTITUTION_CREATION) {
      reply.status(403).send({
        success: false,
        error: "Only platform administrators can create institutions.",
      });
      return;
    }

    try {
      const validationError = validateInstitutionCreateRequest(request.body);
      if (validationError) {
        reply.status(400).send({ success: false, error: validationError });
        return;
      }

      const createRequest = isPlatformAdmin
        ? (request.body as InstitutionCreateRequest)
        : withCreatorMembership(
            request.body as InstitutionCreateRequest,
            walletAddress,
          );
      const result = await createInstitution(createRequest as never);
      reply.status(result.created ? 201 : 200).send({
        success: true,
        created: result.created,
        institution: result.institution,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Create institution error:", redactErrorMessage(message));
      reply.status(500).send({
        success: false,
        error: "Failed to create institution",
      });
    }
  });

  instance.patch(
    "/v1/institutions/:id",
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: Record<string, unknown>;
      }>,
      reply,
    ) => {
      const institutionAccess = await authorizeInstitutionAccess(
        request,
        reply,
        request.params.id,
        INSTITUTION_ADMIN_ROLES,
      );
      if (!institutionAccess) {
        return;
      }

      try {
        const validationError = validateInstitutionUpdateRequest(request.body);
        if (validationError) {
          reply.status(400).send({ success: false, error: validationError });
          return;
        }

        const institution = await updateInstitution(request.params.id, request.body as never);
        if (!institution) {
          reply.status(404).send({ success: false, error: "Institution not found" });
          return;
        }

        reply.send({ success: true, institution });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("Update institution error:", redactErrorMessage(message));
        reply.status(500).send({
          success: false,
          error: "Failed to update institution",
        });
      }
    },
  );

  instance.get(
    "/v1/instructions",
    async (
      request: FastifyRequest<{
        Querystring: { tenantId?: string; limit?: string };
      }>,
      reply,
    ) => {
      const walletAddress = authorizeInstitutionPrincipal(request, reply);
      if (!walletAddress) {
        return;
      }

      try {
        const parsedLimit = request.query.limit
          ? Number.parseInt(request.query.limit, 10)
          : 25;
        const limit = Number.isFinite(parsedLimit)
          ? Math.min(Math.max(parsedLimit, 1), 100)
          : 25;

        const accessibleInstitutions = PLATFORM_ADMIN_WALLETS.has(walletAddress)
          ? await listInstitutions()
          : await listInstitutionsForWallet(walletAddress);
        const accessibleInstitutionIds = new Set(
          accessibleInstitutions.map((institution) => institution.institutionId),
        );

        if (
          request.query.tenantId?.trim() &&
          !accessibleInstitutionIds.has(request.query.tenantId.trim())
        ) {
          reply.status(403).send({
            success: false,
            error: "You do not have access to that institution.",
          });
          return;
        }

        const instructions = request.query.tenantId?.trim()
          ? await listSettlementInstructions({
              tenantId: request.query.tenantId.trim(),
              limit,
            })
          : (await listSettlementInstructions({ limit: Math.min(limit * 10, 500) }))
              .filter((instruction) => accessibleInstitutionIds.has(instruction.tenantId))
              .slice(0, limit);

        reply.send({ success: true, instructions });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          "List instructions error:",
          redactErrorMessage(message),
        );
        reply
          .status(500)
          .send({ success: false, error: "Failed to list instructions" });
      }
    },
  );

  instance.get(
    "/v1/instructions/:id",
    async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      try {
        const instruction = await getSettlementInstruction(request.params.id);
        if (!instruction) {
          reply
            .status(404)
            .send({ success: false, error: "Instruction not found" });
          return;
        }

        const institutionAccess = await authorizeInstitutionAccess(
          request,
          reply,
          instruction.tenantId,
          INSTITUTION_READ_ROLES,
        );
        if (!institutionAccess) {
          return;
        }

        reply.send({ success: true, instruction });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          "Read instruction error:",
          redactErrorMessage(message),
        );
        reply
          .status(500)
          .send({ success: false, error: "Failed to read instruction" });
      }
    },
  );

  instance.post(
    "/v1/instructions/:id/approve",
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: { reviewedBy?: string; note?: string };
      }>,
      reply,
    ) => {
      const reviewedBy = request.body?.reviewedBy?.trim() || "reviewer";
      try {
        const existingInstruction = await getSettlementInstruction(request.params.id);
        if (!existingInstruction) {
          reply.status(404).send({ success: false, error: "Instruction not found" });
          return;
        }

        const institutionAccess = await authorizeInstitutionAccess(
          request,
          reply,
          existingInstruction.tenantId,
          INSTITUTION_REVIEW_ROLES,
        );
        if (!institutionAccess) {
          return;
        }

        const instruction = await reviewSettlementInstruction(
          request.params.id,
          "APPROVED",
          { reviewedBy, note: request.body?.note },
        );
        if (!instruction) {
          reply
            .status(404)
            .send({ success: false, error: "Instruction not found" });
          return;
        }
        reply.send({ success: true, instruction });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        reply.status(409).send({
          success: false,
          error: redactErrorMessage(message),
        });
      }
    },
  );

  instance.post(
    "/v1/instructions/:id/reject",
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: { reviewedBy?: string; note?: string };
      }>,
      reply,
    ) => {
      const reviewedBy = request.body?.reviewedBy?.trim() || "reviewer";
      try {
        const existingInstruction = await getSettlementInstruction(request.params.id);
        if (!existingInstruction) {
          reply.status(404).send({ success: false, error: "Instruction not found" });
          return;
        }

        const institutionAccess = await authorizeInstitutionAccess(
          request,
          reply,
          existingInstruction.tenantId,
          INSTITUTION_REVIEW_ROLES,
        );
        if (!institutionAccess) {
          return;
        }

        const instruction = await reviewSettlementInstruction(
          request.params.id,
          "REJECTED",
          { reviewedBy, note: request.body?.note },
        );
        if (!instruction) {
          reply
            .status(404)
            .send({ success: false, error: "Instruction not found" });
          return;
        }
        reply.send({ success: true, instruction });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        reply.status(409).send({
          success: false,
          error: redactErrorMessage(message),
        });
      }
    },
  );

  instance.post(
    "/v1/instructions/:id/cancel",
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: { cancelledBy?: string; note?: string };
      }>,
      reply,
    ) => {
      const CANCELLABLE_STATES = new Set([
        "RECEIVED", "VALIDATING", "APPROVED", "HELD", "ESCALATED", "PLANNED",
      ]);

      try {
        const instruction = await getSettlementInstruction(request.params.id);
        if (!instruction) {
          reply.status(404).send({ success: false, error: "Instruction not found" });
          return;
        }

        const institutionAccess = await authorizeInstitutionAccess(
          request,
          reply,
          instruction.tenantId,
          INSTITUTION_CREATE_ROLES,
        );
        if (!institutionAccess) {
          return;
        }

        if (!CANCELLABLE_STATES.has(instruction.currentState)) {
          reply.status(409).send({
            success: false,
            error: `Cannot cancel an instruction in state ${instruction.currentState}`,
          });
          return;
        }

        const cancelled = await transitionSettlementInstruction(
          request.params.id,
          "CANCELLED",
          request.body?.cancelledBy?.trim() || "operator",
          request.body?.note?.trim() || "Cancelled by operator",
        );

        reply.send({ success: true, instruction: cancelled });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        reply.status(500).send({ success: false, error: redactErrorMessage(message) });
      }
    },
  );

  instance.post(
    "/v1/instructions/:id/build-execution",
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: { sender?: string; delayMs?: number };
      }>,
      reply,
    ) => {
      const instruction = await getSettlementInstruction(request.params.id);
      if (!instruction) {
        reply.status(404).send({ success: false, error: "Instruction not found" });
        return;
      }

      const institutionAccess = await authorizeInstitutionAccess(
        request,
        reply,
        instruction.tenantId,
        INSTITUTION_EXECUTION_ROLES,
      );
      if (!institutionAccess) {
        return;
      }

      const executionError = canExecuteInstruction(instruction);
      if (executionError) {
        reply.status(409).send({ success: false, error: executionError, instruction });
        return;
      }

      const tenantPolicyError = checkTenantExecutionPolicy({
        tenantId: instruction.tenantId,
        amountSol: getInstructionAmountSol(instruction),
        recipientAddress: instruction.executionSummary.recipientAddress,
        counterpartyIds: instruction.counterparties.map((counterparty) => counterparty.id),
        institution: await getInstitution(instruction.tenantId),
      });
      if (tenantPolicyError) {
        reply.status(409).send({ success: false, error: tenantPolicyError, instruction });
        return;
      }

      const sender = request.body?.sender?.trim();
      if (!sender) {
        reply.status(400).send({ success: false, error: "sender is required" });
        return;
      }

      try {
        new PublicKey(sender);
      } catch {
        reply.status(400).send({ success: false, error: "sender must be a valid Solana address" });
        return;
      }

      const requestedDelayMs = request.body?.delayMs ?? 15_000;
      if (!Number.isFinite(requestedDelayMs)) {
        reply.status(400).send({ success: false, error: "delayMs must be a finite number" });
        return;
      }

      if (
        requestedDelayMs < SECURITY.minDelayMs ||
        requestedDelayMs > SECURITY.maxDelayMs
      ) {
        reply.status(400).send({
          success: false,
          error: `delayMs must be between ${SECURITY.minDelayMs} and ${SECURITY.maxDelayMs}`,
        });
        return;
      }

      if (instruction.sourceAccount && instruction.sourceAccount !== sender) {
        reply.status(409).send({
          success: false,
          error:
            "Instruction sourceAccount does not match the connected wallet signer for this execution.",
          instruction,
        });
        return;
      }

      try {
        const result = await lowkieBuildDeposits(
          sender,
          instruction.executionSummary.recipientAddress!,
          getInstructionAmountSol(instruction),
          requestedDelayMs,
        );

        const executionToken = issueExecutionBindingToken({
          instructionId: instruction.instructionId,
          tenantId: instruction.tenantId,
          sender,
          recipient: instruction.executionSummary.recipientAddress!,
          totalLamports: instruction.executionSummary.totalLamports,
          delayMs: requestedDelayMs,
        });

        reply.send({ success: true, instruction, executionToken, ...result });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof LowkieReadinessError) {
          reply.status(503).send({
            success: false,
            error: "Protocol is not ready. Check /api/health for details.",
            readiness: error.report,
            instruction,
          });
          return;
        }

        if (isTransientBuildRpcError(error)) {
          reply.status(503).send({
            success: false,
            error:
              "Upstream Solana RPC is rate-limiting the backend. Retry shortly or switch ANCHOR_PROVIDER_URL to a dedicated devnet RPC endpoint.",
            instruction,
          });
          return;
        }

        console.error(
          "Build instruction execution error:",
          redactErrorMessage(message),
        );
        reply.status(500).send({
          success: false,
          error: "Failed to build wallet execution transactions",
          detailedError: redactErrorMessage(message),
          instruction,
        });
      }
    },
  );

  instance.post(
    "/v1/instructions/:id/submit-execution",
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: {
          recoveryId?: string;
          signedTransactionsBase64?: string[];
          executionToken?: string;
        };
      }>,
      reply,
    ) => {
      const instruction = await getSettlementInstruction(request.params.id);
      if (!instruction) {
        reply.status(404).send({ success: false, error: "Instruction not found" });
        return;
      }

      const institutionAccess = await authorizeInstitutionAccess(
        request,
        reply,
        instruction.tenantId,
        INSTITUTION_EXECUTION_ROLES,
      );
      if (!institutionAccess) {
        return;
      }

      const executionError = canExecuteInstruction(instruction);
      if (executionError) {
        reply.status(409).send({ success: false, error: executionError, instruction });
        return;
      }

      const tenantPolicyError = checkTenantExecutionPolicy({
        tenantId: instruction.tenantId,
        amountSol: getInstructionAmountSol(instruction),
        recipientAddress: instruction.executionSummary.recipientAddress,
        counterpartyIds: instruction.counterparties.map((counterparty) => counterparty.id),
        institution: await getInstitution(instruction.tenantId),
      });
      if (tenantPolicyError) {
        reply.status(409).send({ success: false, error: tenantPolicyError, instruction });
        return;
      }

      const recoveryId = request.body?.recoveryId?.trim();
      const signedTransactionsBase64 = request.body?.signedTransactionsBase64;
      const executionToken =
        (request.body as { executionToken?: string } | undefined)?.executionToken?.trim();
      if (!recoveryId || !Array.isArray(signedTransactionsBase64) || !executionToken) {
        reply.status(400).send({
          success: false,
          error:
            "recoveryId, signedTransactionsBase64, and executionToken are required",
        });
        return;
      }

      const verifiedToken = verifyExecutionBindingToken(executionToken);
      if (!verifiedToken.ok || !verifiedToken.payload) {
        reply.status(403).send({
          success: false,
          error: verifiedToken.error || "Invalid executionToken",
        });
        return;
      }

      if (
        verifiedToken.payload.instructionId !== instruction.instructionId ||
        verifiedToken.payload.tenantId !== instruction.tenantId
      ) {
        reply.status(403).send({
          success: false,
          error: "executionToken does not match this instruction context.",
        });
        return;
      }

      const recoveryFile = await loadRecoveryFile(recoveryId);
      if (!recoveryFile) {
        reply.status(404).send({
          success: false,
          error: "Recovery file not found for this execution.",
          instruction,
        });
        return;
      }

      if (recoveryFile.recipient !== instruction.executionSummary.recipientAddress) {
        reply.status(409).send({
          success: false,
          error: "Recovery file recipient does not match the instruction recipient.",
          instruction,
        });
        return;
      }

      if (recoveryFile.totalLamports !== instruction.executionSummary.totalLamports) {
        reply.status(409).send({
          success: false,
          error: "Recovery file amount does not match the instruction amount.",
          instruction,
        });
        return;
      }

      if (instruction.sourceAccount && recoveryFile.sender !== instruction.sourceAccount) {
        reply.status(409).send({
          success: false,
          error: "Connected wallet signer does not match instruction sourceAccount.",
          instruction,
        });
        return;
      }

      const expectedIntentHash = computeExecutionIntentHash({
        instructionId: instruction.instructionId,
        tenantId: instruction.tenantId,
        sender: recoveryFile.sender,
        recipient: recoveryFile.recipient,
        totalLamports: instruction.executionSummary.totalLamports,
        delayMs: recoveryFile.delayMs,
      });
      if (
        verifiedToken.payload.intentHash !== expectedIntentHash ||
        verifiedToken.payload.sender !== recoveryFile.sender ||
        verifiedToken.payload.recipient !== recoveryFile.recipient ||
        verifiedToken.payload.totalLamports !== instruction.executionSummary.totalLamports
      ) {
        reply.status(409).send({
          success: false,
          error:
            "executionToken does not match the submitted recovery payload. Rebuild execution before submit.",
          instruction,
        });
        return;
      }

      await recordInstructionExecutionStart(
        instruction.instructionId,
        "wallet-execution-service",
        recoveryFile.delayMs,
        "wallet",
      );

      try {
        const result = await lowkieSubmitDeposits(
          recoveryId,
          signedTransactionsBase64,
        );

        const updatedInstruction = await recordInstructionExecutionOutcome(
          instruction.instructionId,
          "wallet-execution-service",
          "COMPLETE",
          {
            delayMs: recoveryFile.delayMs,
            depositCount: result.depositReceipts.length,
            withdrawalCount: result.withdrawals.length,
            errorMessage: null,
          },
        );

        reply.status(200).send({
          success: true,
          instruction: updatedInstruction,
          execution: result,
        });
      } catch (error) {
        if (error instanceof WithdrawalFailedError) {
          const updatedInstruction = await recordInstructionExecutionOutcome(
            instruction.instructionId,
            "wallet-execution-service",
            "EXCEPTION",
            {
              delayMs: recoveryFile.delayMs,
              recoveryId: error.recoveryId,
              depositCount: error.depositReceipts.length,
              withdrawalCount: 0,
              errorMessage: error.message,
            },
          );
          reply.status(502).send({
            success: false,
            error: "Execution failed after deposits completed. Recovery is required.",
            detailedError: redactErrorMessage(error.message),
            recoveryId: error.recoveryId,
            depositReceipts: error.depositReceipts,
            instruction: updatedInstruction,
          });
          return;
        }

        const message = error instanceof Error ? error.message : String(error);
        const isExecutionTimeout =
          message.includes("did not finalize within") ||
          message.includes("status: queued");
        const updatedInstruction = await recordInstructionExecutionOutcome(
          instruction.instructionId,
          "wallet-execution-service",
          "EXCEPTION",
          {
            delayMs: recoveryFile.delayMs,
            depositCount: 0,
            withdrawalCount: 0,
            errorMessage: message,
          },
        );
        reply.status(isExecutionTimeout ? 504 : 500).send({
          success: false,
          error: isExecutionTimeout
            ? "Instruction execution timed out while waiting for the computation backend."
            : "Instruction execution failed",
          detailedError: redactErrorMessage(message),
          instruction: updatedInstruction,
        });
      }
    },
  );

  instance.post(
    "/v1/instructions/:id/execute",
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: { delayMs?: number };
      }>,
      reply,
    ) => {
      if (!requireActorRole(request, reply, ["executor"])) {
        return;
      }

      if (!requireInternalExecutorToken(request, reply)) {
        return;
      }

      const instruction = await getSettlementInstruction(request.params.id);
      if (!instruction) {
        reply.status(404).send({ success: false, error: "Instruction not found" });
        return;
      }

      const executionError = canExecuteInstruction(instruction);
      if (executionError) {
        reply.status(409).send({ success: false, error: executionError, instruction });
        return;
      }

      const tenantPolicyError = checkTenantExecutionPolicy({
        tenantId: instruction.tenantId,
        amountSol: getInstructionAmountSol(instruction),
        recipientAddress: instruction.executionSummary.recipientAddress,
        counterpartyIds: instruction.counterparties.map((counterparty) => counterparty.id),
        institution: await getInstitution(instruction.tenantId),
      });
      if (tenantPolicyError) {
        reply.status(409).send({ success: false, error: tenantPolicyError, instruction });
        return;
      }

      const requestedDelayMs = request.body?.delayMs ?? 15_000;
      if (!Number.isFinite(requestedDelayMs)) {
        reply.status(400).send({ success: false, error: "delayMs must be a finite number" });
        return;
      }

      if (
        requestedDelayMs < SECURITY.minDelayMs ||
        requestedDelayMs > SECURITY.maxDelayMs
      ) {
        reply.status(400).send({
          success: false,
          error: `delayMs must be between ${SECURITY.minDelayMs} and ${SECURITY.maxDelayMs}`,
        });
        return;
      }

      try {
        const configuredSender = resolveKeypairFromEnv("SENDER_WALLET").keypair.publicKey.toBase58();
        if (
          instruction.sourceAccount &&
          configuredSender !== instruction.sourceAccount
        ) {
          reply.status(409).send({
            success: false,
            error:
              "The local demo executor can only send from the backend-configured test sender wallet. This instruction targets a different sourceAccount, so it must be executed by a matching external signer or orchestration layer.",
            instruction,
            configuredSender,
          });
          return;
        }
      } catch {
        // Allow lowkieSend to surface the missing sender-wallet runtime error.
      }

      await recordInstructionExecutionStart(
        instruction.instructionId,
        "execution-service",
        requestedDelayMs,
      );

      try {
        const result: SendResult = await lowkieSend(
          instruction.executionSummary.recipientAddress!,
          getInstructionAmountSol(instruction),
          requestedDelayMs,
        );

        const outcomeState = result.partialFailure ? "PARTIAL" : "COMPLETE";
        const updatedInstruction = await recordInstructionExecutionOutcome(
          instruction.instructionId,
          "execution-service",
          outcomeState,
          {
            delayMs: requestedDelayMs,
            depositCount: result.depositReceipts.length,
            withdrawalCount: result.withdrawals.length,
            errorMessage: result.partialFailure ?? null,
          },
        );

        reply.status(outcomeState === "COMPLETE" ? 200 : 207).send({
          success: outcomeState === "COMPLETE",
          instruction: updatedInstruction,
          execution: result,
        });
      } catch (error) {
        if (error instanceof WithdrawalFailedError) {
          const updatedInstruction = await recordInstructionExecutionOutcome(
            instruction.instructionId,
            "execution-service",
            "EXCEPTION",
            {
              delayMs: requestedDelayMs,
              recoveryId: error.recoveryId,
              depositCount: error.depositReceipts.length,
              withdrawalCount: 0,
              errorMessage: error.message,
            },
          );
          reply.status(502).send({
            success: false,
            error: "Execution failed after deposits completed. Recovery is required.",
            detailedError: redactErrorMessage(error.message),
            recoveryId: error.recoveryId,
            depositReceipts: error.depositReceipts,
            instruction: updatedInstruction,
          });
          return;
        }

        const message = error instanceof Error ? error.message : String(error);
        const isExecutionTimeout =
          message.includes("did not finalize within") ||
          message.includes("status: queued");
        const updatedInstruction = await recordInstructionExecutionOutcome(
          instruction.instructionId,
          "execution-service",
          "EXCEPTION",
          {
            delayMs: requestedDelayMs,
            depositCount: 0,
            withdrawalCount: 0,
            errorMessage: message,
          },
        );
        reply.status(isExecutionTimeout ? 504 : 500).send({
          success: false,
          error: isExecutionTimeout
            ? "Instruction execution timed out while waiting for the computation backend."
            : "Instruction execution failed",
          detailedError: redactErrorMessage(message),
          instruction: updatedInstruction,
        });
      }
    },
  );

  instance.post(
    "/v1/instructions/:id/reconcile",
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: { resolvedBy?: string; note?: string; caseId?: string };
      }>,
      reply,
    ) => {
      const resolvedBy = request.body?.resolvedBy?.trim() || "operator";
      try {
        const existingInstruction = await getSettlementInstruction(request.params.id);
        if (!existingInstruction) {
          reply.status(404).send({ success: false, error: "Instruction not found" });
          return;
        }

        const institutionAccess = await authorizeInstitutionAccess(
          request,
          reply,
          existingInstruction.tenantId,
          INSTITUTION_REVIEW_ROLES,
        );
        if (!institutionAccess) {
          return;
        }

        const instruction = await resolveInstructionReconciliation(
          request.params.id,
          {
            resolvedBy,
            note: request.body?.note,
            caseId: request.body?.caseId,
          },
        );
        if (!instruction) {
          reply
            .status(404)
            .send({ success: false, error: "Instruction not found" });
          return;
        }
        reply.send({ success: true, instruction });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        reply.status(409).send({
          success: false,
          error: redactErrorMessage(message),
        });
      }
    },
  );

  instance.get("/api/recoverable", async (request, reply) => {
    try {
      const walletAddress = authorizeRecoveryRequest(request, reply);
      if (!walletAddress) {
        return;
      }

      const transfers = await listRecoverableTransfers(walletAddress);
      return { success: true, transfers };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("List recoverable error:", redactErrorMessage(message));
      reply
        .status(500)
        .send({ success: false, error: "Internal server error" });
    }
  });

  instance.post("/api/send", async (request, reply) => {
    if (SECURITY.serializeSendRequests && sendInFlight) {
      reply.status(409).send({
        success: false,
        error:
          "Another transfer is already in progress. This backend serializes send requests to protect shared pool state.",
      });
      return;
    }

    try {
      sendInFlight = true;
      const parsed = request.body as {
        recipient?: string;
        amountSol?: number;
        delayMs?: number;
      };

      if (
        !parsed ||
        !parsed.recipient ||
        typeof parsed.amountSol !== "number"
      ) {
        reply
          .status(400)
          .send({ error: "recipient and amountSol are required" });
        return;
      }

      if (!Number.isFinite(parsed.amountSol) || parsed.amountSol <= 0) {
        reply
          .status(400)
          .send({ error: "amountSol must be a positive number" });
        return;
      }

      if (parsed.amountSol > SECURITY.maxAmountSol) {
        reply.status(400).send({
          error: `amountSol exceeds LOWKIE_MAX_AMOUNT_SOL (${SECURITY.maxAmountSol})`,
        });
        return;
      }

      const requestedDelayMs = parsed.delayMs ?? 15_000;
      if (!Number.isFinite(requestedDelayMs)) {
        reply.status(400).send({ error: "delayMs must be a finite number" });
        return;
      }

      if (
        requestedDelayMs < SECURITY.minDelayMs ||
        requestedDelayMs > SECURITY.maxDelayMs
      ) {
        reply.status(400).send({
          error: `delayMs must be between ${SECURITY.minDelayMs} and ${SECURITY.maxDelayMs}`,
        });
        return;
      }

      console.log(`\n━━━ API /api/send ━━━`);
      console.log(`  Recipient: ${redactValue(parsed.recipient)}`);
      console.log(`  Amount:    ${redactAmountSol(parsed.amountSol)}`);
      console.log(
        `  Notes:     Fixed denominations (${SUPPORTED_DENOMINATION_DISPLAY})`,
      );
      console.log(`  Delay:     ${requestedDelayMs}ms`);

      const result = await lowkieSend(
        parsed.recipient,
        parsed.amountSol,
        requestedDelayMs,
      );
      if (result.partialFailure) {
        reply.status(409).send({
          success: false,
          message: "Transfer partially completed",
          ...result,
        });
        return;
      }

      return { success: true, message: "Transfer complete", ...result };
    } catch (error) {
      if (error instanceof WithdrawalFailedError) {
        console.error(
          "Withdrawal failed (deposits succeeded):",
          redactErrorMessage(error.message),
        );
        reply.status(502).send({
          success: false,
          error:
            "Withdrawal failed after successful deposit(s). Funds can be recovered.",
          recoveryId: error.recoveryId,
          depositReceipts: error.depositReceipts,
        });
      } else if (error instanceof LowkieReadinessError) {
        console.error("Readiness error:", redactErrorMessage(error.message));
        reply.status(503).send({
          success: false,
          error: "Protocol is not ready. Check /api/health for details.",
          readiness: error.report,
        });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        console.error("Send error:", redactErrorMessage(message));
        reply
          .status(500)
          .send({ success: false, error: "Internal server error" });
      }
    } finally {
      sendInFlight = false;
    }
  });

  instance.post("/api/build-deposits", async (request, reply) => {
    try {
      const parsed = request.body as {
        sender?: string;
        recipient?: string;
        amountSol?: number;
        delayMs?: number;
      };

      if (
        !parsed ||
        !parsed.sender ||
        !parsed.recipient ||
        typeof parsed.amountSol !== "number"
      ) {
        reply
          .status(400)
          .send({ error: "sender, recipient and amountSol are required" });
        return;
      }

      if (!Number.isFinite(parsed.amountSol) || parsed.amountSol <= 0) {
        reply
          .status(400)
          .send({ error: "amountSol must be a positive number" });
        return;
      }

      const requestedDelayMs = parsed.delayMs ?? 15_000;

      console.log(`\n━━━ API /api/build-deposits ━━━`);
      const result = await lowkieBuildDeposits(
        parsed.sender,
        parsed.recipient,
        parsed.amountSol,
        requestedDelayMs,
      );

      return { success: true, ...result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof LowkieReadinessError) {
        console.error("Build deposits readiness error:", message);
        reply.status(503).send({
          success: false,
          error: "Protocol is not ready. Check /api/health for details.",
          readiness: error.report,
        });
        return;
      }

      if (isTransientBuildRpcError(error)) {
        console.error("Build deposits RPC error:", message);
        reply.status(503).send({
          success: false,
          error:
            "Upstream Solana RPC is rate-limiting the backend. Retry shortly or switch ANCHOR_PROVIDER_URL to a dedicated devnet RPC endpoint.",
        });
        return;
      }

      console.error("Build deposits error:", redactErrorMessage(message));
      reply
        .status(500)
        .send({ success: false, error: "Failed to build deposits" });
    }
  });

  instance.post("/api/submit-deposits", async (request, reply) => {
    let submitRecoveryId: string | undefined;

    if (SECURITY.serializeSendRequests && sendInFlight) {
      reply.status(409).send({
        success: false,
        error: "Another transfer is already in progress.",
      });
      return;
    }

    try {
      sendInFlight = true;
      const parsed = request.body as {
        recoveryId?: string;
        signedTransactionsBase64?: string[];
      };

      if (
        !parsed ||
        !parsed.recoveryId ||
        !Array.isArray(parsed.signedTransactionsBase64)
      ) {
        reply.status(400).send({
          error: "recoveryId and signedTransactionsBase64 array are required",
        });
        return;
      }

      submitRecoveryId = parsed.recoveryId;

      console.log(`\n━━━ API /api/submit-deposits ━━━`);
      const result = await lowkieSubmitDeposits(
        parsed.recoveryId,
        parsed.signedTransactionsBase64,
      );

      return { success: true, message: "Transfer complete", ...result };
    } catch (error) {
      if (error instanceof WithdrawalFailedError) {
        console.error(
          "Withdrawal failed (deposits succeeded):",
          redactErrorMessage(error.message),
        );
        reply.status(502).send({
          success: false,
          error: "Withdrawal failed after successful deposit(s).",
          detailedError: redactErrorMessage(error.message),
          recoveryId: error.recoveryId,
          depositReceipts: error.depositReceipts,
        });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        console.error("Submit deposits error:", redactErrorMessage(message));
        reply.status(500).send({
          success: false,
          error: "Failed to submit deposits",
          detailedError: redactErrorMessage(message),
          recoveryId: submitRecoveryId,
        });
      }
    } finally {
      sendInFlight = false;
    }
  });

  instance.post("/api/recover", async (request, reply) => {
    try {
      const walletAddress = authorizeRecoveryRequest(request, reply);
      if (!walletAddress) {
        return;
      }

      const parsed = request.body as {
        recoveryId?: string;
        mode?: "withdraw" | "refund";
      };

      if (
        !parsed ||
        !parsed.recoveryId ||
        typeof parsed.recoveryId !== "string"
      ) {
        reply
          .status(400)
          .send({ success: false, error: "recoveryId is required" });
        return;
      }

      if (!/^lowkie-[\w-]+$/.test(parsed.recoveryId)) {
        reply.status(400).send({ success: false, error: "Invalid recoveryId" });
        return;
      }

      if (
        !(await authorizeRecoveryOwnership(parsed.recoveryId, walletAddress, reply))
      ) {
        return;
      }

      const result =
        parsed.mode === "refund"
          ? await recoverRefund(parsed.recoveryId)
          : await recoverWithdrawal(parsed.recoveryId);

      reply
        .status(result.failed.length > 0 ? 207 : 200)
        .send({ success: result.failed.length === 0, ...result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Recovery error:", redactErrorMessage(message));
      reply.status(500).send({ success: false, error: "Recovery failed" });
    }
  });

  instance.delete(
    "/api/recovery/:id",
    async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      try {
        const walletAddress = authorizeRecoveryRequest(request, reply);
        if (!walletAddress) {
          return;
        }

        const { id } = request.params;
        if (!/^lowkie-[\w-]+$/.test(id)) {
          reply
            .status(400)
            .send({ success: false, error: "Invalid recovery id" });
          return;
        }

        if (!(await authorizeRecoveryOwnership(id, walletAddress, reply))) {
          return;
        }

        await deleteRecoveryFile(id);
        reply.send({ success: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("Dismiss recovery error:", redactErrorMessage(message));
        reply
          .status(500)
          .send({ success: false, error: "Internal server error" });
      }
    },
  );

  instance.post("/api/relay", async (request, reply) => {
    if (SECURITY.serializeSendRequests && relayInFlight) {
      reply.status(409).send({
        success: false,
        error: "Another relay request is already in progress.",
      });
      return;
    }

    try {
      relayInFlight = true;
      const parsed = request.body as RelayRequest;
      const result = await executeRelayRequest(parsed);
      return { success: true, ...result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Relay error:", redactErrorMessage(message));
      reply
        .status(500)
        .send({ success: false, error: "Relay execution failed" });
    } finally {
      relayInFlight = false;
    }
  });
});

// ── Start Server ──────────────────────────────────────────────────────────────

const start = async () => {
  try {
    await fastify.listen({ port: PORT, host: HOST });
    console.log(`Server listening on http://${HOST}:${PORT}`);
  } catch (err) {
    console.error("Server failed to start:", err);
    process.exit(1);
  }
};

start();

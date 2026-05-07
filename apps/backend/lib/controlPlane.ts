import { randomBytes } from "crypto";
import {
  appendInstructionAuditEvent,
  findInstructionRecordByIdempotency,
  getInstructionRecord,
  listInstructionRecords,
  writeInstructionRecord,
} from "./controlPlaneStore";

export type InstructionState =
  | "RECEIVED"
  | "VALIDATING"
  | "APPROVED"
  | "HELD"
  | "REJECTED"
  | "ESCALATED"
  | "PLANNED"
  | "EXECUTING"
  | "PARTIAL"
  | "EXCEPTION"
  | "COMPLETE"
  | "CANCELLED"
  | "DISCLOSED";

export type PolicyOutcome = "APPROVED" | "HELD" | "REJECTED";

export type ReconciliationStatus =
  | "PENDING"
  | "MATCHED"
  | "EXCEPTION"
  | "RESOLVED";

export type SettlementStatus =
  | "PENDING_EXECUTION"
  | "BLOCKED"
  | "SETTLED"
  | "RECOVERY_REQUIRED"
  | "FAILED";

export type ReconciliationCaseStatus = "OPEN" | "RESOLVED";
export type ReconciliationCaseSeverity = "INFO" | "WARNING" | "CRITICAL";

export interface SettlementCounterpartyInput {
  id: string;
  amount: string;
}

export interface SettlementInstructionCreateRequest {
  tenantId: string;
  idempotencyKey: string;
  batchId?: string;
  asset: string;
  sourceAccount?: string;
  counterparties: SettlementCounterpartyInput[];
  policyProfile: string;
  disclosureProfile: string;
  urgency?: string;
  metadata?: {
    corridor?: string;
    channel?: string;
    destinationAddress?: string;
    [key: string]: string | undefined;
  };
  createdBy?: string;
}

export interface StateTransition {
  state: InstructionState;
  at: string;
  actor: string;
  note?: string;
}

export interface PolicyDecisionRecord {
  decisionId: string;
  instructionId: string;
  outcome: PolicyOutcome;
  reasonCodes: string[];
  summary: string;
  reviewerRequired: boolean;
  reviewedBy: string | null;
  rulesVersion: string;
  expiry: string | null;
  createdAt: string;
}

export interface ExecutionSummaryRecord {
  planStatus: "NOT_PLANNED" | "READY_FOR_PLANNING" | "PLANNED";
  executionStatus:
    | "NOT_STARTED"
    | "BLOCKED"
    | "IN_PROGRESS"
    | "SUCCEEDED"
    | "FAILED";
  recipientAddress: string | null;
  totalAmount: string;
  totalLamports: string;
  asset: string;
  delayMs: number | null;
  recoveryId: string | null;
  depositCount: number;
  withdrawalCount: number;
  lastExecutionAt: string | null;
  lastError: string | null;
}

export interface ReconciliationCaseRecord {
  caseId: string;
  status: ReconciliationCaseStatus;
  severity: ReconciliationCaseSeverity;
  code: string;
  summary: string;
  detectedAt: string;
  detectedBy: string;
  resolutionNote: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

export interface ReconciliationSummaryRecord {
  status: ReconciliationStatus;
  settlementStatus: SettlementStatus;
  lastCheckedAt: string | null;
  matchedAt: string | null;
  lastExceptionAt: string | null;
  openCaseCount: number;
  cases: ReconciliationCaseRecord[];
}

export interface SettlementInstructionRecord {
  instructionId: string;
  tenantId: string;
  idempotencyKey: string;
  correlationId: string;
  objectVersion: number;
  batchId: string | null;
  asset: string;
  sourceAccount: string | null;
  counterparties: SettlementCounterpartyInput[];
  policyProfile: string;
  disclosureProfile: string;
  urgency: string;
  metadata: Record<string, string>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  currentState: InstructionState;
  lastStateTransitionAt: string;
  stateTransitions: StateTransition[];
  policyDecision: PolicyDecisionRecord;
  executionSummary: ExecutionSummaryRecord;
  reconciliationSummary: ReconciliationSummaryRecord;
}

export interface AuditEventRecord {
  eventId: string;
  instructionId: string;
  tenantId: string;
  eventType: string;
  at: string;
  actor: string;
  details: Record<string, string | string[] | boolean | null>;
}

export interface ExecutionResultSummary {
  delayMs: number;
  recoveryId?: string | null;
  depositCount: number;
  withdrawalCount: number;
  errorMessage?: string | null;
}

export interface ReviewInstructionInput {
  reviewedBy: string;
  note?: string;
}

export interface ResolveReconciliationInput {
  resolvedBy: string;
  note?: string;
  caseId?: string;
}

const POLICY_RULES_VERSION = process.env.LOWKIE_POLICY_RULES_VERSION ?? "v0";
const AUTO_APPROVE_EXPIRY_MS = parseInt(
  process.env.LOWKIE_POLICY_APPROVAL_EXPIRY_MS ?? `${30 * 60 * 1000}`,
  10,
);

function createReconciliationSummary(
  policyOutcome: PolicyOutcome,
): ReconciliationSummaryRecord {
  return {
    status: "PENDING",
    settlementStatus:
      policyOutcome === "APPROVED" ? "PENDING_EXECUTION" : "BLOCKED",
    lastCheckedAt: null,
    matchedAt: null,
    lastExceptionAt: null,
    openCaseCount: 0,
    cases: [],
  };
}

function countOpenCases(cases: ReconciliationCaseRecord[]): number {
  return cases.filter((reconciliationCase) => reconciliationCase.status === "OPEN")
    .length;
}

function createReconciliationCase(
  actor: string,
  nowIso: string,
  code: string,
  severity: ReconciliationCaseSeverity,
  summary: string,
): ReconciliationCaseRecord {
  return {
    caseId: `recon-${randomBytes(6).toString("hex")}`,
    status: "OPEN",
    severity,
    code,
    summary,
    detectedAt: nowIso,
    detectedBy: actor,
    resolutionNote: null,
    resolvedAt: null,
    resolvedBy: null,
  };
}

function applyExecutionOutcomeToReconciliation(
  instruction: SettlementInstructionRecord,
  actor: string,
  outcomeState: "COMPLETE" | "PARTIAL" | "EXCEPTION",
  result: ExecutionResultSummary,
  nowIso: string,
): void {
  instruction.reconciliationSummary.lastCheckedAt = nowIso;

  if (outcomeState === "COMPLETE") {
    instruction.reconciliationSummary.status = "MATCHED";
    instruction.reconciliationSummary.settlementStatus = "SETTLED";
    instruction.reconciliationSummary.matchedAt = nowIso;
    instruction.reconciliationSummary.lastExceptionAt = null;
    instruction.reconciliationSummary.openCaseCount = countOpenCases(
      instruction.reconciliationSummary.cases,
    );
    return;
  }

  const reconciliationCase = createReconciliationCase(
    actor,
    nowIso,
    outcomeState === "PARTIAL"
      ? "PARTIAL_SETTLEMENT_REQUIRES_RECONCILIATION"
      : result.recoveryId
        ? "RECOVERY_REQUIRED_AFTER_EXECUTION_FAILURE"
        : "EXECUTION_FAILURE_REQUIRES_INVESTIGATION",
    outcomeState === "PARTIAL" ? "WARNING" : "CRITICAL",
    outcomeState === "PARTIAL"
      ? "Execution completed with partial settlement and requires reconciliation follow-up."
      : result.recoveryId
        ? "Execution failed after deposits completed and requires recovery plus reconciliation."
        : "Execution failed before successful settlement and requires investigation.",
  );

  instruction.reconciliationSummary.status = "EXCEPTION";
  instruction.reconciliationSummary.settlementStatus = result.recoveryId
    ? "RECOVERY_REQUIRED"
    : "FAILED";
  instruction.reconciliationSummary.matchedAt = null;
  instruction.reconciliationSummary.lastExceptionAt = nowIso;
  instruction.reconciliationSummary.cases.push(reconciliationCase);
  instruction.reconciliationSummary.openCaseCount = countOpenCases(
    instruction.reconciliationSummary.cases,
  );
}

function sumCounterpartyAmounts(counterparties: SettlementCounterpartyInput[]): number {
  return counterparties.reduce((total, counterparty) => {
    const amount = Number(counterparty.amount);
    return total + (Number.isFinite(amount) ? amount : 0);
  }, 0);
}

function parseSolAmountToLamports(amount: string): bigint {
  const normalized = amount.trim();
  if (!/^\d+(\.\d{1,9})?$/.test(normalized)) {
    throw new Error(`Invalid SOL amount: ${amount}`);
  }

  const [wholePart, fractionalPart = ""] = normalized.split(".");
  const wholeLamports = BigInt(wholePart) * 1_000_000_000n;
  const fractionalLamports = BigInt(
    `${fractionalPart.padEnd(9, "0").slice(0, 9) || "0"}`,
  );
  return wholeLamports + fractionalLamports;
}

function formatLamportsAsSol(lamports: bigint): string {
  const wholePart = lamports / 1_000_000_000n;
  const fractionalPart = (lamports % 1_000_000_000n)
    .toString()
    .padStart(9, "0")
    .replace(/0+$/, "");
  return fractionalPart.length > 0
    ? `${wholePart.toString()}.${fractionalPart}`
    : wholePart.toString();
}

function sumCounterpartyLamports(
  counterparties: SettlementCounterpartyInput[],
): bigint {
  return counterparties.reduce(
    (total, counterparty) => total + parseSolAmountToLamports(counterparty.amount),
    0n,
  );
}

function parseCsvEnv(name: string): string[] {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return [];
  }

  return raw
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function evaluatePolicy(
  request: SettlementInstructionCreateRequest,
  instructionId: string,
  nowIso: string,
): PolicyDecisionRecord {
  const blockedCounterparties = new Set(parseCsvEnv("LOWKIE_POLICY_BLOCKED_COUNTERPARTIES"));
  const allowedCounterparties = new Set(parseCsvEnv("LOWKIE_POLICY_ALLOWED_COUNTERPARTIES"));
  const allowedCorridors = parseCsvEnv("LOWKIE_POLICY_ALLOWED_CORRIDORS");
  const autoApproveThreshold = Number(
    process.env.LOWKIE_POLICY_MAX_AUTO_APPROVE_AMOUNT ?? "100",
  );
  const reasons: string[] = [];
  const totalAmount = sumCounterpartyAmounts(request.counterparties);
  const corridor = request.metadata?.corridor?.trim() ?? "";

  if (request.asset.trim().toUpperCase() !== "SOL") {
    reasons.push("UNSUPPORTED_ASSET_FOR_CURRENT_EXECUTION_LAYER");
  }

  if (!corridor) {
    reasons.push("MISSING_CORRIDOR");
  } else if (allowedCorridors.length > 0 && !allowedCorridors.includes(corridor)) {
    reasons.push("CORRIDOR_REVIEW_REQUIRED");
  }

  if (
    request.counterparties.some((counterparty) =>
      blockedCounterparties.has(counterparty.id),
    )
  ) {
    reasons.push("BLOCKED_COUNTERPARTY");
  }

  if (
    allowedCounterparties.size > 0 &&
    request.counterparties.some(
      (counterparty) => !allowedCounterparties.has(counterparty.id),
    )
  ) {
    reasons.push("COUNTERPARTY_NOT_ALLOWLISTED");
  }

  if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
    reasons.push("INVALID_TOTAL_AMOUNT");
  } else if (totalAmount > autoApproveThreshold) {
    reasons.push("AMOUNT_THRESHOLD_REVIEW_REQUIRED");
  }

  let outcome: PolicyOutcome = "APPROVED";
  if (reasons.includes("BLOCKED_COUNTERPARTY") || reasons.includes("INVALID_TOTAL_AMOUNT")) {
    outcome = "REJECTED";
  } else if (reasons.length > 0) {
    outcome = "HELD";
  }

  return {
    decisionId: `policy-${randomBytes(6).toString("hex")}`,
    instructionId,
    outcome,
    reasonCodes: reasons,
    summary:
      outcome === "APPROVED"
        ? "Instruction passed the current demo policy rules and is ready for planning."
        : outcome === "HELD"
          ? "Instruction requires reviewer action before execution planning can start."
          : "Instruction was rejected by the current demo policy rules.",
    reviewerRequired: outcome !== "APPROVED",
    reviewedBy: null,
    rulesVersion: POLICY_RULES_VERSION,
    expiry:
      outcome === "APPROVED"
        ? new Date(Date.parse(nowIso) + AUTO_APPROVE_EXPIRY_MS).toISOString()
        : null,
    createdAt: nowIso,
  };
}

function buildStateTransitions(
  request: SettlementInstructionCreateRequest,
  nowIso: string,
  policyDecision: PolicyDecisionRecord,
): StateTransition[] {
  const finalState: InstructionState = policyDecision.outcome;
  return [
    {
      state: "RECEIVED",
      at: nowIso,
      actor: request.createdBy?.trim() || "api",
      note: "Instruction accepted by API.",
    },
    {
      state: "VALIDATING",
      at: nowIso,
      actor: "policy-engine",
      note: "Instruction entered pre-execution policy validation.",
    },
    {
      state: finalState,
      at: nowIso,
      actor: "policy-engine",
      note: policyDecision.summary,
    },
  ];
}

export function validateSettlementInstructionRequest(
  value: unknown,
): string | null {
  if (!value || typeof value !== "object") {
    return "Request body must be an object.";
  }

  const request = value as SettlementInstructionCreateRequest;
  if (!request.tenantId?.trim()) return "tenantId is required.";
  if (!request.idempotencyKey?.trim()) return "idempotencyKey is required.";
  if (!request.asset?.trim()) return "asset is required.";
  if (!request.policyProfile?.trim()) return "policyProfile is required.";
  if (!request.disclosureProfile?.trim()) return "disclosureProfile is required.";
  if (!Array.isArray(request.counterparties) || request.counterparties.length === 0) {
    return "counterparties must be a non-empty array.";
  }

  const invalidCounterparty = request.counterparties.find(
    (counterparty) =>
      !counterparty ||
      typeof counterparty !== "object" ||
      !counterparty.id?.trim() ||
      !counterparty.amount?.trim(),
  );
  if (invalidCounterparty) {
    return "Each counterparty requires id and amount.";
  }

  return null;
}

export async function getSettlementInstruction(
  instructionId: string,
): Promise<SettlementInstructionRecord | null> {
  return await getInstructionRecord(instructionId);
}

export async function listSettlementInstructions(input?: {
  tenantId?: string;
  limit?: number;
}): Promise<SettlementInstructionRecord[]> {
  return await listInstructionRecords(input);
}

export function getInstructionAmountSol(
  instruction: SettlementInstructionRecord,
): number {
  return Number(instruction.executionSummary.totalLamports) / 1_000_000_000;
}

export function canExecuteInstruction(
  instruction: SettlementInstructionRecord,
  nowIso = new Date().toISOString(),
): string | null {
  if (instruction.asset !== "SOL") {
    return "Only SOL instructions can execute on the current engine.";
  }

  if (!instruction.executionSummary.recipientAddress) {
    return "Instruction is missing metadata.destinationAddress.";
  }

  if (instruction.currentState !== "APPROVED") {
    return `Instruction must be in APPROVED state before execution. Current state: ${instruction.currentState}.`;
  }

  if (
    instruction.policyDecision.expiry &&
    Date.parse(instruction.policyDecision.expiry) < Date.parse(nowIso)
  ) {
    return "Instruction approval has expired and must be re-approved.";
  }

  return null;
}

export async function reviewSettlementInstruction(
  instructionId: string,
  decision: "APPROVED" | "REJECTED",
  input: ReviewInstructionInput,
): Promise<SettlementInstructionRecord | null> {
  const instruction = await getSettlementInstruction(instructionId);
  if (!instruction) {
    return null;
  }

  if (
    instruction.currentState !== "HELD" &&
    instruction.currentState !== "ESCALATED"
  ) {
    throw new Error(
      `Instruction must be HELD or ESCALATED before review. Current state: ${instruction.currentState}.`,
    );
  }

  const nowIso = new Date().toISOString();
  const nextState: InstructionState = decision;
  instruction.currentState = nextState;
  instruction.updatedAt = nowIso;
  instruction.lastStateTransitionAt = nowIso;
  instruction.policyDecision.outcome = decision;
  instruction.policyDecision.reviewedBy = input.reviewedBy;
  instruction.policyDecision.reviewerRequired = false;
  instruction.policyDecision.summary =
    decision === "APPROVED"
      ? "Instruction approved by reviewer and ready for planning."
      : "Instruction rejected by reviewer and blocked from execution.";
  instruction.policyDecision.expiry =
    decision === "APPROVED"
      ? new Date(Date.parse(nowIso) + AUTO_APPROVE_EXPIRY_MS).toISOString()
      : null;
  instruction.executionSummary.planStatus =
    decision === "APPROVED" ? "READY_FOR_PLANNING" : "NOT_PLANNED";
  instruction.executionSummary.executionStatus =
    decision === "APPROVED" ? "NOT_STARTED" : "BLOCKED";
  instruction.reconciliationSummary.status = "PENDING";
  instruction.reconciliationSummary.settlementStatus =
    decision === "APPROVED" ? "PENDING_EXECUTION" : "BLOCKED";
  instruction.reconciliationSummary.lastCheckedAt = nowIso;
  instruction.reconciliationSummary.matchedAt = null;
  instruction.executionSummary.lastError =
    decision === "REJECTED"
      ? input.note?.trim() || "Instruction rejected during reviewer workflow."
      : null;
  instruction.stateTransitions.push({
    state: nextState,
    at: nowIso,
    actor: input.reviewedBy,
    note:
      input.note?.trim() ||
      (decision === "APPROVED"
        ? "Reviewer approved the instruction for execution planning."
        : "Reviewer rejected the instruction."),
  });

  await writeInstructionRecord(instruction);
  await appendInstructionAuditEvent({
    eventId: `audit-${randomBytes(6).toString("hex")}`,
    instructionId: instruction.instructionId,
    tenantId: instruction.tenantId,
    eventType: `INSTRUCTION_${decision}`,
    at: nowIso,
    actor: input.reviewedBy,
    details: {
      note: input.note?.trim() || null,
      currentState: nextState,
    },
  });
  return instruction;
}

export async function transitionSettlementInstruction(
  instructionId: string,
  state: InstructionState,
  actor: string,
  note: string,
): Promise<SettlementInstructionRecord | null> {
  const instruction = await getSettlementInstruction(instructionId);
  if (!instruction) {
    return null;
  }

  const nowIso = new Date().toISOString();
  instruction.currentState = state;
  instruction.updatedAt = nowIso;
  instruction.lastStateTransitionAt = nowIso;
  instruction.stateTransitions.push({
    state,
    at: nowIso,
    actor,
    note,
  });

  await writeInstructionRecord(instruction);
  await appendInstructionAuditEvent({
    eventId: `audit-${randomBytes(6).toString("hex")}`,
    instructionId: instruction.instructionId,
    tenantId: instruction.tenantId,
    eventType: "INSTRUCTION_STATE_CHANGED",
    at: nowIso,
    actor,
    details: {
      state,
      note,
    },
  });
  return instruction;
}

export async function recordInstructionExecutionStart(
  instructionId: string,
  actor: string,
  delayMs: number,
  executionMode: "backend" | "wallet" = "backend",
): Promise<SettlementInstructionRecord | null> {
  const instruction = await getSettlementInstruction(instructionId);
  if (!instruction) {
    return null;
  }

  const nowIso = new Date().toISOString();
  instruction.currentState = "EXECUTING";
  instruction.updatedAt = nowIso;
  instruction.lastStateTransitionAt = nowIso;
  instruction.executionSummary.planStatus = "PLANNED";
  instruction.executionSummary.executionStatus = "IN_PROGRESS";
  instruction.executionSummary.delayMs = delayMs;
  instruction.executionSummary.lastExecutionAt = nowIso;
  instruction.executionSummary.lastError = null;
  instruction.reconciliationSummary.status = "PENDING";
  instruction.reconciliationSummary.settlementStatus = "PENDING_EXECUTION";
  instruction.reconciliationSummary.lastCheckedAt = nowIso;
  instruction.reconciliationSummary.matchedAt = null;
  instruction.stateTransitions.push(
    {
      state: "PLANNED",
      at: nowIso,
      actor,
      note:
        executionMode === "wallet"
          ? "Instruction prepared for wallet-signed execution through the Lowkie engine."
          : "Instruction mapped into the current Lowkie execution engine.",
    },
    {
      state: "EXECUTING",
      at: nowIso,
      actor,
      note:
        executionMode === "wallet"
          ? "Execution started after a connected wallet signed the deposit transactions."
          : "Execution started against the current backend sender and relayer stack.",
    },
  );

  await writeInstructionRecord(instruction);
  await appendInstructionAuditEvent({
    eventId: `audit-${randomBytes(6).toString("hex")}`,
    instructionId: instruction.instructionId,
    tenantId: instruction.tenantId,
    eventType: "INSTRUCTION_EXECUTION_STARTED",
    at: nowIso,
    actor,
    details: {
      delayMs: String(delayMs),
      recipientAddress: instruction.executionSummary.recipientAddress,
      executionMode,
    },
  });
  return instruction;
}

export async function recordInstructionExecutionOutcome(
  instructionId: string,
  actor: string,
  outcomeState: "COMPLETE" | "PARTIAL" | "EXCEPTION",
  result: ExecutionResultSummary,
): Promise<SettlementInstructionRecord | null> {
  const instruction = await getSettlementInstruction(instructionId);
  if (!instruction) {
    return null;
  }

  const nowIso = new Date().toISOString();
  instruction.currentState = outcomeState;
  instruction.updatedAt = nowIso;
  instruction.lastStateTransitionAt = nowIso;
  instruction.executionSummary.executionStatus =
    outcomeState === "COMPLETE" ? "SUCCEEDED" : "FAILED";
  instruction.executionSummary.delayMs = result.delayMs;
  instruction.executionSummary.recoveryId = result.recoveryId ?? null;
  instruction.executionSummary.depositCount = result.depositCount;
  instruction.executionSummary.withdrawalCount = result.withdrawalCount;
  instruction.executionSummary.lastExecutionAt = nowIso;
  instruction.executionSummary.lastError = result.errorMessage ?? null;
  applyExecutionOutcomeToReconciliation(
    instruction,
    actor,
    outcomeState,
    result,
    nowIso,
  );
  instruction.stateTransitions.push({
    state: outcomeState,
    at: nowIso,
    actor,
    note:
      outcomeState === "COMPLETE"
        ? "Execution completed and the instruction is reconciled to engine results."
        : outcomeState === "PARTIAL"
          ? "Execution partially completed and requires operator follow-up."
          : "Execution failed and the instruction requires exception handling.",
  });

  await writeInstructionRecord(instruction);
  await appendInstructionAuditEvent({
    eventId: `audit-${randomBytes(6).toString("hex")}`,
    instructionId: instruction.instructionId,
    tenantId: instruction.tenantId,
    eventType: "INSTRUCTION_EXECUTION_FINISHED",
    at: nowIso,
    actor,
    details: {
      outcomeState,
      delayMs: String(result.delayMs),
      recoveryId: result.recoveryId ?? null,
      depositCount: String(result.depositCount),
      withdrawalCount: String(result.withdrawalCount),
      errorMessage: result.errorMessage ?? null,
      reconciliationStatus: instruction.reconciliationSummary.status,
      openCaseCount: String(instruction.reconciliationSummary.openCaseCount),
    },
  });
  return instruction;
}

export async function resolveInstructionReconciliation(
  instructionId: string,
  input: ResolveReconciliationInput,
): Promise<SettlementInstructionRecord | null> {
  const instruction = await getSettlementInstruction(instructionId);
  if (!instruction) {
    return null;
  }

  const openCases = instruction.reconciliationSummary.cases.filter(
    (reconciliationCase) => reconciliationCase.status === "OPEN",
  );
  if (openCases.length === 0) {
    throw new Error("Instruction has no open reconciliation cases.");
  }

  const nowIso = new Date().toISOString();
  let resolvedCount = 0;
  instruction.reconciliationSummary.cases = instruction.reconciliationSummary.cases.map(
    (reconciliationCase) => {
      const shouldResolve =
        reconciliationCase.status === "OPEN" &&
        (!input.caseId || reconciliationCase.caseId === input.caseId);

      if (!shouldResolve) {
        return reconciliationCase;
      }

      resolvedCount += 1;
      return {
        ...reconciliationCase,
        status: "RESOLVED",
        resolutionNote:
          input.note?.trim() ||
          "Operator resolved the reconciliation exception.",
        resolvedAt: nowIso,
        resolvedBy: input.resolvedBy,
      };
    },
  );

  if (resolvedCount === 0) {
    throw new Error("Reconciliation case was not found or is already resolved.");
  }

  instruction.updatedAt = nowIso;
  instruction.reconciliationSummary.lastCheckedAt = nowIso;
  instruction.reconciliationSummary.openCaseCount = countOpenCases(
    instruction.reconciliationSummary.cases,
  );
  instruction.reconciliationSummary.status =
    instruction.reconciliationSummary.openCaseCount === 0
      ? "RESOLVED"
      : "EXCEPTION";

  await writeInstructionRecord(instruction);
  await appendInstructionAuditEvent({
    eventId: `audit-${randomBytes(6).toString("hex")}`,
    instructionId: instruction.instructionId,
    tenantId: instruction.tenantId,
    eventType: "INSTRUCTION_RECONCILIATION_RESOLVED",
    at: nowIso,
    actor: input.resolvedBy,
    details: {
      caseId: input.caseId ?? null,
      resolvedCount: String(resolvedCount),
      note: input.note?.trim() || null,
      reconciliationStatus: instruction.reconciliationSummary.status,
    },
  });
  return instruction;
}

export async function findInstructionByIdempotencyKey(
  tenantId: string,
  idempotencyKey: string,
): Promise<SettlementInstructionRecord | null> {
  return await findInstructionRecordByIdempotency(tenantId, idempotencyKey);
}

export async function createSettlementInstruction(
  request: SettlementInstructionCreateRequest,
): Promise<{ created: boolean; instruction: SettlementInstructionRecord }> {
  const existing = await findInstructionByIdempotencyKey(
    request.tenantId,
    request.idempotencyKey,
  );
  if (existing) {
    return { created: false, instruction: existing };
  }

  const nowIso = new Date().toISOString();
  const instructionId = `instr-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const policyDecision = evaluatePolicy(request, instructionId, nowIso);
  const finalState: InstructionState = policyDecision.outcome;
  const instruction: SettlementInstructionRecord = {
    instructionId,
    tenantId: request.tenantId.trim(),
    idempotencyKey: request.idempotencyKey.trim(),
    correlationId: `corr-${randomBytes(8).toString("hex")}`,
    objectVersion: 1,
    batchId: request.batchId?.trim() || null,
    asset: request.asset.trim().toUpperCase(),
    sourceAccount: request.sourceAccount?.trim() || null,
    counterparties: request.counterparties.map((counterparty) => ({
      id: counterparty.id.trim(),
      amount: counterparty.amount.trim(),
    })),
    policyProfile: request.policyProfile.trim(),
    disclosureProfile: request.disclosureProfile.trim(),
    urgency: request.urgency?.trim() || "standard",
    metadata: Object.fromEntries(
      Object.entries(request.metadata ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ),
    createdBy: request.createdBy?.trim() || "api",
    createdAt: nowIso,
    updatedAt: nowIso,
    currentState: finalState,
    lastStateTransitionAt: nowIso,
    stateTransitions: buildStateTransitions(request, nowIso, policyDecision),
    policyDecision,
    executionSummary: {
      planStatus: policyDecision.outcome === "APPROVED" ? "READY_FOR_PLANNING" : "NOT_PLANNED",
      executionStatus: policyDecision.outcome === "APPROVED" ? "NOT_STARTED" : "BLOCKED",
      recipientAddress: request.metadata?.destinationAddress?.trim() || null,
      totalAmount: formatLamportsAsSol(sumCounterpartyLamports(request.counterparties)),
      totalLamports: sumCounterpartyLamports(request.counterparties).toString(),
      asset: request.asset.trim().toUpperCase(),
      delayMs: null,
      recoveryId: null,
      depositCount: 0,
      withdrawalCount: 0,
      lastExecutionAt: null,
      lastError: null,
    },
    reconciliationSummary: createReconciliationSummary(policyDecision.outcome),
  };

  await writeInstructionRecord(instruction);

  await appendInstructionAuditEvent({
    eventId: `audit-${randomBytes(6).toString("hex")}`,
    instructionId: instruction.instructionId,
    tenantId: instruction.tenantId,
    eventType: "INSTRUCTION_CREATED",
    at: nowIso,
    actor: instruction.createdBy,
    details: {
      policyOutcome: policyDecision.outcome,
      reasonCodes: policyDecision.reasonCodes,
      reviewerRequired: policyDecision.reviewerRequired,
      asset: instruction.asset,
    },
  });

  return { created: true, instruction };
}
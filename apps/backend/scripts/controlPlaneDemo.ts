import dotenv from "dotenv";

import {
  createSettlementInstruction,
  getSettlementInstruction,
  recordInstructionExecutionOutcome,
  resolveInstructionReconciliation,
  reviewSettlementInstruction,
} from "../lib/controlPlane";

dotenv.config();

type DemoCommand = "seed" | "http-smoke";

interface HttpResponse<T> {
  status: number;
  ok: boolean;
  payload: T;
}

function fail(message: string): never {
  console.error(`\n[control-plane-demo] ${message}`);
  process.exit(1);
}

function getDemoPrefix(): string {
  return process.env.LOWKIE_DEMO_PREFIX?.trim() || `${Date.now()}`;
}

function getBackendBaseUrl(): string {
  return (
    process.env.LOWKIE_DEMO_BASE_URL?.trim() ||
    process.env.BACKEND_BASE_URL?.trim() ||
    `http://127.0.0.1:${process.env.PORT ?? process.env.BACKEND_PORT ?? "10000"}`
  ).replace(/\/+$/, "");
}

async function request<T>(
  path: string,
  init?: RequestInit,
): Promise<HttpResponse<T>> {
  const authToken = process.env.LOWKIE_API_AUTH_TOKEN?.trim();
  if (!authToken) {
    fail("LOWKIE_API_AUTH_TOKEN must be set for http-smoke mode.");
  }

  const response = await fetch(`${getBackendBaseUrl()}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${authToken}`,
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });

  const text = await response.text();
  return {
    status: response.status,
    ok: response.ok,
    payload: (text.length > 0 ? JSON.parse(text) : null) as T,
  };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    fail(message);
  }
}

async function runHttpSmoke(): Promise<void> {
  const prefix = getDemoPrefix();
  const health = await request<{ ok?: boolean }>("/api/health");
  assert(health.ok, `Health check failed with HTTP ${health.status}.`);

  const heldCreate = await request<{
    instruction?: { instructionId: string; currentState: string };
  }>("/v1/instructions", {
    method: "POST",
    body: JSON.stringify({
      tenantId: "tenant-http-smoke",
      idempotencyKey: `held-${prefix}`,
      asset: "SOL",
      sourceAccount: "sender-wallet",
      counterparties: [{ id: "merchant-held", amount: "150.25" }],
      policyProfile: "standard",
      disclosureProfile: "operator",
      metadata: {
        corridor: "US",
        channel: "card_settlement",
        destinationAddress: "recipient-wallet",
      },
      createdBy: "http-smoke",
    }),
  });
  assert(
    heldCreate.ok && heldCreate.payload?.instruction?.currentState === "HELD",
    `Expected HELD instruction from create, got HTTP ${heldCreate.status}.`,
  );

  const heldId = heldCreate.payload.instruction.instructionId;
  const approve = await request<{ instruction?: { currentState: string } }>(
    `/v1/instructions/${encodeURIComponent(heldId)}/approve`,
    {
      method: "POST",
      body: JSON.stringify({
        reviewedBy: "http-reviewer",
        note: "Approved during smoke flow.",
      }),
    },
  );
  assert(
    approve.ok && approve.payload?.instruction?.currentState === "APPROVED",
    `Expected APPROVED instruction after review, got HTTP ${approve.status}.`,
  );

  const rejectCreate = await request<{
    instruction?: { instructionId: string; currentState: string };
  }>("/v1/instructions", {
    method: "POST",
    body: JSON.stringify({
      tenantId: "tenant-http-smoke",
      idempotencyKey: `reject-${prefix}`,
      asset: "SOL",
      sourceAccount: "sender-wallet",
      counterparties: [{ id: "merchant-review", amount: "250.00" }],
      policyProfile: "standard",
      disclosureProfile: "operator",
      metadata: {
        corridor: "US",
        channel: "card_settlement",
        destinationAddress: "recipient-wallet",
      },
      createdBy: "http-smoke",
    }),
  });
  assert(
    rejectCreate.ok && rejectCreate.payload?.instruction?.currentState === "HELD",
    `Expected second instruction to start HELD, got HTTP ${rejectCreate.status}.`,
  );

  const rejectId = rejectCreate.payload.instruction.instructionId;
  const reject = await request<{ instruction?: { currentState: string } }>(
    `/v1/instructions/${encodeURIComponent(rejectId)}/reject`,
    {
      method: "POST",
      body: JSON.stringify({
        reviewedBy: "http-reviewer",
        note: "Rejected during smoke flow.",
      }),
    },
  );
  assert(
    reject.ok && reject.payload?.instruction?.currentState === "REJECTED",
    `Expected REJECTED instruction after review, got HTTP ${reject.status}.`,
  );

  const readBack = await request<{
    instruction?: {
      currentState: string;
      reconciliationSummary?: { status: string };
    };
  }>(`/v1/instructions/${encodeURIComponent(heldId)}`);
  assert(readBack.ok, `Expected read-back for approved instruction, got HTTP ${readBack.status}.`);

  console.log(
    JSON.stringify(
      {
        baseUrl: getBackendBaseUrl(),
        heldInstructionId: heldId,
        approvedState: approve.payload.instruction?.currentState,
        approvedReconciliation: readBack.payload?.instruction?.reconciliationSummary?.status,
        rejectedInstructionId: rejectId,
        rejectedState: reject.payload.instruction?.currentState,
      },
      null,
      2,
    ),
  );
}

async function runSeedScenario(): Promise<void> {
  const prefix = getDemoPrefix();

  const held = await createSettlementInstruction({
    tenantId: "tenant-demo",
    idempotencyKey: `held-${prefix}`,
    asset: "SOL",
    sourceAccount: "sender-wallet",
    counterparties: [{ id: "merchant-held", amount: "150.25" }],
    policyProfile: "standard",
    disclosureProfile: "operator",
    metadata: {
      corridor: "US",
      channel: "card_settlement",
      destinationAddress: "recipient-wallet",
    },
    createdBy: "demo-seed",
  });

  const approved = await createSettlementInstruction({
    tenantId: "tenant-demo",
    idempotencyKey: `approved-${prefix}`,
    asset: "SOL",
    sourceAccount: "sender-wallet",
    counterparties: [{ id: "merchant-approved", amount: "0.1" }],
    policyProfile: "standard",
    disclosureProfile: "operator",
    metadata: {
      corridor: "US",
      channel: "card_settlement",
      destinationAddress: "recipient-wallet",
    },
    createdBy: "demo-seed",
  });

  const reviewApproved = await createSettlementInstruction({
    tenantId: "tenant-demo",
    idempotencyKey: `review-approved-${prefix}`,
    asset: "SOL",
    sourceAccount: "sender-wallet",
    counterparties: [{ id: "merchant-review-approve", amount: "125.00" }],
    policyProfile: "standard",
    disclosureProfile: "operator",
    metadata: {
      corridor: "US",
      channel: "card_settlement",
      destinationAddress: "recipient-wallet",
    },
    createdBy: "demo-seed",
  });
  await reviewSettlementInstruction(reviewApproved.instruction.instructionId, "APPROVED", {
    reviewedBy: "demo-reviewer",
    note: "Approved during demo seeding.",
  });

  const reviewRejected = await createSettlementInstruction({
    tenantId: "tenant-demo",
    idempotencyKey: `review-rejected-${prefix}`,
    asset: "SOL",
    sourceAccount: "sender-wallet",
    counterparties: [{ id: "merchant-review-reject", amount: "225.00" }],
    policyProfile: "standard",
    disclosureProfile: "operator",
    metadata: {
      corridor: "US",
      channel: "card_settlement",
      destinationAddress: "recipient-wallet",
    },
    createdBy: "demo-seed",
  });
  await reviewSettlementInstruction(reviewRejected.instruction.instructionId, "REJECTED", {
    reviewedBy: "demo-reviewer",
    note: "Rejected during demo seeding.",
  });

  const exception = await createSettlementInstruction({
    tenantId: "tenant-demo",
    idempotencyKey: `exception-${prefix}`,
    asset: "SOL",
    sourceAccount: "sender-wallet",
    counterparties: [{ id: "merchant-exception", amount: "0.25" }],
    policyProfile: "standard",
    disclosureProfile: "operator",
    metadata: {
      corridor: "US",
      channel: "card_settlement",
      destinationAddress: "recipient-wallet",
    },
    createdBy: "demo-seed",
  });
  await recordInstructionExecutionOutcome(
    exception.instruction.instructionId,
    "demo-execution",
    "PARTIAL",
    {
      delayMs: 2500,
      depositCount: 1,
      withdrawalCount: 0,
      recoveryId: `recovery-${prefix}`,
      errorMessage: "Withdrawal leg requires manual reconciliation.",
    },
  );

  const resolved = await createSettlementInstruction({
    tenantId: "tenant-demo",
    idempotencyKey: `resolved-${prefix}`,
    asset: "SOL",
    sourceAccount: "sender-wallet",
    counterparties: [{ id: "merchant-resolved", amount: "0.35" }],
    policyProfile: "standard",
    disclosureProfile: "operator",
    metadata: {
      corridor: "US",
      channel: "card_settlement",
      destinationAddress: "recipient-wallet",
    },
    createdBy: "demo-seed",
  });
  await recordInstructionExecutionOutcome(
    resolved.instruction.instructionId,
    "demo-execution",
    "PARTIAL",
    {
      delayMs: 2500,
      depositCount: 1,
      withdrawalCount: 0,
      recoveryId: `recovery-resolved-${prefix}`,
      errorMessage: "Withdrawal leg required manual reconciliation.",
    },
  );
  await resolveInstructionReconciliation(resolved.instruction.instructionId, {
    resolvedBy: "demo-ops",
    note: "Manual reconciliation completed during demo seeding.",
  });

  const seededIds = [
    held.instruction.instructionId,
    approved.instruction.instructionId,
    reviewApproved.instruction.instructionId,
    reviewRejected.instruction.instructionId,
    exception.instruction.instructionId,
    resolved.instruction.instructionId,
  ];

  const seededInstructions = await Promise.all(
    seededIds.map(async (instructionId) => {
      const instruction = await getSettlementInstruction(instructionId);
      return {
        instructionId,
        currentState: instruction?.currentState,
        reconciliationStatus: instruction?.reconciliationSummary.status,
        openCaseCount: instruction?.reconciliationSummary.openCaseCount,
      };
    }),
  );

  console.log(
    JSON.stringify(
      {
        tenantId: "tenant-demo",
        storageBackend: process.env.LOWKIE_STORAGE_BACKEND ?? "auto",
        seededInstructions,
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const command = (process.argv[2] as DemoCommand | undefined) ?? "seed";

  if (command === "seed") {
    await runSeedScenario();
    return;
  }

  if (command === "http-smoke") {
    await runHttpSmoke();
    return;
  }

  fail(`Unknown command: ${command}. Use 'seed' or 'http-smoke'.`);
}

void main().catch((error: unknown) => {
  fail(error instanceof Error ? error.message : String(error));
});
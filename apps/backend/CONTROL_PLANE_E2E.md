# Control Plane End-To-End Guide

This guide explains how to test the current institution control-plane flow end to end, what is safe to run locally, and what states you should expect to see.

## What This Covers

The current control-plane surface supports these operator workflows:

- create settlement instructions
- automatic policy decisions (`APPROVED`, `HELD`, `REJECTED`)
- reviewer approvals and rejections
- execution metadata and status tracking
- reconciliation exception cases
- operator reconciliation resolution

This guide is split into two tracks:

- `HTTP smoke`: proves the running backend routes work over authenticated API calls
- `Seeded demo`: writes a deterministic set of instructions into the configured storage backend so the UI can show every important state, including reconciliation exceptions

## Prerequisites

You need:

- the backend dependencies installed in `apps/backend`
- the dapp dependencies installed in `lowkie-dapp`
- a backend `.env` with at least `LOWKIE_API_AUTH_TOKEN`
- the backend started with the same storage configuration you want to inspect

Useful commands:

```bash
yarn --cwd apps/backend start
pnpm --dir /Users/Kingsolo/projects/lowkie-dapp dev
```

If you are using file-backed storage locally, the backend and the seed script must point at the same `LOWKIE_CONTROL_PLANE_DIR`.

## Fast Validation

Run the standard checks first:

```bash
yarn --cwd apps/backend typecheck
yarn -s sdk:typecheck
pnpm --dir /Users/Kingsolo/projects/lowkie-dapp build
```

What to expect:

- backend typecheck succeeds
- SDK typecheck succeeds
- the dapp build includes `/institution`

## 1. HTTP Smoke Test

Use this when the backend is already running and you want to verify the authenticated route surface.

```bash
cd /Users/Kingsolo/Downloads/lowkie\ 5/apps/backend
yarn demo:http
```

What this does:

- calls `GET /api/health`
- creates a held instruction
- approves that instruction
- creates another held instruction
- rejects that instruction
- reads back the approved instruction

What to expect:

- JSON output with one approved instruction ID and one rejected instruction ID
- the approved instruction should report `APPROVED`
- the rejected instruction should report `REJECTED`
- the approved instruction should usually show reconciliation status `PENDING` until execution happens

Example shape:

```json
{
  "baseUrl": "http://127.0.0.1:10000",
  "heldInstructionId": "instr-...",
  "approvedState": "APPROVED",
  "approvedReconciliation": "PENDING",
  "rejectedInstructionId": "instr-...",
  "rejectedState": "REJECTED"
}
```

If this fails with `401`, the backend auth token in `apps/backend/.env` does not match the running backend.

## 2. Seeded Demo Data

Use this when you want the institution UI to show a full range of states without needing on-chain execution failures.

```bash
cd /Users/Kingsolo/Downloads/lowkie\ 5/apps/backend
yarn demo:seed
```

What this does:

- creates a held instruction
- creates an auto-approved instruction
- creates a held instruction and then reviewer-approves it
- creates a held instruction and then reviewer-rejects it
- creates an instruction with a reconciliation exception case
- creates another instruction with a reconciliation exception case and then resolves it

What to expect:

- JSON output listing instruction IDs, states, reconciliation statuses, and open case counts
- one instruction in `HELD`
- one or more instructions in `APPROVED`
- one instruction in `REJECTED`
- one instruction with reconciliation status `EXCEPTION` and `openCaseCount: 1`
- one instruction with reconciliation status `RESOLVED` and `openCaseCount: 0`

Example shape:

```json
{
  "tenantId": "tenant-demo",
  "storageBackend": "file",
  "seededInstructions": [
    {
      "instructionId": "instr-...",
      "currentState": "HELD",
      "reconciliationStatus": "PENDING",
      "openCaseCount": 0
    },
    {
      "instructionId": "instr-...",
      "currentState": "PARTIAL",
      "reconciliationStatus": "EXCEPTION",
      "openCaseCount": 1
    },
    {
      "instructionId": "instr-...",
      "currentState": "PARTIAL",
      "reconciliationStatus": "RESOLVED",
      "openCaseCount": 0
    }
  ]
}
```

## 3. Inspect In The Institution UI

After seeding demo data, open the dapp:

- `http://localhost:3001/institution`
- or `http://127.0.0.1:3001/institution`

What to do:

1. Create a new instruction from the form.
2. Confirm the instruction detail card shows policy outcome, execution status, and reconciliation summary.
3. Use `Refresh` to reload server state.
4. For seeded exception instructions, fetch them by ID through the backend API or wire the ID into the UI form flow if needed.

What to expect in the detail panel:

- `Policy outcome` shows whether the instruction was auto-approved, held, or rejected
- `Execution` shows `NOT_STARTED`, `FAILED`, or other execution states
- `Reconciliation` shows `PENDING`, `MATCHED`, `EXCEPTION`, or `RESOLVED`
- `Exception cases` appears when reconciliation cases exist
- `Resolve Exception Cases` is enabled only when the current instruction has reconciliation status `EXCEPTION`

## 4. Resolve A Reconciliation Exception Through The API

If you already have an exception instruction ID, resolve it with:

```bash
curl -X POST http://127.0.0.1:10000/v1/instructions/<instruction-id>/reconcile \
  -H "Authorization: Bearer $LOWKIE_API_AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"resolvedBy":"ops-user","note":"Manual review complete"}'
```

What to expect:

- `success: true`
- the returned instruction contains `reconciliationSummary.status: "RESOLVED"`
- `openCaseCount` drops to `0`
- each resolved case receives `resolvedAt`, `resolvedBy`, and `resolutionNote`

## 5. What Is Safe To Demo Without Localnet

These flows are safe to demo without sending live transactions:

- create instruction
- approve instruction
- reject instruction
- seed and inspect reconciliation exceptions
- resolve reconciliation exceptions

These flows move into execution territory and should only be run after confirming cluster, signer, and environment:

- `POST /v1/instructions/:id/execute`
- `POST /api/send`
- any path that signs or submits deposits / withdrawals

## 6. Troubleshooting

### `401 Missing or invalid Authorization bearer token`

The running backend requires auth and the script is using the wrong token. Check `LOWKIE_API_AUTH_TOKEN` in `apps/backend/.env` and restart the backend if you changed it.

### Seeded instructions do not appear in the UI

The seed script and the backend are not pointing at the same storage backend.

Check:

- `LOWKIE_STORAGE_BACKEND`
- `LOWKIE_CONTROL_PLANE_DIR`
- `LOWKIE_DATABASE_URL` / `DATABASE_URL`

### Browser create fails because of CORS

If you use `127.0.0.1` for the dapp and `localhost` for the backend, restart the backend after pulling the latest CORS fix.

### Reconciliation button stays disabled

That only happens when the current instruction does not have `reconciliationSummary.status === "EXCEPTION"`.

Use the seeded demo flow to generate an exception instruction first.

## Recommended Demo Sequence

For judges or collaborators, the cleanest sequence is:

1. Start backend
2. Start dapp
3. Run `yarn demo:http`
4. Run `yarn demo:seed`
5. Open `/institution`
6. Show one approved instruction, one rejected instruction, and one exception/resolved reconciliation example

That gives you a deterministic walkthrough of policy, review, and exception handling without depending on a flaky execution failure.
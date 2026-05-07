# Backend API

This app hosts the API your real React frontend can call.

## Start

```bash
yarn --cwd apps/backend start
```

Useful demo helpers:

```bash
yarn --cwd apps/backend demo:http
yarn --cwd apps/backend demo:seed
```

See `apps/backend/CONTROL_PLANE_E2E.md` for the full end-to-end guide, expected states, and troubleshooting.

## Deployment

This repository includes a root deployment blueprint for running the backend as a Docker-based web service.

Required environment variables:

- `ANCHOR_PROVIDER_URL`
- `ARCIUM_CLUSTER_OFFSET`
- `LOWKIE_PROGRAM_ID`
- one wallet source for the backend signer (`ANCHOR_WALLET_JSON`, `ANCHOR_WALLET_BASE58`, or `ANCHOR_WALLET`)
- one wallet source for the sender (`SENDER_WALLET_JSON`, `SENDER_WALLET_BASE58`, or `SENDER_WALLET`)
- one wallet source for the relayer (`RELAYER_KEYPAIR_JSON`, `RELAYER_KEYPAIR_BASE58`, or `RELAYER_KEYPAIR_PATH`)
- `LOWKIE_API_AUTH_TOKEN`
- `LOWKIE_ALLOWED_ORIGINS`

Deployment notes:

- Prefer `*_JSON` env vars on managed hosts instead of file paths.
- `*_BASE58` env vars are also supported if you store secret keys that way.
- `RELAYER_KEYPAIR_PATH` remains supported for local and operator-managed hosts.
- If you use the JSON variants, store the full 64-byte Solana secret-key array as the secret value.

Recommended production values:

- `LOWKIE_REQUIRE_API_AUTH=true`
- `LOWKIE_OPERATOR_COMPACT_REGISTRY=false`
- `LOWKIE_RPC_HTTP_TIMEOUT_MS=30000`
- `LOWKIE_MAX_REQUEST_BODY_BYTES=262144`

Storage options:

- `LOWKIE_STORAGE_BACKEND=file|postgres|auto`
- `LOWKIE_DATABASE_URL` or `DATABASE_URL` when using Postgres-backed storage
- `LOWKIE_CONTROL_PLANE_DIR` remains the file fallback path for control-plane records
- `LOWKIE_RECOVERY_DIR` remains the file fallback path for recovery-note records
- `yarn --cwd apps/backend migrate` runs pending storage migrations explicitly
- `LOWKIE_RECOVERY_ENCRYPTION_KEY_HEX` or `LOWKIE_RECOVERY_ENCRYPTION_KEY_BASE64` enables AES-256-GCM encryption for persisted recovery-note payloads
- `LOWKIE_RECOVERY_ENCRYPTION_KEY_ID` labels the active recovery encryption key version
- `LOWKIE_RECOVERY_ENCRYPTION_KEYRING_JSON` optionally provides decryptable legacy keys for rotation, for example `{\"v1\":{\"hex\":\"...\"},\"v2\":{\"base64\":\"...\"}}`

Postgres notes:

- When `LOWKIE_STORAGE_BACKEND=postgres` or a database URL is present in `auto` mode, the backend stores settlement instructions, audit events, and recovery-note records in Postgres.
- Recovery records include sensitive note material. Treat the database as sensitive infrastructure and restrict access accordingly.
- The backend uses numbered SQL migrations in `lib/migrations/` and records applied versions in `lowkie_schema_migrations`.
- `start` still ensures storage is ready for local iteration, but production environments should run `migrate` as a separate deployment step.
- When a recovery encryption key is configured, the persisted `notes` payload is encrypted before it is written to either file or Postgres storage. The in-memory recovery API shape remains unchanged.
- During key rotation, keep the current write key in `LOWKIE_RECOVERY_ENCRYPTION_KEY_*`, keep older readable keys in `LOWKIE_RECOVERY_ENCRYPTION_KEYRING_JSON`, and point `LOWKIE_RECOVERY_ENCRYPTION_KEY_ID` at the active writer.

The server already respects standard `HOST` and `PORT` environment variables.

## Endpoints

- `POST /v1/instructions`
- `GET /v1/instructions/:id`
- `POST /v1/instructions/:id/approve`
- `POST /v1/instructions/:id/reject`
- `POST /v1/instructions/:id/reconcile`
- `POST /v1/instructions/:id/execute`
- `GET /api/health`
- `GET /api/relayer/health`
- `GET /api/denominations`
- `GET /api/pool/status`
- `POST /api/build-deposits`
- `POST /api/submit-deposits`
- `POST /api/send`
- `GET /api/recoverable`
- `POST /api/recover`
- `POST /api/relay`

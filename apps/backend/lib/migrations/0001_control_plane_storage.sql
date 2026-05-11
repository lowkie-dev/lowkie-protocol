CREATE TABLE IF NOT EXISTS lowkie_control_plane_instructions (
  instruction_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  record JSONB NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS lowkie_control_plane_instruction_idempotency_idx
ON lowkie_control_plane_instructions (tenant_id, idempotency_key);

CREATE TABLE IF NOT EXISTS lowkie_control_plane_audit_events (
  event_id TEXT PRIMARY KEY,
  instruction_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_at TIMESTAMPTZ NOT NULL,
  actor TEXT NOT NULL,
  details JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS lowkie_control_plane_audit_instruction_idx
ON lowkie_control_plane_audit_events (instruction_id, event_at DESC);

CREATE TABLE IF NOT EXISTS lowkie_recovery_records (
  recovery_id TEXT PRIMARY KEY,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  total_lamports TEXT NOT NULL,
  delay_ms INTEGER NOT NULL,
  cluster_offset INTEGER NOT NULL,
  program_id TEXT NOT NULL,
  rpc_url TEXT NOT NULL,
  transaction_note_groups JSONB,
  notes JSONB NOT NULL,
  record JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS lowkie_recovery_wallet_lookup_idx
ON lowkie_recovery_records (sender, recipient, created_at DESC);
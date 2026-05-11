CREATE TABLE IF NOT EXISTS lowkie_compliance_audit_records (
  disclosure_id TEXT PRIMARY KEY,
  institution_id TEXT NOT NULL,
  instruction_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  payload_hash TEXT NOT NULL,
  chain_hash TEXT NOT NULL,
  record JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS lowkie_compliance_audit_institution_idx
ON lowkie_compliance_audit_records (institution_id, created_at DESC, event_at DESC);

CREATE INDEX IF NOT EXISTS lowkie_compliance_audit_instruction_idx
ON lowkie_compliance_audit_records (instruction_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS lowkie_compliance_audit_event_key_idx
ON lowkie_compliance_audit_records (event_id, key_id);
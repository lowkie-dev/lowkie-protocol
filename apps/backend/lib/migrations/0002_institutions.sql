CREATE TABLE IF NOT EXISTS lowkie_institutions (
  institution_id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  record JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS lowkie_institutions_display_name_idx
ON lowkie_institutions ((record->>'displayName'));
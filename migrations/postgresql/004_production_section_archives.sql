-- Reversible, audited per-section removal from active OEE/record views.
CREATE TABLE production_section_archives (
  section_id TEXT PRIMARY KEY REFERENCES production_sections(id) ON DELETE CASCADE,
  archived_by TEXT NOT NULL REFERENCES users(id),
  archived_at TIMESTAMPTZ NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 5 AND 500)
);
CREATE INDEX ix_production_section_archives_archived_at
  ON production_section_archives(archived_at);

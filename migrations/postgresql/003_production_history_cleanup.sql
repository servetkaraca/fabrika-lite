-- Short-lived, user/site-bound attestations for safe production-history cleanup.
CREATE TABLE production_history_cleanup_tickets (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  site_id TEXT NOT NULL REFERENCES sites(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  backup_ticket_hash TEXT NOT NULL UNIQUE,
  backup_id TEXT NOT NULL,
  backup_checksum TEXT NOT NULL,
  organization_fingerprint TEXT NOT NULL,
  history_fingerprint TEXT NOT NULL,
  shift_run_count INTEGER NOT NULL,
  production_section_count INTEGER NOT NULL,
  downtime_event_count INTEGER NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  backup_verified_at TIMESTAMPTZ,
  verification_token_hash TEXT UNIQUE,
  verification_expires_at TIMESTAMPTZ,
  authorized_at TIMESTAMPTZ,
  authorization_token_hash TEXT UNIQUE,
  authorization_expires_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ
);
CREATE INDEX ix_cleanup_tickets_scope
  ON production_history_cleanup_tickets(organization_id,site_id,user_id,expires_at);

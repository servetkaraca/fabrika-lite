-- PostgreSQL baseline for the current Fabrika Lite domain.
-- This migration is deliberately not wired into server.js yet: the running API still
-- uses synchronous better-sqlite3 and requires an async repository conversion first.
CREATE TABLE organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sites (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Europe/Istanbul',
  industry_template TEXT NOT NULL DEFAULT 'general',
  active SMALLINT NOT NULL DEFAULT 1 CHECK (active IN (0,1))
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  active SMALLINT NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE machines (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  line_name TEXT NOT NULL DEFAULT '',
  active SMALLINT NOT NULL DEFAULT 1 CHECK (active IN (0,1))
);

CREATE TABLE products (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT 'adet',
  default_ideal_cycle_sec DOUBLE PRECISION NOT NULL CHECK (default_ideal_cycle_sec >= 0),
  active SMALLINT NOT NULL DEFAULT 1 CHECK (active IN (0,1))
);

CREATE TABLE shifts (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites(id),
  name TEXT NOT NULL,
  planned_minutes DOUBLE PRECISION NOT NULL CHECK (planned_minutes > 0),
  start_time TEXT,
  end_time TEXT,
  crosses_midnight SMALLINT NOT NULL DEFAULT 0 CHECK (crosses_midnight IN (0,1)),
  active SMALLINT NOT NULL DEFAULT 1 CHECK (active IN (0,1))
);

CREATE TABLE downtime_reasons (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites(id),
  name TEXT NOT NULL,
  active SMALLINT NOT NULL DEFAULT 1 CHECK (active IN (0,1))
);

CREATE TABLE role_assignments (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  site_id TEXT NOT NULL REFERENCES sites(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('admin','supervisor','operator','viewer')),
  machine_id TEXT,
  active SMALLINT NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  UNIQUE(site_id,user_id,role,machine_id)
);

CREATE TABLE machine_product_rates (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machines(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  ideal_cycle_sec DOUBLE PRECISION NOT NULL CHECK (ideal_cycle_sec > 0),
  effective_from TIMESTAMPTZ NOT NULL,
  effective_to TIMESTAMPTZ,
  created_by TEXT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE shift_runs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  site_id TEXT NOT NULL REFERENCES sites(id),
  machine_id TEXT NOT NULL REFERENCES machines(id),
  shift_id TEXT NOT NULL REFERENCES shifts(id),
  work_date DATE NOT NULL,
  capacity_minutes_snapshot DOUBLE PRECISION NOT NULL CHECK (capacity_minutes_snapshot > 0),
  allocated_minutes DOUBLE PRECISION NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(site_id,machine_id,shift_id,work_date),
  CHECK (allocated_minutes >= 0 AND allocated_minutes <= capacity_minutes_snapshot + 0.01)
);

CREATE TABLE production_sections (
  id TEXT PRIMARY KEY,
  shift_run_id TEXT NOT NULL REFERENCES shift_runs(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id),
  planned_minutes DOUBLE PRECISION NOT NULL CHECK (planned_minutes > 0),
  total_units BIGINT NOT NULL CHECK (total_units >= 0),
  scrap_units BIGINT NOT NULL CHECK (scrap_units >= 0 AND scrap_units <= total_units),
  ideal_cycle_sec_snapshot DOUBLE PRECISION NOT NULL CHECK (ideal_cycle_sec_snapshot > 0),
  note TEXT NOT NULL DEFAULT '',
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','approved')),
  reviewed_by TEXT REFERENCES users(id),
  reviewed_at TIMESTAMPTZ,
  created_by TEXT NOT NULL REFERENCES users(id),
  updated_by TEXT NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(shift_run_id,product_id)
);

CREATE TABLE downtime_events (
  id TEXT PRIMARY KEY,
  production_section_id TEXT NOT NULL REFERENCES production_sections(id) ON DELETE CASCADE,
  reason_id TEXT NOT NULL REFERENCES downtime_reasons(id),
  minutes DOUBLE PRECISION NOT NULL CHECK (minutes >= 0),
  note TEXT NOT NULL DEFAULT ''
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  site_id TEXT NOT NULL REFERENCES sites(id),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE web_sessions (
  sid TEXT PRIMARY KEY,
  session_json JSONB NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE user_invitations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  site_id TEXT NOT NULL REFERENCES sites(id),
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('supervisor','operator','viewer')),
  machine_id TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE auth_rate_limits (
  rate_key TEXT PRIMARY KEY,
  window_started_at BIGINT NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts >= 1)
);

CREATE TABLE registration_verifications (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  site_id TEXT NOT NULL REFERENCES sites(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE user_mfa (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_ciphertext TEXT NOT NULL,
  secret_iv TEXT NOT NULL,
  secret_tag TEXT NOT NULL,
  enabled_at TIMESTAMPTZ NOT NULL,
  last_used_step BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE user_mfa_setup (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_ciphertext TEXT NOT NULL,
  secret_iv TEXT NOT NULL,
  secret_tag TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE user_mfa_recovery_codes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,code_hash)
);

CREATE TABLE mfa_login_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_users_email_ci ON users(lower(email));
CREATE UNIQUE INDEX uq_site_name_org_ci ON sites(organization_id,lower(name));
CREATE UNIQUE INDEX uq_machine_site_code_ci ON machines(site_id,lower(code));
CREATE UNIQUE INDEX uq_product_org_code_ci ON products(organization_id,lower(code));
CREATE UNIQUE INDEX uq_shift_site_name_ci ON shifts(site_id,lower(name));
CREATE UNIQUE INDEX uq_reason_site_name_ci ON downtime_reasons(site_id,lower(name));
CREATE UNIQUE INDEX uq_current_machine_product_rate ON machine_product_rates(machine_id,product_id) WHERE effective_to IS NULL;
CREATE UNIQUE INDEX uq_active_role_assignment ON role_assignments(site_id,user_id,role,(COALESCE(machine_id,''))) WHERE active=1;
CREATE UNIQUE INDEX uq_pending_invite_email_site_ci ON user_invitations(site_id,lower(email)) WHERE used_at IS NULL;
CREATE UNIQUE INDEX uq_pending_registration_verification_user ON registration_verifications(user_id) WHERE used_at IS NULL;
CREATE UNIQUE INDEX uq_pending_password_reset_user ON password_reset_tokens(user_id) WHERE used_at IS NULL;
CREATE INDEX ix_web_sessions_expiry ON web_sessions(expires_at);
CREATE INDEX ix_password_reset_user_created ON password_reset_tokens(user_id,created_at);
CREATE INDEX ix_mfa_challenge_user ON mfa_login_challenges(user_id,created_at);
CREATE INDEX ix_shift_runs_site_date ON shift_runs(site_id,work_date);
CREATE INDEX ix_sections_shift_run ON production_sections(shift_run_id);
CREATE INDEX ix_audit_site_created ON audit_logs(site_id,created_at);

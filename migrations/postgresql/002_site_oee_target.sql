-- Tenant/site-specific OEE target used for dashboard status and trend comparisons.
ALTER TABLE sites
  ADD COLUMN oee_target DOUBLE PRECISION NOT NULL DEFAULT 0.75
  CHECK (oee_target > 0 AND oee_target <= 1);

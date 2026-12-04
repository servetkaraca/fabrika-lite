# PostgreSQL live-integration test (scratch database only)

The application runtime is still SQLite-backed. This optional harness validates the existing PostgreSQL migrations and shared session/rate-limit stores against a **real PostgreSQL server**; it does not switch the API to PostgreSQL or prove multi-instance application readiness.

## Safety boundary

Use only a dedicated, disposable, empty test database on the intended managed PostgreSQL service, and name it with an explicit marker such as `fabrika_test` or `fabrika_scratch`. **Never use a production, staging-with-customer-data, or shared application database.** The harness rejects database names without a test/scratch/sandbox/CI marker and requires a second explicit acknowledgement. It creates a random schema named `fabrika_it_<random hex>`, runs migrations and checks there, then drops that schema with `CASCADE`. The database account therefore needs permission to create and drop schemas. If teardown fails, the test fails and prints no connection URI; remove only the named `fabrika_it_*` test schema after confirming it belongs to this harness.

Do not put the URI in the repository, CI logs, tickets, or chat. Load it from an approved secret manager or a protected local shell environment. Before running, set both variables:

```bash
# Obtain the connection URI from the approved secret manager; do not commit it.
export FABRIKA_TEST_POSTGRES_URL='postgresql://<test-user>:<secret>@<managed-host>/<disposable-db>?sslmode=require'
export FABRIKA_TEST_POSTGRES_DISPOSABLE=YES_I_AM_USING_A_DISPOSABLE_DATABASE
npm run test:postgres-live
unset FABRIKA_TEST_POSTGRES_URL FABRIKA_TEST_POSTGRES_DISPOSABLE
```

The second variable is a deliberate acknowledgement gate, not proof that the database is disposable. Check the database name, account privileges, network policy, and TLS configuration yourself before running. Provider-specific TLS settings belong in that provider's approved URI/connection configuration.

## What the live test covers

- Applies the forward-only migration set in an isolated schema, then reruns it to check idempotent skips/checksums.
- Checks the expected schema table inventory.
- Exercises create/read/length/destroy on the PostgreSQL shared-session store.
- Sends 24 simultaneous writes through the shared rate-limit store and asserts that exactly the configured maximum is admitted.

When no `FABRIKA_TEST_POSTGRES_URL` is present, the live test is skipped; ordinary `npm test` continues to use PGlite for its fast, credential-free checks. A successful live test still does **not** validate the synchronous SQLite API against PostgreSQL, production data migration, backup/cutover, multi-worker transactions, failover, pooling limits, or service-specific operational behavior. Those remain separate gates.

# Single-host production-style pilot runbook

This is an operator checklist and template, not evidence of a deployed or certified production service. Nothing in this runbook has been installed on a customer host or run against production data. The current server is a **single-process SQLite pilot**; do not run multiple API replicas or place its writable database on NFS/network storage.

## Security boundaries in the templates

- In `NODE_ENV=production`, the app binds to `127.0.0.1` by default. `deploy/app.env.example` pins it there explicitly. A TLS reverse proxy is the public entry point; firewall port 3000 from external networks.
- `server.js` trusts exactly one proxy hop. The Nginx example overwrites `X-Forwarded-For` with the connecting peer address. Do not add a proxy/load balancer hop without revisiting this trust setting and header policy.
- Immutable app code lives under `/opt/fabrika-lite/releases`; `/opt/fabrika-lite/current` selects the active release. Runtime state is outside the checkout in `/var/lib/fabrika-lite`.
- The app service runs as `fabrika-lite:fabrika-lite-data`. `UMask=0027` makes SQLite files group-readable so only the backup service’s supplementary `fabrika-lite-data` group can read a live snapshot. Keep that group limited to the two service accounts. The backup process runs as a separate `fabrika-lite-backup` user.
- Encrypted backups live in `/var/backups/fabrika-lite`, a `0700` directory owned by the backup account. The app account cannot read or alter them. The backup key is present only in the backup unit’s environment, loaded from a root-only file; it is not in the app environment.

## 1. Build and accept a release

Use the Node version pinned in `.nvmrc` on a clean staging/build machine with the same OS and CPU architecture as the host (the `better-sqlite3` native module must match). On the service host, install the matching supported Node LTS as a system binary at `/usr/bin/node`; systemd does not initialize `nvm`. If the binary path differs, update both unit files. The hardening directives require a compatible Linux/systemd host; run `systemd-analyze verify` there before enabling them. Run the full tests before making a production-only install:

```bash
nvm install
nvm use
npm ci
npm test
npm audit
npm ci --omit=dev
```

The project ZIP deliberately excludes `.env`, local SQLite data and `node_modules`. Do not add credentials or a real database to the release artifact. Copy the verified tree, including production dependencies, to a new root-owned release directory such as `/opt/fabrika-lite/releases/20261125T120000Z`; the service account must not be able to write the code or `node_modules`.

Create the release root and switch its symlink atomically (substitute the actual release path):

```bash
sudo install -d -o root -g root -m 0755 /opt/fabrika-lite/releases
sudo install -d -o root -g root -m 0755 /opt/fabrika-lite
sudo ln -s /opt/fabrika-lite/releases/20261125T120000Z /opt/fabrika-lite/current.new
sudo mv -Tf /opt/fabrika-lite/current.new /opt/fabrika-lite/current
```

Keep the previous release until health, email and backup checks pass. An app-only rollback is safe only if that release is compatible with the current SQLite schema.

## 2. Create least-privilege service identities and storage

On a fresh Linux host, create the dedicated groups and non-login accounts. If any already exist, inspect their IDs and memberships rather than silently reusing a group with other users:

```bash
getent group fabrika-lite-data >/dev/null || sudo groupadd --system fabrika-lite-data
getent group fabrika-lite-backup >/dev/null || sudo groupadd --system fabrika-lite-backup
id -u fabrika-lite >/dev/null 2>&1 || sudo useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin --gid fabrika-lite-data fabrika-lite
id -u fabrika-lite-backup >/dev/null 2>&1 || sudo useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin --gid fabrika-lite-backup --groups fabrika-lite-data fabrika-lite-backup
id fabrika-lite
id fabrika-lite-backup
```

The only members of `fabrika-lite-data` should be the app and backup service accounts. Create state and backup paths with separate ownership:

```bash
sudo install -d -o fabrika-lite -g fabrika-lite-data -m 0750 /var/lib/fabrika-lite
sudo install -d -o fabrika-lite-backup -g fabrika-lite-backup -m 0700 /var/backups/fabrika-lite
```

The app unit also declares `StateDirectory=fabrika-lite`; this creates/maintains its private state directory. A separate `/var/lib` or `/var/backups` filesystem must be mounted before starting the units. The templates declare `RequiresMountsFor` so a missing configured mount does not silently become an ordinary directory on the root disk.

On an existing SQLite database, take and verify a full encrypted backup first, stop every writer, then inspect ownership and mode. The backup account needs read access to the database and any `-wal`/`-shm` sidecars; the app unit’s `UMask=0027` gives newly created files mode `0640` under the data group. Correct legacy files during a maintenance window, not while SQLite is open:

```bash
sudo systemctl stop fabrika-lite.service
sudo chown fabrika-lite:fabrika-lite-data /var/lib/fabrika-lite/fabrika-lite.sqlite
sudo chmod 0640 /var/lib/fabrika-lite/fabrika-lite.sqlite
# If present, apply the same group and 0640 mode to the stopped database's -wal/-shm files.
```

Do not grant `fabrika-lite-data` to human users or unrelated services. The SQLite database contains password hashes, session material and encrypted MFA secrets.

## 3. Provision secrets and e-mail

Copy the examples; never edit a file inside the release or commit real values. For system-level systemd units, PID 1 reads `EnvironmentFile` before switching to the service account, so root ownership and mode `0600` are sufficient and preferable:

```bash
sudo install -d -o root -g root -m 0750 /etc/fabrika-lite
sudo install -o root -g root -m 0600 deploy/app.env.example /etc/fabrika-lite/app.env
sudo install -o root -g root -m 0600 deploy/backup.env.example /etc/fabrika-lite/backup.env
sudoedit /etc/fabrika-lite/app.env
sudoedit /etc/fabrika-lite/backup.env
sudo chown root:root /etc/fabrika-lite/app.env /etc/fabrika-lite/backup.env
sudo chmod 0600 /etc/fabrika-lite/app.env /etc/fabrika-lite/backup.env
```

Generate each secret once using an approved secret manager where possible; never paste production values into chat, shell history, tickets or logs:

```bash
openssl rand -hex 32       # SESSION_SECRET (64 hex characters)
openssl rand -base64 32    # MFA_ENCRYPTION_KEY (32 random bytes)
openssl rand -base64 32    # BACKUP_ENCRYPTION_KEY (generate separately; must differ)
openssl rand -hex 32       # METRICS_BEARER_TOKEN
```

Set `HOST=127.0.0.1`, `PORT=3000`, the matching `/var/lib` database path and the public HTTPS `PUBLIC_APP_URL`. Add the Resend API key and verified sender. Set the distinct backup key only in `backup.env`. Validate the sender domain’s SPF/DKIM/DMARC and test invitation, registration-verification and password-reset messages in controlled mailboxes. Define key escrow, rotation ownership and loss/recovery procedures before accepting customer data.

After replacing every template value, run the secret-safe go-live preflight as root with both protected EnvironmentFiles loaded. The command emits only check names/errors, never configured values:

```bash
sudo /bin/bash -euc 'set -a; . /etc/fabrika-lite/app.env; . /etc/fabrika-lite/backup.env; set +a; exec /usr/bin/node /opt/fabrika-lite/current/scripts/production-preflight.js'
```

It checks `NODE_ENV`, loopback host/port, a non-placeholder session secret of at least 32 characters, 32-byte distinct MFA/backup keys and (when enabled) a distinct 32+ character metrics bearer token, sender-address syntax, the HTTPS public origin, and that DB/backup paths are separate from the application release and one another. It cannot measure secret entropy or validate the provider credential with Resend.

Before enabling the service, run the Linux filesystem audit as root. It checks protected environment-file ownership/mode without reading their contents; service-user/group separation; the root-owned, immutable active release tree; the SQLite directory/database/WAL/SHM ownership and permissions; and the backup directory/artifact ownership and permissions. It accepts a not-yet-created initial database. Pass only path settings—not environment-file contents—so the check process never receives production secrets:

```bash
sudo env \
  APP_ENV_FILE=/etc/fabrika-lite/app.env \
  BACKUP_ENV_FILE=/etc/fabrika-lite/backup.env \
  APP_RELEASE_ROOT=/opt/fabrika-lite/current \
  APP_RELEASES_ROOT=/opt/fabrika-lite/releases \
  STATE_DIR=/var/lib/fabrika-lite \
  DB_FILE=/var/lib/fabrika-lite/fabrika-lite.sqlite \
  BACKUP_DIR=/var/backups/fabrika-lite \
  /usr/bin/node /opt/fabrika-lite/current/scripts/deployment-filesystem-check.js
```

It validates POSIX ownership and mode bits, not ACLs, mount placement/options, live DNS/TLS, email delivery, backup cryptographic contents or SQLite integrity. Run it after permissions/ownership changes and while no restore/backup job is mutating the checked paths. Keep the independent operational checks below.

## 4. Install and check the service and reverse proxy

Install the two systemd unit files as root, then verify syntax before enabling them:

```bash
sudo install -o root -g root -m 0644 deploy/systemd/fabrika-lite.service /etc/systemd/system/
sudo install -o root -g root -m 0644 deploy/systemd/fabrika-lite-backup.service /etc/systemd/system/
sudo install -o root -g root -m 0644 deploy/systemd/fabrika-lite-backup.timer /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/fabrika-lite.service /etc/systemd/system/fabrika-lite-backup.service /etc/systemd/system/fabrika-lite-backup.timer
sudo systemctl daemon-reload
sudo systemctl enable --now fabrika-lite.service
sudo systemctl status --no-pager fabrika-lite.service
```

Replace the hostname and certificate paths in `deploy/nginx/fabrika-lite.conf.example`, install it in the host’s Nginx configuration, run `nginx -t`, and reload Nginx. Open only 80/443 publicly; port 3000 must remain loopback-only. The example returns 404 for metrics on the public vhost. If remote Prometheus scraping is required, add a separate management-only listener with an explicit source-IP allowlist **and** the bearer token; do not publish `/internal/metrics` on the general internet vhost.

Smoke-test both sides of the proxy and confirm readiness without exposing secrets. Before running these examples, replace every `fabrika.example.com` with the deployed HTTPS hostname; the smoke helper intentionally rejects reserved example domains:

```bash
curl --fail http://127.0.0.1:3000/api/health
curl --fail https://fabrika.example.com/api/health
NODE_ENV=production HOST=127.0.0.1 PORT=3000 PUBLIC_APP_URL=https://fabrika.example.com \
  /usr/bin/node /opt/fabrika-lite/current/scripts/production-smoke.js
```

`production-smoke.js` reads only these non-secret connection settings, makes read-only health requests to loopback and public HTTPS, validates the public TLS certificate and expected health/security headers, and prints only check names/errors. It does not exercise login, email delivery, backups or tenant authorization; retain the functional checks below.

The login cookie is `Secure` in production. Test login, MFA, registration verification, invitation and password reset over HTTPS. Confirm proxy/origin behavior, request-size limits and that direct external access to port 3000 is blocked. Check service logs by request ID; do not dump systemd environment variables into diagnostic output.

## 5. Exercise and enable backups

Run one backup manually before enabling the timer:

```bash
sudo systemctl start fabrika-lite-backup.service
sudo systemctl status --no-pager fabrika-lite-backup.service
sudo journalctl -u fabrika-lite-backup.service --since "15 minutes ago" --no-pager
sudo find /var/backups/fabrika-lite -maxdepth 1 -type f -printf '%m %u:%g %f\n'
```

The service's `create` command performs read-after-write authentication and SQLite integrity checks. Expect backup files to be `0600` in a `0700` directory. Confirm the app account cannot list/read that directory and the backup account can read the live database. Then run a `backup:verify` and isolated `backup:drill` against a disposable recovery environment using the protected backup key; never test a destructive restore against the live database. Only after those checks and an off-host copy destination are configured, enable the daily timer:

```bash
sudo systemctl enable --now fabrika-lite-backup.timer
systemctl list-timers fabrika-lite-backup.timer
```

The timer provides local retention only. It is not protection from host/disk loss, account compromise or deletion of the filesystem. Configure an encrypted off-host copy under a separately controlled identity, alert on missing/failed runs, publish RPO/RTO and schedule real restore drills.

## 6. Rollback and database recovery

For an application-only rollback, atomically repoint `/opt/fabrika-lite/current` to the prior immutable release and restart the app only if its schema is compatible. This project does not implement destructive schema rollback.

For database restore, stop the app and every other writer, obtain a second-operator confirmation, verify the selected encrypted file and key, and run the CLI as root in a controlled maintenance session with `BACKUP_ENCRYPTION_KEY` loaded from the protected backup environment. Require both `DATABASE_QUIESCED=YES` and `RESTORE_CONFIRMATION=REPLACE_DATABASE`. The tool creates a pre-restore encrypted safety copy before replacing the target. Because a root-run restore makes the replacement SQLite file root-owned/mode `0600`, repair ownership before reopening the service:

```bash
sudo chown fabrika-lite:fabrika-lite-data /var/lib/fabrika-lite/fabrika-lite.sqlite
sudo chmod 0640 /var/lib/fabrika-lite/fabrika-lite.sqlite
```

The path reported as `preRestoreBackup` is root-owned after a root-run restore; transfer that file to `fabrika-lite-backup:fabrika-lite-backup` with mode `0600` so the backup service can manage/copy it. Re-run the isolated restore rehearsal, then start the app and verify `/api/health`, login, tenant/site scope and recent audit state before restoring traffic. Preserve the original failed database separately until the recovery is accepted.

## Go/no-go records

Before customer data is introduced, record the host/release ID, database version, named operator and approver, backup path and verification, RPO/RTO, mail delivery result, TLS/proxy validation, monitoring contact, restore-drill result and unresolved risks. Independent penetration testing, tenant-isolation review and KVKK/privacy/legal approval remain separate gates; this runbook cannot establish them.

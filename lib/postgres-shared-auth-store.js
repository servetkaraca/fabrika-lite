'use strict';

const session = require('express-session');

const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

function sessionExpiry(sessionValue, now = Date.now()) {
  const cookieExpiry = sessionValue?.cookie?.expires ? new Date(sessionValue.cookie.expires).getTime() : NaN;
  if (Number.isFinite(cookieExpiry)) return cookieExpiry;
  const maxAge = Number(sessionValue?.cookie?.maxAge);
  return now + (Number.isFinite(maxAge) && maxAge > 0 ? maxAge : DEFAULT_SESSION_TTL_MS);
}

class PostgresSessionStore extends session.Store {
  constructor(pool) {
    super();
    if (!pool || typeof pool.query !== 'function') throw new TypeError('A node-postgres pool is required.');
    this.pool = pool;
  }
  get(sid, callback) {
    this.pool.query('SELECT session_json,expires_at FROM web_sessions WHERE sid=$1', [sid])
      .then(async result => {
        const row = result.rows[0];
        if (!row || Number(row.expires_at) <= Date.now()) {
          if (row) await this.pool.query('DELETE FROM web_sessions WHERE sid=$1 AND expires_at<=$2', [sid, Date.now()]);
          return callback(null, null);
        }
        const value = typeof row.session_json === 'string' ? JSON.parse(row.session_json) : row.session_json;
        callback(null, value);
      })
      .catch(callback);
  }
  set(sid, sessionValue, callback) {
    const expiresAt = sessionExpiry(sessionValue);
    this.pool.query(`INSERT INTO web_sessions(sid,session_json,expires_at) VALUES($1,$2::jsonb,$3)
      ON CONFLICT(sid) DO UPDATE SET session_json=EXCLUDED.session_json,expires_at=EXCLUDED.expires_at`,
    [sid, JSON.stringify(sessionValue), expiresAt]).then(() => callback?.(null)).catch(error => callback?.(error));
  }
  touch(sid, sessionValue, callback) {
    this.pool.query('UPDATE web_sessions SET expires_at=$1 WHERE sid=$2', [sessionExpiry(sessionValue), sid])
      .then(() => callback?.(null)).catch(error => callback?.(error));
  }
  destroy(sid, callback) {
    this.pool.query('DELETE FROM web_sessions WHERE sid=$1', [sid])
      .then(() => callback?.(null)).catch(error => callback?.(error));
  }
  clear(callback) {
    this.pool.query('DELETE FROM web_sessions')
      .then(() => callback?.(null)).catch(error => callback?.(error));
  }
  length(callback) {
    this.pool.query('SELECT COUNT(*)::integer AS count FROM web_sessions WHERE expires_at>$1', [Date.now()])
      .then(result => callback(null, Number(result.rows[0].count))).catch(error => callback(error));
  }
}

class PostgresRateLimitStore {
  constructor(pool) {
    if (!pool || typeof pool.query !== 'function') throw new TypeError('A node-postgres pool is required.');
    this.pool = pool;
  }
  async consume(rateKey, maxAttempts, windowMs, now = Date.now()) {
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || !Number.isInteger(windowMs) || windowMs < 1) {
      throw new TypeError('maxAttempts and windowMs must be positive integers.');
    }
    const result = await this.pool.query(`INSERT INTO auth_rate_limits(rate_key,window_started_at,attempts)
      VALUES($1,$2,1)
      ON CONFLICT(rate_key) DO UPDATE SET
        attempts=CASE WHEN auth_rate_limits.window_started_at <= $2 - $4
          THEN 1 WHEN auth_rate_limits.attempts <= $3
          THEN auth_rate_limits.attempts+1 ELSE auth_rate_limits.attempts END,
        window_started_at=CASE WHEN auth_rate_limits.window_started_at <= $2 - $4
          THEN $2 ELSE auth_rate_limits.window_started_at END
      RETURNING window_started_at,attempts`, [rateKey, now, maxAttempts, windowMs]);
    const row = result.rows[0];
    const startedAt = Number(row.window_started_at);
    const attempts = Number(row.attempts);
    const allowed = attempts <= maxAttempts;
    return { allowed, attempts, retryAfter: allowed ? 0 : Math.max(1, Math.ceil((startedAt + windowMs - now) / 1000)) };
  }
  async reset(rateKey) {
    await this.pool.query('DELETE FROM auth_rate_limits WHERE rate_key=$1', [rateKey]);
  }
  async cleanup(now = Date.now(), retentionMs = 15 * 60 * 1000) {
    const result = await this.pool.query('DELETE FROM auth_rate_limits WHERE window_started_at <= $1 RETURNING rate_key', [now - retentionMs]);
    return result.rowCount;
  }
}

module.exports = { PostgresSessionStore, PostgresRateLimitStore, sessionExpiry };

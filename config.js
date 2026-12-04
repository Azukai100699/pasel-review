'use strict';
/*
  Settings come from environment variables (set in the Railway dashboard). This file reads them, fills in safe
  defaults, and lists every problem it finds so the server can refuse to start with a clear message instead of
  running half-configured.
*/
const path = require('path');

function int(v, def, min, max) {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function loadConfig(env = process.env) {
  const problems = [];
  const warnings = [];
  const onRailway = Boolean(env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID || env.RAILWAY_SERVICE_ID);
  const mode = env.PASEL_ENV === 'production' || (onRailway && env.PASEL_ENV !== 'development' && env.PASEL_ENV !== 'test')
    ? 'production'
    : env.PASEL_ENV === 'test' ? 'test' : 'development';
  const production = mode === 'production';

  const origin = String(env.PASEL_ORIGIN || '').trim().replace(/\/+$/, '');
  if (origin && !/^https?:\/\/[^/\s]+$/i.test(origin)) problems.push('PASEL_ORIGIN must look like https://review.pasel-liberia.org (no path).');
  if (production && !/^https:\/\//i.test(origin)) problems.push('PASEL_ORIGIN is required in production and must start with https:// (for example https://review.pasel-liberia.org).');
  const secure = /^https:\/\//i.test(origin);

  let secret = String(env.PASEL_SECRET || '');
  if (production && secret.length < 32) problems.push('PASEL_SECRET is required in production: a long random value, at least 32 characters. Keep a copy somewhere safe.');
  if (!production && secret.length < 16) {
    secret = require('crypto').randomBytes(32).toString('hex');
    warnings.push('PASEL_SECRET is not set, so a temporary one is used. Sign-ins end when the server restarts.');
  }

  let dbFile = env.PASEL_DB;
  if (!dbFile) {
    if (env.RAILWAY_VOLUME_MOUNT_PATH) dbFile = path.join(env.RAILWAY_VOLUME_MOUNT_PATH, 'pasel-review.db');
    else if (onRailway && production) problems.push('No storage volume is attached. Add a Volume to this service (mount path /data) or the database would be erased at every redeploy.');
    else dbFile = path.join(__dirname, 'data', 'pasel-review.db');
  }

  const mailMode = String(env.PASEL_MAIL || (production ? 'resend' : 'console')).toLowerCase();
  if (!['resend', 'console', 'file', 'memory'].includes(mailMode)) problems.push('PASEL_MAIL must be resend (or console / file for testing).');
  if (mailMode === 'resend') {
    if (!env.PASEL_MAIL_API_KEY) problems.push('PASEL_MAIL_API_KEY is required to send sign-in codes by email.');
    if (!env.PASEL_MAIL_FROM) problems.push('PASEL_MAIL_FROM is required, for example "PASEL Review <review@pasel-liberia.org>".');
  }
  if (production && mailMode !== 'resend') {
    if (env.PASEL_ALLOW_TEST_MAIL === '1') warnings.push('TEST MAIL IS ON: sign-in codes are NOT emailed (they are written to the log). Turn this off before real use.');
    else problems.push('Sign-in codes must be emailed in production (PASEL_MAIL=resend). For a first test only, set PASEL_ALLOW_TEST_MAIL=1.');
  }

  const adminToken = String(env.PASEL_ADMIN_TOKEN || '');
  if (adminToken && adminToken.length < 24) problems.push('PASEL_ADMIN_TOKEN is too short: use at least 24 random characters (or remove it to switch the admin page off).');

  const cfg = {
    ok: problems.length === 0,
    problems,
    warnings,
    mode,
    production,
    origin,
    secure,
    cookieName: secure ? '__Host-pasel' : 'pasel',
    secret,
    dbFile,
    port: int(env.PORT, 3000, 0, 65535),
    host: env.HOST || '0.0.0.0',
    trustProxy: env.PASEL_TRUST_PROXY ? env.PASEL_TRUST_PROXY === '1' : onRailway, // Railway's edge sets X-Real-IP itself
    adminToken,
    mail: {
      mode: mailMode,
      from: env.PASEL_MAIL_FROM || 'PASEL Review <review@example.invalid>',
      apiKey: env.PASEL_MAIL_API_KEY || '',
      apiUrl: env.PASEL_MAIL_API_URL || 'https://api.resend.com/emails',
      file: env.PASEL_MAIL_FILE || '',
    },
    blindVoting: env.PASEL_BLIND_VOTING !== '0',
    sessionHours: int(env.PASEL_SESSION_HOURS, 12, 1, 72),
    idleMinutes: int(env.PASEL_IDLE_MINUTES, 60, 5, 1440),
    codeMinutes: int(env.PASEL_CODE_MINUTES, 10, 2, 60),
    codeAttempts: int(env.PASEL_CODE_ATTEMPTS, 5, 1, 20),
    codeGapSeconds: int(env.PASEL_CODE_GAP_SECONDS, 30, 0, 600),
    maxBody: int(env.PASEL_MAX_BODY, 1024 * 1024, 1024, 20 * 1024 * 1024),
    engineTimeoutMs: int(env.PASEL_ENGINE_TIMEOUT_MS, 20000, 50, 120000),
    engineConcurrency: int(env.PASEL_ENGINE_CONCURRENCY, 2, 1, 8),
    engineQueue: int(env.PASEL_ENGINE_QUEUE, 10, 0, 100),
  };
  return cfg;
}

module.exports = { loadConfig };

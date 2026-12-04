'use strict';
/*
  PASEL review service.

    - receives analyses from engineers' phones (personal key), re-runs the engine itself, and stores the result
    - serves the director review page and the API it uses (one address, so no cross-site calls)
    - directors sign in with their personal key + an emailed one-time code
    - a majority of the current board approves or denies; every step goes into a tamper-evident audit log

  No dependencies. Run:  node server.js   (settings come from environment variables, see README.md)
*/
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 13)) {
  console.error('The PASEL review service needs Node 22.13 or newer (this is Node ' + process.versions.node + ').');
  process.exit(1);
}
const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const keys = require('./keys');
const { loadConfig } = require('./config');
const { Store } = require('./store');
const { Limiter } = require('./limiter');
const { makeMailer } = require('./mailer');
const { makeRunner } = require('./runner');
const { makePeople, PeopleError } = require('./people');
const { makeAuth, AuthError } = require('./auth');
const { makeSubmissions, ApiError } = require('./submissions');
const { verifyIntegrity } = require('./integrity');
const { exportAll } = require('./exporter');

const PUBLIC = path.join(__dirname, 'public');
const PAGES = {
  '/': 'review.html', '/review.js': 'review.js', '/review.css': 'review.css',
  '/admin': 'admin.html', '/admin.js': 'admin.js', '/admin.css': 'review.css',
  '/robots.txt': 'robots.txt',
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8' };

const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "connect-src 'self'",
  "font-src 'self'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');

function createApp(cfg, opts = {}) {
  const now = opts.now || Date.now;
  const log = opts.log || ((ev, data) => console.log(JSON.stringify({ t: new Date().toISOString(), ev, ...data })));
  const store = new Store(cfg.dbFile, cfg.secret, now);
  const people = makePeople(store);
  const limiter = new Limiter(now);
  const mailer = opts.mailer || makeMailer(cfg, log);
  const runner = makeRunner({
    engineFile: path.join(__dirname, 'pasel-engine.js'),
    timeoutMs: cfg.engineTimeoutMs, concurrency: cfg.engineConcurrency, queueMax: cfg.engineQueue,
  });
  const auth = makeAuth({ store, mailer, limiter, cfg, log });
  const subs = makeSubmissions({ store, runner, people, cfg });

  const files = new Map();
  for (const [url, name] of Object.entries(PAGES)) {
    const f = path.join(PUBLIC, name);
    if (fs.existsSync(f)) files.set(url, { body: fs.readFileSync(f), type: TYPES[path.extname(name)] });
  }

  /* ---------- small helpers ---------- */

  function baseHeaders() {
    const h = {
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Robots-Tag': 'noindex, nofollow',
      'Cache-Control': 'no-store',
    };
    if (cfg.secure) h['Strict-Transport-Security'] = 'max-age=31536000';
    return h;
  }

  function send(res, status, body, extra) {
    const json = JSON.stringify(body);
    res.writeHead(status, { ...baseHeaders(), 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(json), ...(extra || {}) });
    res.end(res.req && res.req.method === 'HEAD' ? undefined : json);
  }

  function fail(res, status, code, message, extra, headers) {
    send(res, status, { ok: false, error: { code, message, ...(extra || {}) } }, headers);
  }

  function clientIp(req) {
    if (cfg.trustProxy) {
      const h = req.headers['x-real-ip'];
      if (typeof h === 'string' && net.isIP(h.trim())) return h.trim();
    }
    return req.socket.remoteAddress || 'unknown';
  }

  function cookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return out;
  }

  function sessionCookie(value, maxAgeSeconds) {
    return cfg.cookieName + '=' + value + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + maxAgeSeconds + (cfg.secure ? '; Secure' : '');
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > cfg.maxBody) { reject(new ApiError(413, 'too_large', 'That is too large.')); return; }
      const chunks = [];
      let size = 0;
      let dead = false;
      req.on('data', (c) => {
        if (dead) return;
        size += c.length;
        if (size > cfg.maxBody) { dead = true; reject(new ApiError(413, 'too_large', 'That is too large.')); req.resume(); return; }
        chunks.push(c);
      });
      req.on('end', () => { if (!dead) resolve(Buffer.concat(chunks)); });
      req.on('error', (e) => { if (!dead) { dead = true; reject(e); } });
    });
  }

  async function readJson(req) {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') throw new ApiError(415, 'json_required', 'Send JSON with Content-Type: application/json.');
    const buf = await readBody(req);
    if (!buf.length) return {};
    try { return JSON.parse(buf.toString('utf8')); } catch (_) { throw new ApiError(400, 'bad_json', 'That is not valid JSON.'); }
  }

  /* Browsers only: the request must come from our own page. (The CSRF code below is a second lock.) */
  function sameOrigin(req) {
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return false;
    const o = req.headers.origin;
    if (!o) return true;
    if (cfg.origin) return o === cfg.origin;
    return o === 'http://' + req.headers.host || o === 'https://' + req.headers.host;
  }

  function directorSession(req) {
    const tok = cookies(req)[cfg.cookieName];
    return tok ? auth.session(tok) : null;
  }

  function needDirector(req, write) {
    const s = directorSession(req);
    if (!s) throw new ApiError(401, 'sign_in_required', 'Sign in first.');
    if (write) {
      if (!sameOrigin(req)) throw new ApiError(403, 'cross_site', 'That request did not come from the review page.');
      const given = String(req.headers['x-pasel-csrf'] || '');
      if (!keys.safeEqual(given, auth.csrf(s))) throw new ApiError(403, 'csrf', 'The page is out of date. Reload it and try again.');
    }
    return s;
  }

  function needEngineer(req, ip) {
    const blockedKey = 'engauth:fail:' + ip;
    if (limiter.count(blockedKey, 15 * 60000) >= 20) throw new ApiError(429, 'too_many_attempts', 'Too many wrong keys. Wait a few minutes.');
    const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
    const hash = m ? keys.hashKey(m[1], 'PE') : null;
    const e = hash ? store.q('SELECT id, name, active, last_used_at FROM engineers WHERE key_hash = ?').get(hash) : null;
    if (!e || !e.active) {
      limiter.take(blockedKey, 20, 15 * 60000);
      throw new ApiError(401, 'bad_key', 'This phone key is not valid. Ask PASEL for a new one.');
    }
    if (!limiter.take('eng:' + e.id, 120, 60000)) throw new ApiError(429, 'slow_down', 'Too many requests. Wait a minute.');
    if (!e.last_used_at || now() - Date.parse(e.last_used_at) > 60000) store.q('UPDATE engineers SET last_used_at = ? WHERE id = ?').run(store.iso(), e.id);
    return { id: e.id, name: e.name };
  }

  function needAdmin(req, ip) {
    if (!cfg.adminToken) throw new ApiError(404, 'not_found', 'Not found.');
    const k = 'admin:fail:' + ip;
    if (limiter.count(k, 15 * 60000) >= 10) throw new ApiError(429, 'too_many_attempts', 'Too many wrong tokens. Wait a few minutes.');
    const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
    const ok = m && keys.safeEqual(keys.sha256('admin:' + m[1]), keys.sha256('admin:' + cfg.adminToken));
    if (!ok) { limiter.take(k, 10, 15 * 60000); throw new ApiError(401, 'bad_token', 'Wrong admin token.'); }
  }

  /* ---------- the API ---------- */

  async function api(req, res, url, ip) {
    const p = url.pathname;
    const m = req.method;
    let g;

    if (p === '/api/ping' && m === 'GET') {
      const e = needEngineer(req, ip);
      return send(res, 200, { ok: true, engineer: e, engine: runner.engineInfo.version });
    }
    if (p === '/api/submissions' && m === 'POST') {
      const e = needEngineer(req, ip);
      if (!limiter.take('eng-submit:' + e.id, 40, 3600000)) throw new ApiError(429, 'slow_down', 'Too many submissions this hour.');
      let clientKey = null;
      if (req.headers['idempotency-key'] !== undefined) {
        clientKey = String(req.headers['idempotency-key']);
        if (!/^[A-Za-z0-9._-]{8,64}$/.test(clientKey)) throw new ApiError(400, 'bad_idempotency_key', 'Idempotency-Key must be 8 to 64 letters, numbers, dot, dash or underscore.');
      }
      const body = await readJson(req);
      const r = await subs.intake({ engineer: e, body, clientKey });
      return send(res, r.status, r.body);
    }
    if (p === '/api/mine' && m === 'GET') return send(res, 200, { ok: true, submissions: subs.mine(needEngineer(req, ip)) });
    if ((g = /^\/api\/mine\/(\d{1,9})$/.exec(p)) && m === 'GET') return send(res, 200, { ok: true, submission: subs.mineOne(needEngineer(req, ip), g[1]) });

    /* directors: sign-in */
    if (p === '/api/auth/start' && m === 'POST') {
      if (!sameOrigin(req)) throw new ApiError(403, 'cross_site', 'That request did not come from the review page.');
      const b = await readJson(req);
      return send(res, 200, auth.start({ email: b.email, key: b.key, ip }));
    }
    if (p === '/api/auth/verify' && m === 'POST') {
      if (!sameOrigin(req)) throw new ApiError(403, 'cross_site', 'That request did not come from the review page.');
      const b = await readJson(req);
      const r = auth.verify({ email: b.email, code: b.code, ip, ua: req.headers['user-agent'] });
      return send(res, 200, { ok: true, director: r.director }, { 'Set-Cookie': sessionCookie(r.token, cfg.sessionHours * 3600) });
    }
    if (p === '/api/auth/logout' && m === 'POST') {
      const s = needDirector(req, true);
      void s;
      auth.logout(cookies(req)[cfg.cookieName]);
      return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
    }

    /* directors: working with submissions */
    if ((p === '/api/me' || p === '/api/session') && m === 'GET') {
      // /api/session is what the page asks on loading: "not signed in" is a normal answer there, not an error.
      const s = p === '/api/session' ? directorSession(req) : needDirector(req, false);
      if (!s) return send(res, 200, { ok: true, signedIn: false });
      const board = people.board();
      return send(res, 200, {
        ok: true, signedIn: true, director: s.director, csrf: auth.csrf(s),
        board: board.map((d) => ({ id: d.id, name: d.name })), required: Math.floor(board.length / 2) + 1,
        blindVoting: cfg.blindVoting, engine: runner.engineInfo.version,
      });
    }
    if (p === '/api/review' && m === 'GET') {
      const s = needDirector(req, false);
      const status = url.searchParams.get('status') || '';
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 100));
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
      return send(res, 200, { ok: true, submissions: subs.list({ viewerId: s.director.id, status, limit, offset }) });
    }
    if ((g = /^\/api\/review\/(\d{1,9})$/.exec(p)) && m === 'GET') {
      const s = needDirector(req, false);
      return send(res, 200, { ok: true, submission: subs.detail({ viewerId: s.director.id, id: g[1] }) });
    }
    if ((g = /^\/api\/review\/(\d{1,9})\/decision$/.exec(p)) && m === 'POST') {
      const s = needDirector(req, true);
      const b = await readJson(req);
      subs.decide({ director: s.director, id: g[1], choice: b.choice, comment: b.comment, resultHash: b.resultHash });
      return send(res, 200, { ok: true, submission: subs.detail({ viewerId: s.director.id, id: g[1] }) });
    }
    if ((g = /^\/api\/review\/(\d{1,9})\/verify$/.exec(p)) && m === 'POST') {
      const s = needDirector(req, true);
      if (!limiter.take('verify-run:' + s.director.id, 20, 3600000)) throw new ApiError(429, 'slow_down', 'Too many re-checks this hour.');
      return send(res, 200, { ok: true, check: await subs.verify({ director: s.director, id: g[1] }) });
    }
    if (p === '/api/audit' && m === 'GET') {
      needDirector(req, false);
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
      const rows = store.q('SELECT id, ts, actor, action, subject, detail, hash FROM audit ORDER BY id DESC LIMIT ?').all(limit);
      const integrity = verifyIntegrity(store);
      return send(res, 200, {
        ok: true, head: integrity.head,
        integrity: { ok: integrity.ok, problems: integrity.problems, checked: integrity.checked },
        entries: rows.map((r) => ({ id: r.id, ts: r.ts, actor: actorName(r.actor), action: r.action, subject: r.subject, detail: JSON.parse(r.detail), hash: r.hash })),
      });
    }

    /* admin (only if PASEL_ADMIN_TOKEN is set) */
    if (p.startsWith('/api/admin/')) {
      needAdmin(req, ip);
      if (p === '/api/admin/overview' && m === 'GET') {
        const counts = store.q("SELECT status, COUNT(*) AS n FROM submissions GROUP BY status").all();
        return send(res, 200, {
          ok: true, directors: people.listDirectors(), engineers: people.listEngineers(),
          counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
          engine: runner.engineInfo, integrity: verifyIntegrity(store), mailMode: cfg.mail.mode,
        });
      }
      if (p === '/api/admin/verify' && m === 'GET') return send(res, 200, { ok: true, integrity: verifyIntegrity(store) });
      if (p === '/api/admin/export' && m === 'GET') return send(res, 200, exportAll(store, runner.engineInfo), { 'Content-Disposition': 'attachment; filename="pasel-review-export.json"' });
      if (p === '/api/admin/directors' && m === 'POST') { const b = await readJson(req); return send(res, 201, { ok: true, director: people.addDirector({ name: b.name, email: b.email }, 'admin') }); }
      if (p === '/api/admin/engineers' && m === 'POST') { const b = await readJson(req); return send(res, 201, { ok: true, engineer: people.addEngineer({ name: b.name, email: b.email, note: b.note }, 'admin') }); }
      if ((g = /^\/api\/admin\/directors\/(\d{1,9})\/(remove|rekey)$/.exec(p)) && m === 'POST') {
        await readJson(req);
        return send(res, 200, { ok: true, result: g[2] === 'remove' ? people.removeDirector(Number(g[1]), 'admin') : people.rekeyDirector(Number(g[1]), 'admin') });
      }
      if ((g = /^\/api\/admin\/engineers\/(\d{1,9})\/revoke$/.exec(p)) && m === 'POST') {
        await readJson(req);
        return send(res, 200, { ok: true, result: people.revokeEngineer(Number(g[1]), 'admin') });
      }
    }

    throw new ApiError(404, 'not_found', 'Not found.');
  }

  function actorName(actor) {
    const m = /^(director|engineer):(\d+)$/.exec(actor);
    if (!m) return actor;
    const t = m[1] === 'director' ? 'directors' : 'engineers';
    const r = store.q('SELECT name FROM ' + t + ' WHERE id = ?').get(Number(m[2]));
    return r ? m[1] + ' ' + r.name : actor;
  }

  /* ---------- the server ---------- */

  async function handle(req, res) {
    res.req = req;
    const ip = clientIp(req);
    try {
      if (!limiter.take('all:' + ip, 600, 60000)) return fail(res, 429, 'slow_down', 'Too many requests. Wait a minute.', null, { 'Retry-After': '60' });
      let url;
      try { url = new URL(req.url, 'http://localhost'); } catch (_) { return fail(res, 400, 'bad_url', 'Bad address.'); }
      const p = url.pathname;
      if (p === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
        store.q('SELECT 1').get();
        return send(res, 200, { ok: true, engine: runner.engineInfo.version });
      }
      if (p.startsWith('/api/')) return await api(req, res, url, ip);
      if (files.has(p)) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'method_not_allowed', 'Use GET.', null, { Allow: 'GET, HEAD' });
        if (p === '/admin' && !cfg.adminToken) return fail(res, 404, 'not_found', 'Not found.');
        const f = files.get(p);
        res.writeHead(200, { ...baseHeaders(), 'Content-Type': f.type, 'Content-Length': f.body.length });
        return res.end(req.method === 'HEAD' ? undefined : f.body);
      }
      return fail(res, 404, 'not_found', 'Not found.');
    } catch (e) {
      if (e instanceof ApiError) return fail(res, e.status, e.code, e.message, e.extra);
      if (e instanceof AuthError) return fail(res, e.status, e.code, e.message);
      if (e instanceof PeopleError) return fail(res, e.code === 'not_found' ? 404 : e.code === 'duplicate' ? 409 : 400, e.code, e.message);
      log('error', { path: req.url && req.url.split('?')[0], message: String(e && e.message).slice(0, 300) });
      if (!res.headersSent) return fail(res, 500, 'server_error', 'Something went wrong on the server. Nothing was changed.');
      res.end();
    }
  }

  const server = http.createServer((req, res) => { handle(req, res); });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;

  /* housekeeping: forget old sessions and codes, keep a copy of the database */
  function housekeeping() {
    try {
      const cut = store.iso(now() - 7 * 86400000);
      store.q('DELETE FROM sessions WHERE created_at < ? AND (ended_at IS NOT NULL OR expires_at < ?)').run(cut, store.iso());
      store.q('DELETE FROM login_codes WHERE created_at < ?').run(cut);
      limiter.sweep();
    } catch (e) { log('housekeeping.error', { message: String(e && e.message) }); }
  }
  function backup() {
    if (cfg.dbFile === ':memory:' || opts.noBackup) return;
    try {
      const dir = path.join(path.dirname(cfg.dbFile), 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const day = new Date(now()).toISOString().slice(0, 10);
      const file = path.join(dir, 'pasel-review-' + day + '.db');
      if (!fs.existsSync(file)) store.db.prepare('VACUUM INTO ?').run(file);
      const old = fs.readdirSync(dir).filter((f) => /^pasel-review-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().slice(0, -7);
      for (const f of old) fs.unlinkSync(path.join(dir, f));
    } catch (e) { log('backup.error', { message: String(e && e.message) }); }
  }
  const timers = [];
  if (!opts.noTimers) {
    housekeeping();
    backup();
    timers.push(setInterval(housekeeping, 3600000), setInterval(backup, 6 * 3600000));
    timers.forEach((t) => t.unref());
  }

  function close() {
    timers.forEach(clearInterval);
    return new Promise((resolve) => {
      server.close(() => { store.close(); resolve(); });
      if (server.closeAllConnections) server.closeAllConnections();
    });
  }

  return { server, store, people, auth, subs, mailer, limiter, runner, cfg, close, housekeeping, backup, log };
}

/* ---------- start-up ---------- */

if (require.main === module) {
  const cfg = loadConfig(process.env);
  for (const w of cfg.warnings) console.warn('WARNING: ' + w);
  if (!cfg.ok) {
    console.error('The PASEL review service cannot start yet:\n' + cfg.problems.map((x) => '  - ' + x).join('\n'));
    process.exit(1);
  }
  const app = createApp(cfg);
  app.server.listen(cfg.port, cfg.host, () => {
    app.log('listening', { port: cfg.port, mode: cfg.mode, origin: cfg.origin || null, engine: app.runner.engineInfo.version, mail: cfg.mail.mode, admin: Boolean(cfg.adminToken) });
    const check = verifyIntegrity(app.store);
    if (!check.ok) app.log('INTEGRITY_PROBLEM', { problems: check.problems.slice(0, 10) });
  });
  const stop = () => { app.close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

module.exports = { createApp };

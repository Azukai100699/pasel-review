'use strict';
/*
  Director sign-in: personal access key + a one-time code emailed to the director.

    1. start:  email + access key. If both are right, a 6-digit code is emailed. The answer is the SAME whether or
               not they were right, so nobody can use this to find out who the directors are.
    2. verify: email + code. The code only exists if step 1 had the right key, so passing step 2 proves both.

  Codes expire (default 10 minutes), work once, and die after 5 wrong tries. A session is a random token in an
  HttpOnly cookie; only its hash is stored.
*/
const keys = require('./keys');
const { normalizeEmail } = require('./people');

class AuthError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const GENERIC_START = { ok: true, message: 'If those details are right, a sign-in code has been emailed. It is valid for a few minutes.' };
const FAIL_VERIFY = new AuthError(401, 'sign_in_failed', 'That code is wrong or has expired. Start again to get a new one.');
const WINDOW = 15 * 60 * 1000;

function makeAuth({ store, mailer, limiter, cfg, log }) {
  const q = (sql) => store.q(sql);
  const ms = (iso) => Date.parse(iso);

  function limit(key, max) {
    if (!limiter.take(key, max, WINDOW)) throw new AuthError(429, 'too_many_attempts', 'Too many attempts. Wait a few minutes and try again.');
  }

  function start({ email, key, ip }) {
    limit('start:ip:' + ip, 20);
    const e = normalizeEmail(email);
    limit('start:pair:' + (e || '-') + ':' + ip, 6);
    const hash = keys.hashKey(key, 'PD');
    const director = e ? q('SELECT * FROM directors WHERE email = ? AND active = 1').get(e) : null;
    const ok = Boolean(director && hash && keys.safeEqual(director.key_hash, hash));
    if (!ok) {
      log('auth.start.fail', { ip, known: undefined });
      return GENERIC_START;
    }
    const now = store.now();
    // One code every 30 seconds at most (PASEL_CODE_GAP_SECONDS), so nobody can use a director's key to flood their inbox.
    const recent = q('SELECT created_at FROM login_codes WHERE director_id = ? ORDER BY id DESC LIMIT 1').get(director.id);
    if (recent && now - ms(recent.created_at) < cfg.codeGapSeconds * 1000) return GENERIC_START;
    const code = keys.sixDigitCode();
    store.tx(() => {
      q('UPDATE login_codes SET used_at = ? WHERE director_id = ? AND used_at IS NULL').run(store.iso(), director.id);
      q('INSERT INTO login_codes (director_id, code_hash, created_at, expires_at) VALUES (?,?,?,?)')
        .run(director.id, keys.hmac(cfg.secret, 'code:' + director.id + ':' + code), store.iso(), store.iso(now + cfg.codeMinutes * 60000));
    });
    // Sent in the background so the answer takes the same time either way.
    Promise.resolve()
      .then(() => mailer.send({
        to: director.email,
        subject: 'Your PASEL review sign-in code',
        text: 'Your sign-in code is ' + code + '\n\nIt works once and expires in ' + cfg.codeMinutes + ' minutes.\n'
          + 'If you did not just sign in to the PASEL review page, do not share this code, and tell the other directors.\n',
      }))
      .catch((err) => log('mail.error', { message: String(err && err.message) }));
    return GENERIC_START;
  }

  function verify({ email, code, ip, ua }) {
    limit('verify:ip:' + ip, 30);
    const e = normalizeEmail(email);
    limit('verify:pair:' + (e || '-') + ':' + ip, 10);
    const c = String(code == null ? '' : code).replace(/\s/g, '');
    if (!e || !/^\d{6}$/.test(c)) throw FAIL_VERIFY;
    const director = q('SELECT * FROM directors WHERE email = ? AND active = 1').get(e);
    if (!director) throw FAIL_VERIFY;
    return store.tx(() => {
      const row = q('SELECT * FROM login_codes WHERE director_id = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1').get(director.id);
      if (!row || ms(row.expires_at) <= store.now()) throw FAIL_VERIFY;
      const good = keys.safeEqual(row.code_hash, keys.hmac(cfg.secret, 'code:' + director.id + ':' + c));
      if (!good) {
        const attempts = row.attempts + 1;
        q('UPDATE login_codes SET attempts = ?, used_at = ? WHERE id = ?').run(attempts, attempts >= cfg.codeAttempts ? store.iso() : null, row.id);
        log('auth.code.fail', { ip, attempts });
        // The failed attempt must stick, so report it after the change is made.
        return { fail: true };
      }
      q('UPDATE login_codes SET used_at = ? WHERE id = ?').run(store.iso(), row.id);
      const tok = keys.token();
      const now = store.now();
      q('INSERT INTO sessions (director_id, token_hash, created_at, last_seen, expires_at, ip, ua) VALUES (?,?,?,?,?,?,?)')
        .run(director.id, keys.sha256('session:' + tok), store.iso(), store.iso(), store.iso(now + cfg.sessionHours * 3600000), String(ip).slice(0, 64), String(ua || '').slice(0, 200));
      store.audit('director:' + director.id, 'director.login', 'director:' + director.id, { ip: String(ip).slice(0, 64), ua: String(ua || '').slice(0, 120) });
      return { token: tok, director: { id: director.id, name: director.name, email: director.email } };
    });
  }

  /* verify() returns {fail:true} from inside the transaction so the attempt counter is saved; turn it into the error here. */
  function verifyOrThrow(args) {
    const r = verify(args);
    if (r.fail) throw FAIL_VERIFY;
    return r;
  }

  function session(tok) {
    if (typeof tok !== 'string' || tok.length < 20 || tok.length > 100) return null;
    const row = q('SELECT * FROM sessions WHERE token_hash = ? AND ended_at IS NULL').get(keys.sha256('session:' + tok));
    if (!row) return null;
    const now = store.now();
    if (ms(row.expires_at) <= now || now - ms(row.last_seen) > cfg.idleMinutes * 60000) {
      q('UPDATE sessions SET ended_at = ? WHERE id = ?').run(store.iso(), row.id);
      return null;
    }
    const d = q('SELECT id, name, email FROM directors WHERE id = ? AND active = 1').get(row.director_id);
    if (!d) return null;
    if (now - ms(row.last_seen) > 60000) q('UPDATE sessions SET last_seen = ? WHERE id = ?').run(store.iso(), row.id);
    return { id: row.id, tokenHash: row.token_hash, director: d };
  }

  function csrf(sess) {
    return keys.hmac(cfg.secret, 'csrf:' + sess.id + ':' + sess.tokenHash);
  }

  function logout(tok) {
    const s = session(tok);
    if (!s) return;
    store.tx(() => {
      q('UPDATE sessions SET ended_at = ? WHERE id = ?').run(store.iso(), s.id);
      store.audit('director:' + s.director.id, 'director.logout', 'director:' + s.director.id, {});
    });
  }

  return { start, verify: verifyOrThrow, session, csrf, logout, AuthError };
}

module.exports = { makeAuth, AuthError };

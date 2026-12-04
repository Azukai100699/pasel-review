'use strict';
/* The database (SQLite, one file) and the audit log. */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { sha256, hmac, canon } = require('./keys');

const GENESIS = '0'.repeat(64);

const SCHEMA = `
CREATE TABLE directors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at TEXT NOT NULL,
  removed_at TEXT
);
CREATE UNIQUE INDEX directors_email_active ON directors(email) WHERE active = 1;
CREATE UNIQUE INDEX directors_key ON directors(key_hash);

CREATE TABLE engineers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT,
  note TEXT,
  key_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  last_used_at TEXT
);
CREATE UNIQUE INDEX engineers_key ON engineers(key_hash);

CREATE TABLE login_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  director_id INTEGER NOT NULL REFERENCES directors(id),
  code_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used_at TEXT
);
CREATE INDEX login_codes_director ON login_codes(director_id);

CREATE TABLE sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  director_id INTEGER NOT NULL REFERENCES directors(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ended_at TEXT,
  ip TEXT,
  ua TEXT
);

CREATE TABLE submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL,
  engineer_id INTEGER NOT NULL REFERENCES engineers(id),
  client_key TEXT,
  title TEXT NOT NULL,
  county TEXT,
  project TEXT,
  analyses TEXT NOT NULL,
  input_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  result_hash TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  engine_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied')),
  decided_at TEXT,
  final_json TEXT
);
CREATE UNIQUE INDEX submissions_idem ON submissions(engineer_id, client_key) WHERE client_key IS NOT NULL;
CREATE INDEX submissions_status ON submissions(status, id);

CREATE TABLE decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id INTEGER NOT NULL REFERENCES submissions(id),
  director_id INTEGER NOT NULL REFERENCES directors(id),
  choice TEXT NOT NULL CHECK (choice IN ('approve','deny')),
  comment TEXT NOT NULL DEFAULT '',
  result_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (submission_id, director_id)
);

CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  subject TEXT NOT NULL,
  detail TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  seal TEXT NOT NULL
);

-- Speed bumps: the program never edits these. (Anyone who can edit the file itself can drop them, which is why
-- the integrity check below exists: it notices.)
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER decisions_no_update BEFORE UPDATE ON decisions BEGIN SELECT RAISE(ABORT, 'votes cannot be changed'); END;
CREATE TRIGGER decisions_no_delete BEFORE DELETE ON decisions BEGIN SELECT RAISE(ABORT, 'votes cannot be removed'); END;
CREATE TRIGGER submissions_no_edit BEFORE UPDATE OF input_json, result_json, input_hash, result_hash, engine_version, engine_hash, engineer_id, received_at, title, county, project, analyses ON submissions
  BEGIN SELECT RAISE(ABORT, 'a received submission cannot be edited'); END;
CREATE TRIGGER submissions_no_delete BEFORE DELETE ON submissions BEGIN SELECT RAISE(ABORT, 'submissions cannot be deleted'); END;
`;

class Store {
  constructor(file, secret, now = Date.now) {
    this.file = file;
    this.secret = secret;
    this.now = now;
    this.depth = 0;
    this.cache = new Map();
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;');
    this.migrate();
  }

  migrate() {
    const v = this.db.prepare('PRAGMA user_version').get().user_version;
    if (v === 0) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(SCHEMA);
        this.db.exec('PRAGMA user_version = 1');
        this.db.exec('COMMIT');
      } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    } else if (v !== 1) {
      throw new Error('This database was made by a newer version of the service (schema ' + v + '). Update the service.');
    }
  }

  q(sql) {
    let st = this.cache.get(sql);
    if (!st) { st = this.db.prepare(sql); this.cache.set(sql, st); }
    return st;
  }

  iso(ms) { return new Date(ms === undefined ? this.now() : ms).toISOString(); }

  /* Run fn as one all-or-nothing change. Safe to nest (the outer one decides). */
  tx(fn) {
    if (this.depth > 0) { this.depth += 1; try { return fn(); } finally { this.depth -= 1; } }
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (_) { /* already rolled back */ }
      throw e;
    } finally {
      this.depth = 0;
    }
  }

  /* Add one line to the audit log. Every line carries the hash of the line before it, so editing, removing or
     re-ordering an old line breaks every line after it. The seal needs the server secret. */
  audit(actor, action, subject, detail) {
    return this.tx(() => {
      const last = this.q('SELECT hash FROM audit ORDER BY id DESC LIMIT 1').get();
      const prev = last ? last.hash : GENESIS;
      const ts = this.iso();
      const d = canon(detail || {});
      const hash = sha256(canon([prev, ts, actor, action, subject, d]));
      const seal = hmac(this.secret, hash);
      const r = this.q('INSERT INTO audit (ts, actor, action, subject, detail, prev_hash, hash, seal) VALUES (?,?,?,?,?,?,?,?)')
        .run(ts, actor, action, subject, d, prev, hash, seal);
      return Number(r.lastInsertRowid);
    });
  }

  auditHead() {
    const last = this.q('SELECT id, hash, ts FROM audit ORDER BY id DESC LIMIT 1').get();
    return last ? { id: last.id, hash: last.hash, ts: last.ts } : { id: 0, hash: GENESIS, ts: null };
  }

  close() { try { this.db.close(); } catch (_) { /* closed */ } }
}

module.exports = { Store, GENESIS };

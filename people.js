'use strict';
/*
  Directors and engineers: who is on the board, who has a phone key. Used by the admin page and the admin
  command line. Every change is written to the audit log in the same all-or-nothing step as the change itself.
*/
const keys = require('./keys');
const { evaluate } = require('./rules');

class PeopleError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const EMAIL_RE = /^[^\s@<>"'`,;:\\()[\]]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;

function cleanName(v) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length < 2 || s.length > 80) throw new PeopleError('bad_name', 'The name must be 2 to 80 characters.');
  return s;
}

function cleanEmail(v, required) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s && !required) return null;
  if (s.length > 254 || !EMAIL_RE.test(s) || s.includes('..')) throw new PeopleError('bad_email', 'That does not look like an email address.');
  return s;
}

function normalizeEmail(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return s.length <= 254 && EMAIL_RE.test(s) && !s.includes('..') ? s : null;
}

function makePeople(store) {
  const q = (sql) => store.q(sql);

  function boardIds() {
    return q('SELECT id FROM directors WHERE active = 1 ORDER BY id').all().map((r) => r.id);
  }

  function board() {
    return q('SELECT id, name, email, created_at FROM directors WHERE active = 1 ORDER BY id').all();
  }

  /* Decide any pending submission that the current board has already settled (needed after the board changes). */
  function reevaluatePending(cause, actor) {
    return store.tx(() => {
      const ids = boardIds();
      const decided = [];
      for (const s of q("SELECT id, result_hash FROM submissions WHERE status = 'pending' ORDER BY id").all()) {
        const votes = q('SELECT director_id AS directorId, choice FROM decisions WHERE submission_id = ?').all(s.id);
        const ev = evaluate(ids, votes);
        if (ev.status !== 'pending') {
          freeze(s.id, ev, ids, cause, actor);
          decided.push({ id: s.id, status: ev.status });
        }
      }
      return decided;
    });
  }

  /* Lock a decided submission and record exactly who was on the board and how they voted. */
  function freeze(submissionId, ev, ids, cause, actor) {
    const voters = q(`SELECT d.director_id AS directorId, x.name AS name, d.choice AS choice
                      FROM decisions d JOIN directors x ON x.id = d.director_id
                      WHERE d.submission_id = ? AND x.active = 1 ORDER BY d.id`).all(submissionId);
    const snapshot = {
      status: ev.status, boardSize: ev.boardSize, required: ev.required, approve: ev.approve, deny: ev.deny,
      boardIds: ids, voters, cause,
    };
    const at = store.iso();
    q('UPDATE submissions SET status = ?, decided_at = ?, final_json = ? WHERE id = ? AND status = ?')
      .run(ev.status, at, JSON.stringify(snapshot), submissionId, 'pending');
    store.audit(actor, 'submission.final', 'submission:' + submissionId, snapshot);
  }

  function addDirector({ name, email }, actor = 'admin') {
    const n = cleanName(name);
    const e = cleanEmail(email, true);
    return store.tx(() => {
      if (q('SELECT 1 FROM directors WHERE email = ? AND active = 1').get(e)) throw new PeopleError('duplicate', 'A director with that email is already on the board.');
      const key = keys.newKey('PD');
      const kh = keys.hashKey(key, 'PD');
      const r = q('INSERT INTO directors (name, email, key_hash, created_at) VALUES (?,?,?,?)').run(n, e, kh, store.iso());
      const id = Number(r.lastInsertRowid);
      store.audit(actor, 'director.added', 'director:' + id, { name: n, email: e, keyFp: keys.fingerprint(kh) });
      const decided = reevaluatePending('board_change', actor);
      return { id, name: n, email: e, key, decided };
    });
  }

  function findDirector(ref) {
    const row = typeof ref === 'number' || /^\d+$/.test(String(ref))
      ? q('SELECT * FROM directors WHERE id = ?').get(Number(ref))
      : q('SELECT * FROM directors WHERE email = ? AND active = 1').get(String(ref).trim().toLowerCase());
    if (!row) throw new PeopleError('not_found', 'No such director.');
    return row;
  }

  function removeDirector(ref, actor = 'admin') {
    return store.tx(() => {
      const d = findDirector(ref);
      if (!d.active) throw new PeopleError('already_removed', 'That director is already removed.');
      q('UPDATE directors SET active = 0, removed_at = ? WHERE id = ?').run(store.iso(), d.id);
      q('UPDATE sessions SET ended_at = ? WHERE director_id = ? AND ended_at IS NULL').run(store.iso(), d.id);
      q('UPDATE login_codes SET used_at = ? WHERE director_id = ? AND used_at IS NULL').run(store.iso(), d.id);
      store.audit(actor, 'director.removed', 'director:' + d.id, { name: d.name, email: d.email });
      const decided = reevaluatePending('board_change', actor);
      return { id: d.id, name: d.name, decided };
    });
  }

  function rekeyDirector(ref, actor = 'admin') {
    return store.tx(() => {
      const d = findDirector(ref);
      if (!d.active) throw new PeopleError('already_removed', 'That director is removed.');
      const key = keys.newKey('PD');
      const kh = keys.hashKey(key, 'PD');
      q('UPDATE directors SET key_hash = ? WHERE id = ?').run(kh, d.id);
      q('UPDATE sessions SET ended_at = ? WHERE director_id = ? AND ended_at IS NULL').run(store.iso(), d.id);
      q('UPDATE login_codes SET used_at = ? WHERE director_id = ? AND used_at IS NULL').run(store.iso(), d.id);
      store.audit(actor, 'director.rekeyed', 'director:' + d.id, { name: d.name, keyFp: keys.fingerprint(kh) });
      return { id: d.id, name: d.name, email: d.email, key };
    });
  }

  function listDirectors() {
    return q('SELECT id, name, email, active, created_at, removed_at FROM directors ORDER BY id').all();
  }

  function addEngineer({ name, email, note }, actor = 'admin') {
    const n = cleanName(name);
    const e = cleanEmail(email, false);
    const nt = note ? String(note).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) : null;
    return store.tx(() => {
      const key = keys.newKey('PE');
      const kh = keys.hashKey(key, 'PE');
      const r = q('INSERT INTO engineers (name, email, note, key_hash, created_at) VALUES (?,?,?,?,?)').run(n, e, nt, kh, store.iso());
      const id = Number(r.lastInsertRowid);
      store.audit(actor, 'engineer.added', 'engineer:' + id, { name: n, email: e, keyFp: keys.fingerprint(kh) });
      return { id, name: n, email: e, key };
    });
  }

  function revokeEngineer(id, actor = 'admin') {
    return store.tx(() => {
      const row = q('SELECT * FROM engineers WHERE id = ?').get(Number(id));
      if (!row) throw new PeopleError('not_found', 'No such engineer.');
      if (!row.active) throw new PeopleError('already_revoked', 'That key is already revoked.');
      q('UPDATE engineers SET active = 0, revoked_at = ? WHERE id = ?').run(store.iso(), row.id);
      store.audit(actor, 'engineer.revoked', 'engineer:' + row.id, { name: row.name });
      return { id: row.id, name: row.name };
    });
  }

  function listEngineers() {
    return q('SELECT id, name, email, note, active, created_at, revoked_at, last_used_at FROM engineers ORDER BY id').all();
  }

  return {
    boardIds, board, addDirector, removeDirector, rekeyDirector, listDirectors,
    addEngineer, revokeEngineer, listEngineers, reevaluatePending, freeze,
  };
}

module.exports = { makePeople, PeopleError, normalizeEmail };

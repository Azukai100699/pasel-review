'use strict';
/*
  The integrity check. It does not trust the database: it recomputes everything it can and reports every place
  where the stored data disagrees with the audit log or with the rules.

    - the audit log is an unbroken chain (each line carries the hash of the line before it), nothing missing at the end
    - the seals match (needs the server secret; if the secret was changed this is reported separately)
    - every stored submission still hashes to what was recorded when it arrived
    - every vote matches a "vote cast" line in the log, and every such line has its vote
    - every decided submission was decided by a genuine majority of the board recorded at that moment
    - nobody's key was swapped, nobody was added or removed without a log line
*/
const keys = require('./keys');
const { evaluate } = require('./rules');
const { GENESIS } = require('./store');

function verifyIntegrity(store) {
  const problems = [];
  const bad = (code, message, ref) => problems.push({ code, message, ref: ref || null });
  const q = (sql) => store.q(sql);

  /* 1. the chain */
  const rows = q('SELECT * FROM audit ORDER BY id').all();
  let prev = GENESIS;
  let prevId = 0;
  let sealsOk = true;
  for (const r of rows) {
    if (r.id !== prevId + 1) bad('audit_gap', 'A line is missing from the audit log before line ' + r.id + '.', r.id);
    if (r.prev_hash !== prev) bad('audit_chain', 'Audit line ' + r.id + ' does not follow from the line before it.', r.id);
    const h = keys.sha256(keys.canon([r.prev_hash, r.ts, r.actor, r.action, r.subject, r.detail]));
    if (h !== r.hash) bad('audit_edited', 'Audit line ' + r.id + ' was changed after it was written.', r.id);
    if (!keys.safeEqual(keys.hmac(store.secret, r.hash), r.seal)) sealsOk = false;
    prev = r.hash;
    prevId = r.id;
  }
  const seq = q("SELECT seq FROM sqlite_sequence WHERE name = 'audit'").get();
  if (seq && seq.seq > prevId) bad('audit_truncated', 'The last ' + (seq.seq - prevId) + ' audit line(s) were removed.', null);
  if (!sealsOk) bad('audit_seal', 'The audit seals do not match this server secret. Either PASEL_SECRET was changed, or lines were forged.', null);

  const details = rows.map((r) => ({ ...r, d: safeParse(r.detail) }));
  const by = (action) => details.filter((r) => r.action === action);

  /* 2. submissions */
  const subs = q('SELECT * FROM submissions ORDER BY id').all();
  const received = new Map(by('submission.received').map((r) => [r.subject, r.d]));
  for (const s of subs) {
    const ref = 'submission:' + s.id;
    let input = null;
    let result = null;
    try { input = JSON.parse(s.input_json); result = JSON.parse(s.result_json); } catch (_) { bad('submission_unreadable', 'Submission ' + s.id + ' cannot be read.', s.id); continue; }
    if (keys.sha256(keys.canon(input)) !== s.input_hash) bad('input_edited', 'The input of submission ' + s.id + ' was changed after it arrived.', s.id);
    if (keys.sha256(keys.canon(result)) !== s.result_hash) bad('result_edited', 'The result of submission ' + s.id + ' was changed after it was calculated.', s.id);
    const rec = received.get(ref);
    if (!rec) bad('no_receipt', 'Submission ' + s.id + ' has no "received" line in the audit log.', s.id);
    else if (rec.inputHash !== s.input_hash || rec.resultHash !== s.result_hash) bad('receipt_mismatch', 'Submission ' + s.id + ' does not match its "received" line in the audit log.', s.id);
  }
  for (const ref of received.keys()) {
    if (!subs.some((s) => 'submission:' + s.id === ref)) bad('submission_missing', 'The log says ' + ref + ' arrived, but it is not stored.', ref);
  }

  /* 3. votes */
  const decisions = q('SELECT * FROM decisions ORDER BY id').all();
  const cast = by('decision.cast');
  for (const d of decisions) {
    const hit = cast.find((r) => r.subject === 'submission:' + d.submission_id && r.d.directorId === d.director_id);
    if (!hit) bad('vote_unlogged', 'A vote on submission ' + d.submission_id + ' is not in the audit log.', d.id);
    else if (hit.d.choice !== d.choice || hit.d.commentSha !== keys.sha256(d.comment) || hit.d.resultHash !== d.result_hash) bad('vote_edited', 'A vote on submission ' + d.submission_id + ' was changed after it was cast.', d.id);
  }
  for (const r of cast) {
    if (!decisions.some((d) => r.subject === 'submission:' + d.submission_id && r.d.directorId === d.director_id)) bad('vote_missing', 'A logged vote on ' + r.subject + ' is missing from the database.', r.id);
  }

  /* 4. decided submissions were decided by a real majority; pending ones are not secretly decided */
  const finals = new Map(by('submission.final').map((r) => [r.subject, r]));
  const board = q('SELECT id FROM directors WHERE active = 1 ORDER BY id').all().map((r) => r.id);
  for (const s of subs) {
    const ref = 'submission:' + s.id;
    if (s.status === 'pending') {
      const ev = evaluate(board, q('SELECT director_id AS directorId, choice FROM decisions WHERE submission_id = ?').all(s.id));
      if (ev.status !== 'pending') bad('should_be_decided', 'Submission ' + s.id + ' already has a majority but is still marked pending.', s.id);
      if (finals.has(ref)) bad('final_but_pending', 'Submission ' + s.id + ' has a decision in the log but is marked pending.', s.id);
      continue;
    }
    const f = safeParse(s.final_json);
    const logged = finals.get(ref);
    if (!f || !logged) { bad('final_unlogged', 'Submission ' + s.id + ' is ' + s.status + ' but has no matching decision line in the audit log.', s.id); continue; }
    if (keys.canon(f) !== keys.canon(logged.d)) bad('final_mismatch', 'The recorded decision on submission ' + s.id + ' does not match the audit log.', s.id);
    if (!Array.isArray(f.boardIds)) { bad('final_unreadable', 'The decision record of submission ' + s.id + ' is unreadable.', s.id); continue; }
    const votes = (f.voters || []).map((v) => ({ directorId: v.directorId, choice: v.choice }));
    for (const v of votes) {
      const row = decisions.find((d) => d.submission_id === s.id && d.director_id === v.directorId);
      if (!row || row.choice !== v.choice) bad('final_votes', 'The decision on submission ' + s.id + ' lists a vote that is not in the database.', s.id);
    }
    const ev = evaluate(f.boardIds, votes);
    if (ev.status !== s.status) bad('final_not_majority', 'Submission ' + s.id + ' is marked ' + s.status + ' but the recorded votes do not make a majority for that.', s.id);
  }

  /* 5. people: nobody added, removed or re-keyed without a line in the log */
  const dirs = q('SELECT * FROM directors ORDER BY id').all();
  for (const d of dirs) {
    const ref = 'director:' + d.id;
    const added = details.find((r) => r.action === 'director.added' && r.subject === ref);
    if (!added) { bad('director_unlogged', 'Director ' + d.id + ' (' + d.name + ') was never added through the log.', d.id); continue; }
    const last = details.filter((r) => (r.action === 'director.added' || r.action === 'director.rekeyed') && r.subject === ref).pop();
    if (last.d.keyFp !== keys.fingerprint(d.key_hash)) bad('director_key_swapped', 'The access key of director ' + d.name + ' does not match what the log recorded.', d.id);
    const removed = details.some((r) => r.action === 'director.removed' && r.subject === ref);
    if (Boolean(d.active) === removed) bad('director_state', 'Director ' + d.name + ' is ' + (d.active ? 'active' : 'removed') + ' but the log says otherwise.', d.id);
  }
  for (const r of by('director.added')) {
    if (!dirs.some((d) => 'director:' + d.id === r.subject)) bad('director_missing', 'The log says ' + r.subject + ' was added, but that row is gone.', r.id);
  }
  const engs = q('SELECT * FROM engineers ORDER BY id').all();
  for (const e of engs) {
    const ref = 'engineer:' + e.id;
    const added = details.find((r) => r.action === 'engineer.added' && r.subject === ref);
    if (!added) { bad('engineer_unlogged', 'Engineer ' + e.id + ' (' + e.name + ') was never added through the log.', e.id); continue; }
    if (added.d.keyFp !== keys.fingerprint(e.key_hash)) bad('engineer_key_swapped', 'The phone key of ' + e.name + ' does not match what the log recorded.', e.id);
    const revoked = details.some((r) => r.action === 'engineer.revoked' && r.subject === ref);
    if (Boolean(e.active) === revoked) bad('engineer_state', e.name + "'s key is " + (e.active ? 'active' : 'revoked') + ' but the log says otherwise.', e.id);
  }

  return {
    ok: problems.length === 0,
    problems,
    checked: { auditLines: rows.length, submissions: subs.length, votes: decisions.length, directors: dirs.length, engineers: engs.length },
    head: store.auditHead(),
  };
}

function safeParse(s) {
  try { return JSON.parse(s); } catch (_) { return null; }
}

module.exports = { verifyIntegrity };

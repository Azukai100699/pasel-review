'use strict';
/*
  Submissions: intake from engineers' phones, the list and detail the directors see, and the vote.

  The phone sends its INPUT. The service runs the engine itself and stores its own answer. Anything the phone says
  about the result is ignored, so an engineer cannot send a better-looking number than the engine produces.
*/
const keys = require('./keys');
const { evaluate } = require('./rules');
const { RunError } = require('./runner');

class ApiError extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

const SCHEMA = 'pasel.submission/1';

function clip(v, n) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n) : '';
}

function makeSubmissions({ store, runner, people, cfg }) {
  const q = (sql) => store.q(sql);

  function votesFor(id) {
    return q(`SELECT d.director_id AS directorId, x.name AS name, d.choice AS choice, d.comment AS comment, d.created_at AS at, d.result_hash AS resultHash, x.active AS active
              FROM decisions d JOIN directors x ON x.id = d.director_id WHERE d.submission_id = ? ORDER BY d.id`).all(id);
  }

  function row(id) {
    return q(`SELECT s.*, e.name AS engineer_name FROM submissions s JOIN engineers e ON e.id = s.engineer_id WHERE s.id = ?`).get(id);
  }

  /* ---------- engineer side ---------- */

  async function intake({ engineer, body, clientKey }) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.schema !== SCHEMA) {
      throw new ApiError(422, 'not_a_submission', 'This is not a PASEL submission (expected schema "' + SCHEMA + '").');
    }
    const inputHash = keys.sha256(keys.canon(body));
    if (clientKey) {
      const dup = q('SELECT id, input_hash FROM submissions WHERE engineer_id = ? AND client_key = ?').get(engineer.id, clientKey);
      if (dup) return replay(dup, inputHash);
    }
    let result;
    try {
      result = await runner.run(body);
    } catch (e) {
      if (e instanceof RunError) {
        const status = e.code === 'busy' ? 503 : e.code === 'engine_timeout' ? 422 : 500;
        throw new ApiError(status, e.code, e.message);
      }
      throw e;
    }
    if (!result || typeof result !== 'object') throw new ApiError(500, 'engine_crash', 'The engine returned nothing.');
    if (Array.isArray(result.errors) && result.errors.length) {
      throw new ApiError(422, 'invalid_submission', 'The engine could not run this submission. Fix these and send it again.', { errors: result.errors });
    }
    if (!result.results || typeof result.results !== 'object' || Array.isArray(result.results) || !Object.keys(result.results).length) {
      throw new ApiError(422, 'nothing_to_review', 'No analysis was requested, so there is nothing to review. Add at least one analysis.');
    }
    const meta = body.meta && typeof body.meta === 'object' ? body.meta : {};
    const title = clip(meta.title, 200) || '(untitled)';
    const county = clip(meta.county, 120) || null;
    const project = clip(meta.project, 120) || null;
    const analyses = Object.keys(result.results);
    const resultHash = keys.sha256(keys.canon(result));
    let id;
    try {
      id = store.tx(() => {
        const r = q(`INSERT INTO submissions (received_at, engineer_id, client_key, title, county, project, analyses, input_json, result_json,
                       input_hash, result_hash, engine_version, engine_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(store.iso(), engineer.id, clientKey || null, title, county, project, analyses.join(','), JSON.stringify(body), JSON.stringify(result),
            inputHash, resultHash, runner.engineInfo.version, runner.engineInfo.sha256);
        const sid = Number(r.lastInsertRowid);
        store.audit('engineer:' + engineer.id, 'submission.received', 'submission:' + sid,
          { title, inputHash, resultHash, engine: runner.engineInfo.version, engineSha256: runner.engineInfo.sha256 });
        return sid;
      });
    } catch (e) {
      if (clientKey && /UNIQUE/i.test(String(e && e.message))) {
        const dup = q('SELECT id, input_hash FROM submissions WHERE engineer_id = ? AND client_key = ?').get(engineer.id, clientKey);
        if (dup) return replay(dup, inputHash);
      }
      throw e;
    }
    return { status: 201, body: { ok: true, id, state: 'pending', inputHash, resultHash, engine: runner.engineInfo.version, warnings: Array.isArray(result.warnings) ? result.warnings.length : 0 } };
  }

  function replay(dup, inputHash) {
    if (dup.input_hash !== inputHash) {
      throw new ApiError(409, 'idempotency_conflict', 'That Idempotency-Key was already used for a different submission.');
    }
    const s = row(dup.id);
    return { status: 200, body: { ok: true, id: s.id, state: s.status, duplicate: true, inputHash: s.input_hash, resultHash: s.result_hash, engine: s.engine_version } };
  }

  function mine(engineer) {
    return q(`SELECT id, received_at AS receivedAt, title, county, project, status, decided_at AS decidedAt FROM submissions WHERE engineer_id = ? ORDER BY id DESC LIMIT 200`).all(engineer.id);
  }

  function mineOne(engineer, id) {
    const own = q('SELECT * FROM submissions WHERE id = ? AND engineer_id = ?').get(Number(id), engineer.id);
    if (!own) throw new ApiError(404, 'not_found', 'No such submission.');
    const out = { id: own.id, receivedAt: own.received_at, title: own.title, status: own.status, decidedAt: own.decided_at, inputHash: own.input_hash, resultHash: own.result_hash };
    if (own.status !== 'pending' && own.final_json) {
      const f = JSON.parse(own.final_json);
      out.decision = { approve: f.approve, deny: f.deny, boardSize: f.boardSize, required: f.required };
      out.comments = votesFor(own.id).filter((v) => v.active && v.comment).map((v) => ({ director: v.name, choice: v.choice, comment: v.comment }));
    }
    return out;
  }

  /* ---------- director side ---------- */

  function tallyView(s, votes, ids, viewerId) {
    const counted = votes.filter((v) => v.active);
    const ev = evaluate(ids, counted.map((v) => ({ directorId: v.directorId, choice: v.choice })));
    const mineVote = counted.find((v) => v.directorId === viewerId);
    const final = s.status !== 'pending';
    const open = !cfg.blindVoting || final || Boolean(mineVote);
    const out = {
      status: s.status,
      boardSize: ev.boardSize, required: ev.required, cast: ev.cast, outstanding: ev.outstanding,
      stalled: ev.stalled, myChoice: mineVote ? mineVote.choice : null,
    };
    if (open) { out.approve = ev.approve; out.deny = ev.deny; }
    return out;
  }

  function list({ viewerId, status, limit = 200, offset = 0 }) {
    const ids = people.boardIds();
    const where = status && ['pending', 'approved', 'denied'].includes(status) ? 'WHERE s.status = ?' : '';
    const args = where ? [status] : [];
    const rows = q(`SELECT s.id, s.received_at AS receivedAt, s.title, s.county, s.project, s.analyses, s.status, s.decided_at AS decidedAt, e.name AS engineer
                    FROM submissions s JOIN engineers e ON e.id = s.engineer_id ${where} ORDER BY s.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
    return rows.map((r) => ({
      ...r,
      analyses: r.analyses.split(','),
      tally: tallyView(r, votesFor(r.id), ids, viewerId),
    }));
  }

  function detail({ viewerId, id }) {
    const s = row(Number(id));
    if (!s) throw new ApiError(404, 'not_found', 'No such submission.');
    const ids = people.boardIds();
    const votes = votesFor(s.id);
    const tally = tallyView(s, votes, ids, viewerId);
    const open = !cfg.blindVoting || s.status !== 'pending' || tally.myChoice !== null;
    const outVotes = open
      ? votes.map((v) => ({ director: v.name, choice: v.choice, comment: v.comment, at: v.at, counts: Boolean(v.active) }))
      : null;
    const result = JSON.parse(s.result_json);
    return {
      id: s.id, receivedAt: s.received_at, title: s.title, county: s.county, project: s.project,
      engineer: s.engineer_name, status: s.status, decidedAt: s.decided_at,
      final: s.final_json ? JSON.parse(s.final_json) : null,
      provenance: { inputHash: s.input_hash, resultHash: s.result_hash, engineVersion: s.engine_version, engineSha256: s.engine_hash },
      tally,
      votes: outVotes,
      submission: JSON.parse(s.input_json),
      result,
    };
  }

  function decide({ director, id, choice, comment, resultHash }) {
    if (choice !== 'approve' && choice !== 'deny') throw new ApiError(400, 'bad_choice', 'Choose approve or deny.');
    const text = typeof comment === 'string' ? comment.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim() : '';
    if (text.length > 2000) throw new ApiError(400, 'comment_too_long', 'Keep the comment under 2000 characters.');
    if (choice === 'deny' && text.length < 10) throw new ApiError(400, 'comment_required', 'Say why you are denying it (at least 10 characters), so the engineer knows what to fix.');
    return store.tx(() => {
      const s = q('SELECT id, status, result_hash FROM submissions WHERE id = ?').get(Number(id));
      if (!s) throw new ApiError(404, 'not_found', 'No such submission.');
      if (s.status !== 'pending') throw new ApiError(409, 'locked', 'This submission has already been decided and is locked.');
      if (!q('SELECT 1 FROM directors WHERE id = ? AND active = 1').get(director.id)) throw new ApiError(403, 'not_on_board', 'You are not on the board.');
      if (q('SELECT 1 FROM decisions WHERE submission_id = ? AND director_id = ?').get(s.id, director.id)) throw new ApiError(409, 'already_voted', 'You have already voted on this submission. A vote cannot be changed.');
      if (resultHash !== s.result_hash) throw new ApiError(409, 'content_changed', 'The result you were looking at is not the one on record. Reload the page.');
      q('INSERT INTO decisions (submission_id, director_id, choice, comment, result_hash, created_at) VALUES (?,?,?,?,?,?)')
        .run(s.id, director.id, choice, text, s.result_hash, store.iso());
      store.audit('director:' + director.id, 'decision.cast', 'submission:' + s.id,
        { directorId: director.id, choice, commentSha: keys.sha256(text), resultHash: s.result_hash });
      const ids = people.boardIds();
      const ev = evaluate(ids, q('SELECT director_id AS directorId, choice FROM decisions WHERE submission_id = ?').all(s.id));
      if (ev.status !== 'pending') people.freeze(s.id, ev, ids, 'vote', 'director:' + director.id);
      return { ok: true };
    });
  }

  /* Run the engine again on the stored input and see whether it still gives the same answer. */
  async function verify({ director, id }) {
    const s = row(Number(id));
    if (!s) throw new ApiError(404, 'not_found', 'No such submission.');
    let again;
    try {
      again = await runner.run(JSON.parse(s.input_json));
    } catch (e) {
      if (e instanceof RunError) throw new ApiError(e.code === 'busy' ? 503 : 500, e.code, e.message);
      throw e;
    }
    const hash = keys.sha256(keys.canon(again));
    const storedTextHash = keys.sha256(keys.canon(JSON.parse(s.result_json)));
    const sameEngine = runner.engineInfo.sha256 === s.engine_hash;
    const out = {
      match: hash === s.result_hash,
      storedIntact: storedTextHash === s.result_hash,
      sameEngine,
      engineVersionNow: runner.engineInfo.version,
      engineVersionThen: s.engine_version,
      resultHashNow: hash,
      resultHashStored: s.result_hash,
    };
    store.audit('director:' + director.id, 'submission.reverified', 'submission:' + s.id, { match: out.match, storedIntact: out.storedIntact, sameEngine });
    return out;
  }

  return { intake, mine, mineOne, list, detail, decide, verify, row };
}

module.exports = { makeSubmissions, ApiError };

'use strict';
/* Everything worth keeping, as one JSON document. It holds no keys, key hashes, sign-in codes or sessions. */

function exportAll(store, engineInfo) {
  const rows = (sql) => store.q(sql).all();
  return {
    ok: true,
    exportedAt: store.iso(),
    engine: engineInfo,
    directors: rows('SELECT id, name, email, active, created_at, removed_at FROM directors ORDER BY id'),
    engineers: rows('SELECT id, name, email, note, active, created_at, revoked_at FROM engineers ORDER BY id'),
    submissions: rows('SELECT * FROM submissions ORDER BY id').map((s) => ({
      ...s, input_json: JSON.parse(s.input_json), result_json: JSON.parse(s.result_json), final_json: s.final_json ? JSON.parse(s.final_json) : null,
    })),
    decisions: rows('SELECT * FROM decisions ORDER BY id'),
    audit: rows('SELECT * FROM audit ORDER BY id'),
  };
}

module.exports = { exportAll };
